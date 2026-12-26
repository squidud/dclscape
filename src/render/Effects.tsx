import { useFrame, useThree } from '@react-three/fiber'
import { EffectComposer } from '@react-three/postprocessing'
import { AerialPerspective, AtmosphereContext, LightingMask } from '@takram/three-atmosphere/r3f'
import type { CloudsEffect } from '@takram/three-clouds'
import { Clouds } from '@takram/three-clouds/r3f'
import { EffectMaterial, EffectPass, NormalPass, type EffectComposer as EffectComposerImpl } from 'postprocessing'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FC, type RefObject } from 'react'
import { FloatType, HalfFloatType, Matrix3, Matrix4, MeshBasicMaterial, MeshNormalMaterial, ShaderMaterial, Uniform, Vector3, Vector4, type Camera, type PerspectiveCamera, type Scene, type Texture, type WebGLRenderer, type WebGLRenderTarget } from 'three'

import { CameraPass } from './CameraPass'
import { DofPass } from './DofPass'
import { GlarePass } from './GlarePass'
import { PrecipPass, lightVisibilityM } from './PrecipPass'
import { PreExposureEffect, preExposureFor } from './PreExposure'
import { CityLightsEffect, UnlitCopyPass, cityNet } from './CityLights'
import { SunShadows, type ShadowTiles } from './SunShadows'
import { WaterEffect, WaterMaskPass, type CloudShadowSource } from './WaterEffect'
import { SnowEffect } from './SnowEffect'
import { LightningPass } from './LightningPass'
import { LightingMaskPass } from '@takram/three-atmosphere'
import { K_CAL } from '../lib/exposure'
import { SkyTrafficPass, skyTraffic } from './SkyTrafficPass'
import { HeadlightPass, headlights } from './HeadlightPass'
import { coatingFor, computePSF, dirtTexture, dropletTexture, ghostTint, starScale } from '../lib/optics'
import { MeterPass } from './MeterPass'
import { LIGHTING_MASK_LAYER } from './World'
import { getState, useStore } from '../state/store'
import { getSettings } from '../state/settings'
import type { GlassMarksPass } from '../glass/glassMarks'
import type { SkySource } from '../glass/glassSky'
import { runtime } from '../state/runtime'
import { RESOLUTIONS, getBody } from '../lib/bodies'
import { getLens, hexToRgb, lensCa, lensDistortion } from '../lib/lenses'
import { packedLook } from '../lib/looks'
import { CURVE_INDEX, LOG_FORMATS, rec709To, whiteBalanceGains } from '../lib/color'
import { distanceMeters, ecefToGeo, enu } from '../lib/geo'
import { Odometer, integratedTime, peak } from '../lib/timeline'
import { stableGround } from '../lib/stableGround'
import { boot } from '../lib/boot'
import { buildFirst } from './buildFirst'
import { pace } from './pace'


// the clouds' shadow maps as the aerial perspective has them, for the water's sun glint
function cloudShadowSource(composer: unknown): CloudShadowSource | null {
  const passes = (composer as { passes?: { effects?: { name: string }[] }[] } | null)?.passes ?? []
  const ae = passes.flatMap(ps => ps.effects ?? []).find(e => e.name === 'AerialPerspectiveEffect') as unknown as { shadow: CloudShadowSource['shadow'] | null; uniforms: Map<string, Uniform> } | undefined
  if (ae?.shadow == null) return null
  const u = <T,>(k: string) => ae.uniforms.get(k)!.value as T
  return { shadow: ae.shadow, bottomRadius: u<number>('bottomRadius'), worldToECEF: u<Matrix4>('worldToECEFMatrix'), altitudeCorrection: u<Vector3>('altitudeCorrection'), sunDirection: u<Vector3>('sunDirection') }
}

export interface PassRefs {
  dof: DofPass
  glare: GlarePass
  camera: CameraPass
  meter: MeterPass
  clouds: CloudsEffect | null
}

/** how fast rain and snow drift (m/s) */
const precipWind = (wind: number, rain: number, snow: number): number => (1.5 + wind * 12.5) * (snow > rain ? 1 : 0.7)
const precipRun = new Odometer({ wind: 0.3, rain: 0, snow: 0 }, precipWind)
/** and the clouds: 4 to 24 m/s, times their speed */
const cloudRun = new Odometer({ wind: 0.3, cloudSpeed: 1 }, (wind, speed) => (4 + wind * 20) * speed)

const _sunV = new Vector3()
const _sunP = new Vector4()

export const passRefs: { current: PassRefs | null } = { current: null }
/** the sun shadow maps (read by the native engine export) */
export const shadowRef: { current: SunShadows | null } = { current: null }

const CLOUD_TYPES: Record<string, { altitude: number; height: number; density: number }[]> = {
  cumulus: [{ altitude: 750, height: 650, density: 0.2 }, { altitude: 1000, height: 1200, density: 0.2 }, { altitude: 7500, height: 500, density: 0.003 }],
  stratus: [{ altitude: 500, height: 400, density: 0.35 }, { altitude: 900, height: 500, density: 0.3 }, { altitude: 7500, height: 500, density: 0.002 }],
  cumulonimbus: [{ altitude: 700, height: 1500, density: 0.3 }, { altitude: 1200, height: 5500, density: 0.25 }, { altitude: 8500, height: 900, density: 0.004 }],
  cirrus: [{ altitude: 750, height: 650, density: 0.0 }, { altitude: 1000, height: 1200, density: 0.0 }, { altitude: 7000, height: 900, density: 0.006 }],
}

interface SkyEffect { name: string; overlay: unknown; shadow: unknown; shadowLength: unknown; update(gl: WebGLRenderer, input: unknown, dt?: number): void }

/** the clouds' haze at sea level (three-clouds hazeDensityScale) */
const hazeDensity = (v: Record<string, number>): number => 3e-5 * (0.2 + (v.haze ?? 0) * 8 + (v.fog ?? 0) * 30 + ((v.rain ?? 0) * 2.5 + (v.rain ?? 0) ** 2 * 2.5) + (v.snow ?? 0) * 2)
/** how fast light from the ground is lost to the air on its way to a camera this high (1/m): the drawn haze (three-clouds
 *  getHaze: none below a fifth of cloud cover, thinner with height) and the clear air's (three-atmosphere's defaults, green) */
const airLoss = (v: Record<string, number>, alt: number, clouds: boolean): number =>
  (clouds ? Math.min(1, Math.max(0, ((v.coverage ?? 0.3) - 0.2) / 0.2)) * hazeDensity(v) * Math.exp(-Math.max(0, alt) / 1000) : 0)
  + 1.36e-5 * Math.exp(-Math.max(0, alt) / 16000) + 4.4e-6 * Math.exp(-Math.max(0, alt) / 2400)

/**
 * Builds the programs of Fast mode, which has no clouds, for the sky and the water; three keeps them with their
 * materials, so the switch finds them ready. The driver builds them beside the drawing: nothing waits here.
 */
function buildWithoutClouds(composer: EffectComposerImpl, gl: WebGLRenderer, water: WaterEffect): void {
  interface P { effects?: { name: string }[]; scene: Scene; camera: Camera }
  const passes = composer.passes as unknown as P[], target = gl.getRenderTarget()
  const skyPass = passes.find(p => p.effects?.some(e => e.name === 'AerialPerspectiveEffect') === true), waterPass = passes.find(p => p.effects?.includes(water) === true)
  const sky = skyPass?.effects?.find(e => e.name === 'AerialPerspectiveEffect') as unknown as SkyEffect | undefined
  if (skyPass == null || sky == null) return
  const { overlay, shadow, shadowLength } = sky, back = water.withoutClouds()
  sky.overlay = sky.shadow = sky.shadowLength = null
  sky.update(gl, null, 0)
  gl.setRenderTarget(composer.inputBuffer)
  try {
    gl.compile(skyPass.scene, skyPass.camera)
    if (waterPass != null) gl.compile(waterPass.scene, waterPass.camera)
  } finally {
    gl.setRenderTarget(target)
    sky.overlay = overlay; sky.shadow = shadow; sky.shadowLength = shadowLength
    sky.update(gl, null, 0)
    back()
  }
}

export const Effects: FC<{ sunDirection: RefObject<Vector3> }> = ({ sunDirection }) => {
  const camera = useThree(s => s.camera) as PerspectiveCamera
  const exporting = useStore(s => s.ui.exporting)
  const previewMode = useStore(s => (s.ui.exporting ? 'final' : s.ui.previewMode))
  const cloudsQuality = exporting ? runtime.exportClouds : 'high'
  const debugView = previewMode === 'unlit' || previewMode === 'normals' || previewMode === 'depth' || previewMode === 'wire'
  const showClouds = previewMode === 'final'
  // Once there, the clouds stay in the chain in Fast mode, switched off: taking them out built the whole chain and
  // its programs again at every switch, which took seconds.
  const [cloudsKept, setCloudsKept] = useState(showClouds)
  if (showClouds && !cloudsKept) setCloudsKept(true)
  const cloudsOn = useRef(showClouds)
  cloudsOn.current = showClouds
  const scene = useThree(s => s.scene)
  const cloudType = useStore(s => s.project.cloudType)
  const [clouds, setClouds] = useState<CloudsEffect | null>(null)
  // Export: renders that only settle tiles are discarded, so the clouds'
  // raymarch (most of the frame cost) is skipped on them; the composite keeps
  // the last cloud image. Warm-up renders afterwards re-converge the history.
  useEffect(() => {
    if (clouds == null) return
    const update = clouds.update.bind(clouds)
    clouds.update = (...args: Parameters<CloudsEffect['update']>) => { if (cloudsOn.current && !(runtime.exportMode && runtime.exportSettling)) update(...args) }
    return () => { clouds.update = update }
  }, [clouds])
  // switched off, the atmosphere draws without them
  const layers = useContext(AtmosphereContext).transientStates
  useLayoutEffect(() => {
    if (clouds == null || layers == null) return
    layers.overlay = showClouds ? clouds.atmosphereOverlay : null
    layers.shadow = showClouds ? clouds.atmosphereShadow : null
    layers.shadowLength = showClouds ? clouds.atmosphereShadowLength : null
  }, [clouds, layers, showClouds])
  const composerRef = useRef<EffectComposerImpl>(null)
  const fastBuilt = useRef<EffectComposerImpl>(null), settled = useRef(0)

  const dof = useMemo(() => new DofPass(camera), [camera])
  const camPass = useMemo(() => new CameraPass(), [])
  const glare = useMemo(() => new GlarePass(), [])
  const preExpose = useMemo(() => new PreExposureEffect(), [])
  const cityLights = useMemo(() => new CityLightsEffect(), [])
  // its own pass: merged into the aerial perspective's shader it pushed that
  // shader past the 16 texture units GPUs guarantee (with cast sun shadows)
  const cityLightsPass = useMemo(() => new EffectPass(camera, cityLights), [camera, cityLights])
  useEffect(() => () => cityLightsPass.dispose(), [cityLightsPass])
  // the tiles' colours before lighting, for the city lights
  const unlitCopy = useMemo(() => new UnlitCopyPass(), [])
  useEffect(() => () => unlitCopy.dispose(), [unlitCopy])
  // live water: classify on the unlit colours, shade after lighting
  const waterMask = useMemo(() => new WaterMaskPass(), [])
  const water = useMemo(() => new WaterEffect(), [])
  const waterPass = useMemo(() => new EffectPass(camera, water), [camera, water])
  useEffect(() => () => { waterMask.dispose(); waterPass.dispose() }, [waterMask, waterPass])
  // the window model finds the glass (its code and files load after the app is up)
  const [glassMarks, setGlassMarks] = useState<GlassMarksPass | null>(null)
  const glassTried = useRef(false), cloudsIn = useRef(false)
  useEffect(() => {
    let pass: GlassMarksPass | null = null, gone = false
    void import('../glass/glassMarks').then(m => {
      if (gone) return
      pass = new m.GlassMarksPass(camera)
      ;(window as unknown as { __dclGlass?: GlassMarksPass }).__dclGlass = pass
      runtime.glass = pass
      setGlassMarks(pass)
    }).catch((e: unknown) => { console.warn('glass model: could not load', e) }).finally(() => { glassTried.current = true })
    return () => { gone = true; if (runtime.glass === pass) runtime.glass = null; pass?.dispose(); setGlassMarks(null) }
  }, [camera])
  // fallen snow: whitens the tiles' colours before they are lit
  const snow = useMemo(() => new SnowEffect(), [])
  const snowPass = useMemo(() => new EffectPass(camera, snow), [camera, snow])
  const lightning = useMemo(() => new LightningPass(camera), [camera])
  useEffect(() => () => lightning.dispose(), [lightning])
  useEffect(() => () => snowPass.dispose(), [snowPass])
  const sunShadows = useMemo(() => new SunShadows(), [])
  useEffect(() => { shadowRef.current = sunShadows; if (import.meta.env.DEV) (window as unknown as { __dclShadows?: SunShadows }).__dclShadows = sunShadows }, [sunShadows])
  useEffect(() => () => sunShadows.dispose(), [sunShadows])
  const cameraEnu = useMemo(() => new Matrix4(), [])
  useEffect(() => () => cityLights.dispose(), [cityLights])
  const precip = useMemo(() => new PrecipPass(camera), [camera])
  const skyPass = useMemo(() => new SkyTrafficPass(camera), [camera])
  const beamPass = useMemo(() => new HeadlightPass(camera), [camera])
  const precipState = useMemo(() => ({ prevT: 0, anchor: new Vector3(), has: false, prev: new Vector3(), vel: new Vector3(), clock: 0, run: 0, local: new Vector3(), basis: new Matrix3(), inv: new Matrix3() }), [])
  const opticsKey = useRef('')
  const fogState = useRef<{ ground: number | null; camAlt: number }>({ ground: null, camAlt: 0 })
  // how much higher the clouds sit than over a place at sea level, and where that was decided
  const cloudLift = useRef<{ m: number; lon: number; lat: number } | null>(null)
  const meter = useMemo(() => {
    const m = new MeterPass()
    m.onMeter = (lum, rgb) => { runtime.meteredLum = lum; updateAutoWB(rgb) } // MeterPass removes the pre-exposure
    return m
  }, [])

  useEffect(() => {
    passRefs.current = { dof, glare, camera: camPass, meter, clouds }
  }, [dof, glare, camPass, meter, clouds])

  // focus picking reads the rendered depth, so it sees everything drawn
  const gl = useThree(s => s.gl)
  useEffect(() => {
    runtime.pickDistance = (x, y) => dof.distanceAt(gl, x, y)
    runtime.readDepth = (w, h) => dof.distanceMap(gl, w, h)
    runtime.pickLater = (x, y, got) => dof.distanceLater(gl, x, y, got)
    runtime.readDepthLater = (w, h) => dof.distanceMapLater(gl, w, h)
    return () => { runtime.pickDistance = () => null; runtime.readDepth = () => null; runtime.pickLater = () => false; runtime.readDepthLater = () => null }
  }, [dof, gl])

  // half-float normals for the atmosphere's post-process lighting
  useLayoutEffect(() => {
    const composer = composerRef.current
    if (composer == null) return
    runtime.composer = composer
    const normalPass = composer.passes.find(p => p instanceof NormalPass) as (NormalPass & { renderTarget: WebGLRenderTarget }) | undefined
    if (normalPass != null) normalPass.renderTarget.texture.type = HalfFloatType
  }, [])

  // cloud layer configuration from the weather settings
  useEffect(() => {
    if (clouds == null) return
    const cfg = CLOUD_TYPES[cloudType] ?? CLOUD_TYPES.cumulus
    cfg.forEach((c, i) => {
      const layer = clouds.cloudLayers[i]
      layer.height = c.height
      layer.densityScale = c.density
    })
  }, [clouds, cloudType])

  const gamut = useMemo(() => new Matrix3(), [])

  // debug views swap every surface's material
  const overrides = useMemo(() => ({
    normals: new MeshNormalMaterial({ flatShading: true }),
    wire: new MeshBasicMaterial({ color: 0x8fb3d9, wireframe: true }),
    depth: new ShaderMaterial({
      vertexShader: 'varying float vDist; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); vDist = -mv.z; gl_Position = projectionMatrix * mv; }',
      fragmentShader: 'varying float vDist; void main(){ float t = clamp((log2(max(vDist,1.0)) - 5.0) / 9.0, 0.0, 1.0); float b = fract(log2(max(vDist,1.0)) * 2.0); vec3 c = mix(mix(vec3(1.0,0.85,0.45), vec3(0.85,0.25,0.35), smoothstep(0.0,0.5,t)), vec3(0.08,0.1,0.35), smoothstep(0.5,1.0,t)) * (0.85 + 0.15 * b); gl_FragColor = vec4(pow(c, vec3(2.2)), 1.0); }',
    }),
  }), [])
  useEffect(() => {
    scene.overrideMaterial = previewMode === 'normals' ? overrides.normals : previewMode === 'wire' ? overrides.wire : previewMode === 'depth' ? overrides.depth : null
    return () => { scene.overrideMaterial = null }
  }, [scene, previewMode, overrides])

  useFrame((_st, delta) => {
    const composer = composerRef.current
    if (composer != null) {
      // the first pictures wait until everything they are made of is there and built
      cloudsIn.current = !cloudsKept || clouds != null
      buildFirst(composer, gl, scene,
        () => cloudsIn.current && glassTried.current && (runtime.glass == null || composer.passes.some(p => p === (runtime.glass as unknown))),
        () => composer.passes.filter(p => p === meter || p === dof || p === (runtime.glass as unknown)),
        c => { const g = runtime.glass as unknown as GlassMarksPass | null; if (g?.sky != null) g.mirror.render(gl, c, g.sky, new Matrix3()) })
      if (boot.state === 'done') pace(composer)
      // the sky without clouds, built while nobody waits for it, so the first switch to Fast is quick too
      if (boot.state === 'done' && showClouds && clouds != null && !runtime.exportMode && fastBuilt.current !== composer) {
        if (++settled.current > 240) { fastBuilt.current = composer; buildWithoutClouds(composer, gl, water) }
      }
      if (runtime.composer !== composer) {
        runtime.composer = composer
        const np = composer.passes.find(p => p instanceof NormalPass) as (NormalPass & { renderTarget: WebGLRenderTarget }) | undefined
        if (np != null && np.renderTarget.texture.type !== HalfFloatType) { np.renderTarget.texture.type = HalfFloatType; np.renderTarget.dispose() }
      }
      // effects must follow the near/far planes we set every frame
      composer.passes.forEach(pass => {
        if (pass.fullscreenMaterial instanceof EffectMaterial) pass.fullscreenMaterial.adoptCameraSettings(camera)
      })
    }
    const { project } = getState()
    const v = runtime.values
    const lens = getLens(project.lensId, project.customLenses)
    const body = getBody(project.bodyId)
    const ex = runtime.exposure
    const t = runtime.exportMode ? runtime.exportTime : getState().ui.time
    // pre-exposure for this frame: everything below is in pre-exposed units
    runtime.preExposure = debugView ? 1 : preExposureFor(ex?.scale ?? 10)
    preExpose.gain = runtime.preExposure
    {
      // artificial light at night
      const np = composer?.passes.find(ps => ps instanceof NormalPass) as (NormalPass & { renderTarget: WebGLRenderTarget }) | undefined
      const { east, north, up } = enu(camera.position)
      cameraEnu.makeBasis(east, north, up).setPosition(camera.position)
      const visM = lightVisibilityM(v)
      if (runtime.gl != null) cityLights.sync({
        renderer: runtime.gl, camera, cameraEnu, normalBuffer: np?.renderTarget.texture ?? null, albedoBuffer: debugView ? null : unlitCopy.target.texture, agl: runtime.agl,
        urban: cityNet.urban, strength: project.cityLights ?? 1, sunElevationDeg: runtime.sunElevation,
        hourLocal: v.timeOfDay ?? 12, visibilityM: visM, cdUnits: 1.44 / K_CAL, seed: project.trafficSeed,
      })
      // fallen snow (uses the street map frame the city lights just synced)
      const lm = composer?.passes.find(ps => ps instanceof LightingMaskPass) as LightingMaskPass | undefined
      snow.sync({
        camera, height: Math.max(1, gl.domElement.height), amount: v.snowCover ?? 0,
        normalBuffer: np?.renderTarget.texture ?? null, litMask: lm?.texture ?? null, waterMask: waterMask.target.texture,
        roadMask: cityLights.map.roadMask.texture, street: cityLights.uniforms,
      })
      snowPass.enabled = (v.snowCover ?? 0) > 0 && lm != null
      // lightning (deterministic from the timeline time and the project seed)
      const lp = lightning.params
      lp.rate = v.lightning ?? 0
      lp.time = t
      lp.seed = project.trafficSeed
      lp.agl = runtime.agl
      lp.cdUnits = 1.44 / K_CAL
      lp.normalBuffer = np?.renderTarget.texture ?? null
      lp.albedoMask = waterMask.target.texture
      lightning.enabled = lp.rate > 0 && !debugView
      lightning.boltsPass.enabled = lightning.enabled
      // live water
      const wm = waterMask.material.uniforms
      waterMask.useMap({ waterMap: cityLights.map.waterMap.texture, viewToEnu: cityLights.uniforms.get('viewToEnu')!, camEnu: cityLights.uniforms.get('camEnu')!, mapRect: cityLights.uniforms.get('mapRect')! })
      waterMask.setCamera(camera as PerspectiveCamera)
      wm.normalBuffer.value = np?.renderTarget.texture ?? null
      ;(wm.upView.value as Vector3).copy(up).transformDirection(camera.matrixWorldInverse)
      if (glassMarks != null) {
        // (the lights need the windows too, from dusk on)
        const lights = getSettings().glassLights && (project.cityLights ?? 1) > 0 && runtime.sunElevation < 6
        glassMarks.mirrors = (v.glassReflect ?? 1) > 0
        glassMarks.on = getSettings().glassModel && !debugView && (glassMarks.mirrors || lights)
        cityLights.useGlass(glassMarks.coming && lights ? { map: glassMarks.target.texture, panes: glassMarks.panes, reach: glassMarks.reach } : null)
        glassMarks.normals = np?.renderTarget.texture ?? null
        glassMarks.sky = (composer?.passes.flatMap(ps => (ps as unknown as { effects?: { name: string }[] }).effects ?? []).find(e => e.name === 'AerialPerspectiveEffect') ?? null) as unknown as SkySource | null
      }
      const sd = sunDirection.current
      const cov = v.coverage ?? 0
      const sunScale = (1 - 0.85 * Math.pow(cov, 1.6)) * (1 - 0.8 * (v.fog ?? 0)) * (1 - 0.6 * (v.rain ?? 0))
      const sc = runtime.sunColor
      if (glassMarks != null) { glassMarks.weather.cloud = cov; glassMarks.weather.sun.set(sc.r, sc.g, sc.b).multiplyScalar(sunScale); glassMarks.weather.sunDir.copy(sd ?? up) }
      water.sync({
        camera, height: Math.max(1, gl.domElement.height), mask: waterMask.target.texture, wind: v.wind ?? 0.3,
        time: integratedTime(project.tracks, 'waveSpeed', t, v.waveSpeed ?? 1), waveHeight: v.waveHeight ?? 1, waveDirDeg: v.waveDir ?? 90, reflect: v.waterReflect ?? 1,
        windMost: peak(project.tracks, 'wind', v.wind ?? 0.3), waveMost: peak(project.tracks, 'waveHeight', v.waveHeight ?? 1), turning: (project.tracks.waveDir?.length ?? 0) > 1,
        strength: (project.liveWater ?? true) && np != null ? 1 : 0, rays: runtime.exportMode && runtime.exportSubframes <= 1 ? 32 : previewMode === 'fast' ? 10 : 16,
        normalBuffer: debugView ? null : np?.renderTarget.texture ?? null, glass: v.glassReflect ?? 1,
        air: airLoss(v, ecefToGeo(camera.position).alt, clouds != null), glassMix: [v.glassGlint ?? 1, v.glassMirror ?? 1, v.glassFar ?? 1], glassMap: glassMarks?.coming === true ? { map: glassMarks.target.texture, sky: glassMarks.city.target.texture, toView: glassMarks.toView, reach: glassMarks.reach, gain: (1 - 0.7 * (v.fog ?? 0)) * (1 - 0.5 * (v.rain ?? 0)) * (1 - 0.35 * cov * cov) } : null, glassShow: getSettings().glassModelShow && !runtime.exportMode,
        sunWorld: sd ?? up, sunE: { r: sc.r * sunScale, g: sc.g * sunScale, b: sc.b * sunScale },
        shadow: (project.sunShadows ?? true) ? sunShadows.uniforms : null,
        clouds: cloudShadowSource(composerRef.current),
        map: {
          waterMap: cityLights.map.waterMap.texture,
          viewToEnu: cityLights.uniforms.get('viewToEnu')!.value as Matrix3, camEnu: cityLights.uniforms.get('camEnu')!.value as Vector3,
          mapRect: cityLights.uniforms.get('mapRect')!.value as Vector4, ocean: cityNet.net?.coast === true,
          lightMap: cityLights.uniforms.get('lightMap')!.value as Texture | null, groundMap: cityLights.uniforms.get('groundMap')!.value as Texture | null,
          bridgeMap: cityLights.uniforms.get('bridgeMap')!.value as Texture | null,
          minorRadius: cityLights.uniforms.get('minorRadius')!.value as number, urbanFar: cityLights.uniforms.get('urbanFar')!.value as number,
        },
      })
    }
    meter.gain = runtime.preExposure

    // --- ground under the camera, for the fog deck and the rain volume -------
    // On the terrain, fixed in the world (stableGround: the street level of
    // each 700 m cell). The live AGL ray jumps with every roof and tree; the
    // fog deck and the rain shafts (placed by height above ground) used to
    // jump with it. Glide to a new cell's ground instead of stepping.
    {
      const cg = ecefToGeo(camera.position)
      const street = stableGround(cg.lon, cg.lat, cg.alt, runtime.agl, !runtime.exportMode || runtime.groundSnap, runtime.tilesBusy?.() === false), gTarget = street ?? cg.alt - Math.max(0, runtime.agl)
      const fs = fogState.current
      const step = runtime.exportMode ? 1 / Math.max(1, project.fps) : Math.min(0.1, delta)
      fs.ground = fs.ground == null || Math.abs(fs.ground - gTarget) > 300 ? gTarget : fs.ground + (gTarget - fs.ground) * Math.min(1, step * 0.7)
      fs.camAlt = cg.alt
      // The cloud heights are above the ground of the area: over a high plateau or in the mountains they would
      // otherwise lie on it. In coarse steps and only for a new area, so they don't bob along in a move.
      const at = cloudLift.current
      if (street != null && runtime.tilesBusy?.() === false && (at == null || (!runtime.exportMode && distanceMeters(at.lon, at.lat, cg.lon, cg.lat) > 15000))) cloudLift.current = { m: fs.ground < 300 ? 0 : Math.floor(fs.ground / 250) * 250, lon: cg.lon, lat: cg.lat }
    }

    // --- clouds: weather & deterministic wind drift -------------------------
    if (clouds != null) {
      // Full-resolution clouds, no temporal upscaling. Upscaling marches one
      // pixel in 16 per frame and fills the rest from reprojected history,
      // which smears the sky over every silhouette as a dotted halo when the
      // camera moves or shakes (worst on skylines at dusk). Half resolution
      // leaves a thick bright rim from the bilinear upsample. (A preset may
      // reset these, so they are enforced every frame.)
      if (clouds.temporalUpscale) clouds.temporalUpscale = false
      if (clouds.resolutionScale !== 1) clouds.resolutionScale = 1
      clouds.coverage = v.coverage ?? 0.3
      clouds.localWeatherVelocity.set(0, 0)
      clouds.shapeVelocity.set(0, 0, 0)
      clouds.shapeDetailVelocity.set(0, 0, 0)
      // Real-world drift: clouds move with the wind at their altitude
      // (≈ 4–24 m/s), converted to the clouds' texture spaces (shape repeat
      // 3e-4 /m, detail 6e-3 /m, weather tile 100 km). cloudSpeed is a
      // timelapse multiplier (1 = real time).
      const dist = cloudRun.at(project.tracks, v, t)
      const { east } = enu(camera.position)
      clouds.localWeatherOffset.set(-dist * 1e-5, 0)
      clouds.shapeOffset.copy(east).multiplyScalar(-dist * 3e-4)
      clouds.shapeDetailOffset.copy(east).multiplyScalar(-dist * 1.15 * 6e-3)
      const unif = (clouds as unknown as { clouds: { hazeDensityScale: number } }).clouds
      if (unif != null) unif.hazeDensityScale = hazeDensity(v)
      const base = CLOUD_TYPES[cloudType] ?? CLOUD_TYPES.cumulus, lift = cloudLift.current?.m ?? 0
      base.forEach((c, i) => { clouds.cloudLayers[i].altitude = c.altitude + lift })
      // ground fog in the spare 4th layer, sitting on the terrain under us
      const fog = v.fog ?? 0
      const fogLayer = clouds.cloudLayers[3]
      const fs = fogState.current
      fogLayer.channel = 'a'
      fogLayer.altitude = Math.max(-100, (fs.ground ?? 0) - 30)
      fogLayer.height = 60 + fog * 260
      fogLayer.densityScale = fog * 0.06
      fogLayer.shapeAmount = 0.4
      fogLayer.shapeDetailAmount = 0.6
      fogLayer.coverageFilterWidth = 1
      fogLayer.shadow = false
    }

    // --- lens blur ------------------------------------------------------------
    const p = dof.params
    p.focalMm = runtime.focalEff
    p.fNumber = ex?.N ?? v.tstop
    p.focusM = runtime.autoFocus
    p.tilt = lens.tiltMax != null ? Math.max(-lens.tiltMax, Math.min(lens.tiltMax, v.lensTilt ?? 0)) * Math.PI / 180 : 0
    p.tiltAxis = (v.tsRotate ?? 0) * Math.PI / 180
    p.sensorWmm = runtime.sensorUsedW
    p.blades = lens.irisBlades
    // stopping down closes the blades into their straight-edged polygon, and the
    // smaller iris is no longer clipped by the rear element (cat-eye shrinks)
    const stopsDown = Math.log2(Math.max(p.fNumber, lens.tStopMin) / lens.tStopMin) * 2
    p.bladeCurve = lens.bladeCurvature * Math.max(0.15, 1 - stopsDown * 0.28)
    p.bladeRotation = 0.35 + lens.irisBlades * 0.13
    p.squeeze = lens.squeeze
    // edge bokeh bends with the lens's edge character (mumps): strong on vintage anamorphics, slight on modern ones
    p.anaBend = lens.squeeze > 1 ? Math.min(1, lens.mumps * 2) : 0
    p.catEye = lens.catEye * Math.max(0, 1 - stopsDown * 0.4)
    p.fringe = Math.min(1, lens.chromaticAberration * 1.6)
    // highlights well above the scene's average are scattered as real aperture sprites
    p.highlightThreshold = Math.max(runtime.meteredLum, 1e-7) * 8 * runtime.preExposure
    p.bokehEdge = lens.bokehEdge
    p.onion = lens.onionRings
    p.edgeSoft = lens.edgeSoftness * 2 * (lens.tStopMin / Math.max(p.fNumber, lens.tStopMin))
    // Export: each motion-blur sub-frame gathers with a rotated sample pattern,
    // so their noise averages out across the shutter: a total of ~384 samples
    // costs 48 per sub-frame at 8 sub-frames instead of 256.
    const S = runtime.exportSubframes
    p.quality = runtime.exportMode ? (S > 1 ? Math.max(48, Math.min(256, Math.round(384 / S))) : 256) : previewMode === 'fast' ? 32 : 96
    const jit = (runtime as unknown as { jitter?: [number, number] }).jitter
    p.spin = runtime.exportMode && S > 1 && jit != null ? [(jit[0] + 0.5) * 2 * Math.PI, jit[1] + 0.5] : [0, 0.5]
    // renders the exporter throws away (tile settling, warm-up) skip the lens
    // blur and glare: neither carries state between frames
    const warm = runtime.exportMode && runtime.exportWarm
    dof.enabled = !debugView && !warm

    // --- camera body / flare / output -----------------------------------------
    const c = camPass.params
    c.exposure = (ex?.scale ?? 10) / runtime.preExposure
    const wb = project.wbAuto ? autoWB() : whiteBalanceGains(v.kelvin ?? 5600, project.tint)
    c.wbGains.set(wb[0], wb[1], wb[2])
    c.distortion = lensDistortion(lens, v.focal ?? lens.focalMin)
    c.mumps = lens.mumps
    c.ca = lensCa(lens)
    c.lensFill = runtime.lensFill
    c.vignette = lens.vignette * Math.min(1, 1.6 * lens.tStopMin / Math.max(p.fNumber, lens.tStopMin) + 0.25)
    c.lensContrast = lens.contrast
    c.halation = lens.halation
    // Airy disc radius in output pixels: 1.22 λ N over the photosite pitch
    const outW = composer?.inputBuffer?.width ?? 1920
    c.diffBlur = (1.22 * 0.00055 * p.fNumber) / (body.sensorWidth / outW)
    // rolling shutter: angle swept during readout, as a fraction of the FOV
    const readout = (body.readout ?? 0) / 1000
    const hf = Math.max(runtime.fovH, 1e-3)
    const vf = hf / camera.aspect
    c.rsSkew.set(runtime.angVel.yaw * readout / hf, -runtime.angVel.pitch * readout / vf)

    // --- glare: diffraction PSF, coating ghosts, streaks, dirt ----------------
    const g = glare.params
    const stopKey = `${lens.id}|${Math.round(p.fNumber * 2) / 2}|${lens.irisBlades}|${lens.bladeCurvature}|${lens.starburst}|${lens.veilingGlare}`
    if (stopKey !== opticsKey.current) {
      opticsKey.current = stopKey
      const psf = computePSF(lens, p.fNumber)
      g.psf = psf.texture
      g.psfDensity = psf.density
      g.psfSize = psf.size
      const coat = coatingFor(lens)
      for (let i = 0; i < g.ghostTints.length; i++) {
        const t = ghostTint(coat.type, coat.lambda0, i)
        // blend toward the lens's signature colour so presets keep identity
        const sig = hexToRgb(lens.coatingColor)
        const m = Math.max(t[0], t[1], t[2], 1e-9)
        const lum = (t[0] + t[1] + t[2]) / 3
        g.ghostTints[i].set(
          lum * (0.6 * t[0] / m + 0.4 * sig[0]),
          lum * (0.6 * t[1] / m + 0.4 * sig[1]),
          lum * (0.6 * t[2] / m + 0.4 * sig[2]),
        )
      }
    }
    g.exposure = (ex?.scale ?? 10) / runtime.preExposure
    const fl = lens.flareIntensity
    g.glare = 0.005 * (0.4 + lens.starburst * 1.2 + lens.veilingGlare) * project.glare
    g.spriteFull = (0.5 + lens.starburst * 0.6) * starScale(lens, p.fNumber)
    g.squeeze = lens.squeeze
    g.ghostCount = Math.round(lens.ghostCount)
    g.ghostGain = 44 * lens.ghostIntensity * fl
    g.blades = lens.irisBlades
    g.bladeCurve = lens.bladeCurvature
    g.streak = lens.streakIntensity * fl * 0.004
    g.streakLength = Math.min(2, lens.streakLength * 2.2)
    g.streakColor.fromArray(hexToRgb(lens.streakColor))
    // near-field scatter: a few % of the energy for a good modern lens (more
    // for vintage, low-contrast glass). Thousands of clipped headlights made
    // the old 7% read as fog around every road.
    g.halo = 0.01 + project.bloom * 0.045 + lens.veilingGlare * 0.05 + Math.max(0, -lens.contrast) * 0.05
    g.dirt = project.dirt === 'clean' ? null : dirtTexture(project.dirt)
    g.drops = project.dirt === 'droplets' ? dropletTexture() : null
    // raindrops: drops keep landing on the glass, faster in heavier rain
    g.rainDrops = project.dirt === 'raindrops'
    g.dropTime = t * (project.dropSpeed ?? 1)
    g.dropDensity = (project.dropAmount ?? 0.5) * ((v.rain ?? 0) > 0 ? 0.45 + 0.55 * (v.rain ?? 0) : 0.6)
    g.dirtAmount = project.dirtAmount * 0.72
    {
      // Defocus of dust on the front element. A speck x mm in front of the
      // entrance pupil spreads over the pupil (f/N), seen against a frame
      // that is x·H/f tall at that distance: radius ≈ f² / (2·N·x·H).
      // So dust shows on wide lenses stopped down and vanishes on long lenses
      // wide open. Focusing closer shrinks it a little (1 - x/s).
      const f = runtime.focalEff
      const x = 15 + 0.6 * f // mm, pupil sits deeper in longer lenses
      const H = body.sensorHeight
      const near = Math.max(0, 1 - (x / 1000) / Math.max(0.05, p.focusM))
      // capped at 1.2% of the frame: past that the marks averaged into an even
      // film and every type but water drops was invisible in daylight
      g.dirtBlur = Math.min(0.012, Math.max(0.0015, (f * f) / (2 * Math.max(0.7, p.fNumber) * x * H) * near))
    }
    // sun position for the dirt (lights dust even from outside the frame)
    {
      const sd = sunDirection.current
      g.sunAmt = 0
      g.sunUv.set(0.5, 50) // far off-screen unless the sun is ahead
      g.sunRadius = Math.tan(0.00465) / (2 * Math.tan(camera.fov * Math.PI / 360))
      g.sunVeil = 0
      g.sunGhost.set(0, 0, 0)
      if (sd != null) {
        _sunV.copy(sd).transformDirection(camera.matrixWorldInverse)
        const up = enu(camera.position).up
        const elev = sd.dot(up)
        if (_sunV.z < -0.05 && elev > -0.02) {
          _sunP.set(_sunV.x, _sunV.y, _sunV.z, 0).applyMatrix4(camera.projectionMatrix)
          const w = Math.max(1e-4, _sunP.w)
          g.sunUv.set(_sunP.x / w * 0.5 + 0.5, _sunP.y / w * 0.5 + 0.5)
          // dimmer through clouds/haze and near the horizon
          const cov = v.coverage ?? 0
          g.sunAmt = 4 * Math.min(1, elev * 8 + 0.15) * (1 - 0.85 * cov * cov) * (1 - 0.6 * (v.haze ?? 0)) * (1 - 0.9 * (v.fog ?? 0))
          g.sunTint.set(1, 0.92 + 0.08 * Math.min(1, elev * 4), 0.78 + 0.2 * Math.min(1, elev * 4))
          // How far the sun sits outside the frame (deg). The front element still
          // takes in light from beyond the field of view, cut off by the hood and
          // barrel over several degrees, so a sun just out of shot still flares.
          const hf = Math.max(runtime.fovH, 1e-3), vf = 2 * Math.atan(Math.tan(hf / 2) / camera.aspect)
          const ax = Math.abs(Math.atan2(_sunV.x, -_sunV.z)) - hf / 2
          const ay = Math.abs(Math.atan2(_sunV.y, -_sunV.z)) - vf / 2
          const outDeg = Math.max(ax, ay) * 180 / Math.PI
          const accept = outDeg <= 0 ? 1 : Math.exp(-outDeg / (4 + 6 * Math.min(1, hf / 1.4)))
          g.sunVeil = lens.veilingGlare * fl * 0.12 * (g.sunAmt / 4) * accept
          // Once the disc has left the frame, it stops lighting pyramid cells, so
          // feed it to the ghosts directly. Energy matches an in-frame sun: a fully
          // covered level-2 cell reads ~57k after HDR restore.
          const leave = Math.min(1, Math.max(0, (outDeg + 0.27) / 0.54))
          if (leave > 0) {
            const l2w = Math.max(1, Math.round(glare.size[0] / 16)), l2h = Math.max(1, Math.round(glare.size[1] / 16))
            const cellSr = (hf / l2w) * (vf / l2h)
            const sunSr = Math.PI * (0.00465 ** 2)
            const e = 57000 * (sunSr / cellSr) * (g.sunAmt / 4) * accept * leave
            g.sunGhost.set(g.sunTint.x * e, g.sunTint.y * e, g.sunTint.z * e)
          }
        }
      }
    }
    g.dispersion = 0.015 + lens.chromaticAberration * 0.05
    g.cloudShadow = showClouds ? clouds?.atmosphereShadow ?? null : null
    camera.getWorldPosition(g.cameraPos)
    g.veil = lens.veilingGlare * 0.02 * fl
    g.enabled = !debugView
    glare.enabled = !debugView && !(runtime.exportMode && runtime.exportWarm)

    c.rain = v.rain ?? 0
    c.snow = v.snow ?? 0
    c.wind = v.wind ?? 0
    c.time = t
    c.medium = body.medium ?? 0
    // The tape camcorder looks transferred to progressive (the user found its
    // combing read as noise, 2026-12-08); the 2009 HD news camera keeps its
    // 1080i field weave, so motion combs (user, 2026-12-08).
    // (SD deliveries of it weave the 480-line raster instead)
    const outH = (RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]).h
    c.fieldLines = c.medium === 3 ? (outH <= 576 ? 480 : 1080) : 0
    const iso = ex?.iso ?? 100
    c.grain = project.grain * body.noise * Math.sqrt(iso / body.baseISO) * 0.6
    c.sharpen = project.sharpen * (0.5 + lens.sharpness * 0.5)
    c.dynamicRange = body.dynamicRange
    // a real camera's own colour already holds its contrast, so the codec's "punch" would count it twice
    const ownLook = project.displayTransform === 'camera' && body.look != null ? packedLook(body.look) : null
    c.transform = ownLook != null ? 3 : project.displayTransform === 'aces' ? 1 : project.displayTransform === 'filmic-soft' ? 2 : 0
    if (ownLook != null) c.look = ownLook
    const fmt = LOG_FORMATS.find(f => f.id === project.logFormat) ?? LOG_FORMATS[0]
    c.curve = CURVE_INDEX[fmt.curve]
    const m = rec709To(fmt.gamut)
    gamut.set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8])
    c.gamut = gamut
    if (!runtime.exportMode) c.mode = project.monitor === 'log' ? 1 : 0

    // --- precipitation: 3D particles around the camera -----------------------------
    {
      const ps = precipState
      const pp = precip.params
      if (!ps.has || camera.position.distanceTo(ps.anchor) > 4000) {
        ps.anchor.copy(camera.position)
        const { east, north, up } = enu(ps.anchor)
        ps.basis.set(east.x, north.x, up.x, east.y, north.y, up.y, east.z, north.z, up.z)
        ps.inv.copy(ps.basis).transpose()
        ps.has = false
      }
      ps.local.copy(camera.position).sub(ps.anchor).applyMatrix3(ps.inv)
      // Camera velocity for streak length. In export, motion-blur sub-frames
      // are shutter/N apart, so use the real shot-time difference (a fixed
      // 1/fps step made the velocity, and so the streaks, wildly too long).
      const stepDt = runtime.exportMode ? t - ps.prevT : Math.min(Math.max(delta, 1e-4), 0.1)
      if (ps.has && stepDt > 1e-5) {
        const inst = ps.local.clone().sub(ps.prev).divideScalar(stepDt)
        if (inst.length() < 200) ps.vel.lerp(inst, runtime.exportMode ? 1 : 0.25)
      } else if (!ps.has) ps.vel.set(0, 0, 0)
      if (!runtime.exportMode || stepDt > 1e-5 || !ps.has) ps.prev.copy(ps.local)
      ps.prevT = t
      ps.has = true
      if (!runtime.exportMode) ps.clock += stepDt
      pp.rain = debugView ? 0 : v.rain ?? 0
      pp.snow = debugView ? 0 : v.snow ?? 0
      pp.snowVis = v.snowVis ?? 1
      pp.snowFlakes = v.snowFlakes ?? 1
      const windMs = precipWind(v.wind ?? 0.3, pp.rain, pp.snow)
      pp.wind.set(windMs, windMs * 0.25, 0)
      // (while the shot stands still in the editor the rain goes on falling, by a clock of its own)
      const run = precipRun.at(project.tracks, v, t)
      ps.run = runtime.exportMode ? run : ps.run + windMs * stepDt
      pp.run.set(ps.run, ps.run * 0.25)
      pp.shaftRun.set(run, run * 0.25)
      pp.camVel.copy(ps.vel)
      pp.camLocal.copy(ps.local)
      pp.enuBasis.copy(ps.basis)
      // in export each motion-blur sub-frame covers its own slice of the shutter
      // (sub-frames are spread over the shutter at spacing t/(n-1); segments
      // slightly overlap so the summed streak is continuous, not beaded)
      const nSub = runtime.exportMode ? Math.max(1, runtime.exportSubframes) : 1
      pp.shutter = (ex?.t ?? 1 / 48) * (nSub > 1 ? 1.2 / (nSub - 1) : 1)
      pp.time = runtime.exportMode ? t : ps.clock
      pp.focusDist = runtime.autoFocus
      pp.agl = fogState.current.ground != null ? fogState.current.camAlt - fogState.current.ground : runtime.agl
      const fM = runtime.focalEff / 1000
      pp.cocK = (fM * fM / Math.max(p.fNumber, 0.5)) / (p.sensorWmm / 1000) * (composer?.inputBuffer?.width ?? 1920)
      precip.enabled = pp.rain > 0.001 || pp.snow > 0.001
    }
    c.raw = debugView
    const cd = body.codec
    c.codec.on = project.codecSim && cd != null && !debugView
    if (cd != null) {
      c.codec.comp = cd.compression
      c.codec.nr = cd.nr
      c.codec.sharp = cd.oversharpen
      c.codec.c420 = cd.chroma420
      c.codec.punch = c.transform === 3 ? 0 : cd.punch
      // macroblocks are 8 px at the camera's native resolution (toy cams ~720p)
      const outW2 = composer?.inputBuffer?.width ?? 1920
      const native = cd.compression > 0.7 ? 1280 : cd.compression > 0.4 ? 1920 : 3840
      c.codec.block = Math.max(4, Math.round(8 * outW2 / native))
    }
    const overlay = getState().ui.overlay
    camPass.materialB.uniforms.focusBuffer.value = dof.focusBuffer
    camPass.peakOutputWidth = (RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]).w
    c.overlay = runtime.exportMode || debugView ? 0 : overlay === 'falsecolor' ? 1 : overlay === 'zebra' ? 2 : overlay === 'peaking' && dof.enabled ? 3 : 0

    const sd = sunDirection.current
    meter.interval = runtime.exportMode ? 1 : 4
    meter.sync = runtime.exportMode
    if (sd != null) skyTraffic.sunView.copy(sd).transformDirection(camera.matrixWorldInverse)
    skyPass.enabled = !debugView && (skyTraffic.nLights > 0 || skyTraffic.nTrail > 0)
    beamPass.enabled = !debugView && headlights.n > 0
    beamPass.normalBuffer = (composer?.passes.find(ps => ps instanceof NormalPass) as (NormalPass & { renderTarget: WebGLRenderTarget }) | undefined)?.renderTarget.texture ?? null
    beamPass.albedoBuffer = unlitCopy.target.texture
    if (sd != null) {
      const { up } = enu(camera.position)
      runtime.sunElevation = Math.asin(Math.max(-1, Math.min(1, sd.dot(up)))) * 180 / Math.PI
      // Below the camera's true horizon the Earth hides the sun, but the sky
      // shader still draws its disc wherever no tile covers a below-horizon
      // pixel (gaps between buildings, unloaded tiles, the tileset's edge). At
      // full solar radiance, times the night pre-exposure, that flooded the
      // glare, the halo and the meter at dusk. Hide it once it has set.
      const ae = composerRef.current?.passes.flatMap(ps => (ps as unknown as { effects?: { name: string }[] }).effects ?? []).find(e => e.name === 'AerialPerspectiveEffect') as { sun: boolean; sunAngularRadius: number; uniforms: Map<string, { value: number }> } | undefined
      if (ae != null) {
        // takram bug: the effect's constructor fills cosSunAngularRadius with
        // the radius itself (0.0047) instead of its cosine (0.99999), so every
        // sky pixel within ~90° of the sun runs the sun-disc branch. Its
        // antialiasing uses screen derivatives, which break beside pixels that
        // returned early (cloud cores, geometry), so cloud edges and the
        // horizon got speckled with the full solar radiance. The setter
        // computes the cosine.
        const cosU = ae.uniforms.get('cosSunAngularRadius')
        // oxlint-disable-next-line no-self-assign
        if (cosU != null && cosU.value < 0.99) ae.sunAngularRadius = ae.sunAngularRadius
        const h = Math.max(0, runtime.values.alt ?? runtime.agl)
        const dipDeg = Math.acos(6371000 / (6371000 + h)) * 180 / Math.PI
        const show = runtime.sunElevation > -(dipDeg + 0.5)
        if (ae.sun !== show) ae.sun = show
        // cast sun shadows from the tiles (the shader side is patched in, see atmospherePatch.ts)
        const fx = ae as unknown as { defines: Map<string, string>; uniforms: Map<string, Uniform>; setChanged: () => void }
        if (!fx.defines.has('DCL_BOUNCE')) { fx.uniforms.set('dclBounce', new Uniform(new Vector3())); fx.defines.set('DCL_BOUNCE', '1'); fx.setChanged() }
        ;(fx.uniforms.get('dclBounce')!.value as Vector3).set(...bounceOf(runtime.values), Math.max(0, Math.min(1, runtime.values.snowCover ?? 0)))
        const want = (project.sunShadows ?? true) && !debugView
        if (want !== fx.defines.has('DCL_SUN_SHADOW')) {
          if (want) {
            for (const [k, u] of Object.entries(sunShadows.uniforms)) fx.uniforms.set(k, u)
            fx.defines.set('DCL_SUN_SHADOW', '1')
          } else fx.defines.delete('DCL_SUN_SHADOW')
          fx.setChanged()
        }
        if (want && runtime.tiles != null) {
          // height above the street (fogState), not above whichever roof is below: that jumps
          const fs = fogState.current
          sunShadows.update(gl, runtime.tiles as unknown as ShadowTiles, camera, sd, runtime.sunElevation, Math.max(30, fs.ground != null ? fs.camAlt - fs.ground : runtime.agl), 2 / ((camera as PerspectiveCamera).projectionMatrix.elements[5] * gl.domElement.height), runtime.exportMode)
        }
      }
    }
  })

  return (
    <EffectComposer ref={composerRef} multisampling={0} enableNormalPass frameBufferType={FloatType}>
      <>
        {!debugView && <primitive object={waterMask} />}
        {!debugView && glassMarks != null && <primitive object={glassMarks} />}
        <LightingMask selectionLayer={LIGHTING_MASK_LAYER} />
        {!debugView && <primitive object={snowPass} />}
        {!debugView && <primitive object={unlitCopy} />}
        {(cloudsKept && !debugView) && <Clouds
          ref={setClouds}
          qualityPreset={cloudsQuality}
          localWeatherTexture="/assets/clouds/local_weather.png"
          shapeTexture="/assets/clouds/shape.bin"
          shapeDetailTexture="/assets/clouds/shape_detail.bin"
          turbulenceTexture="/assets/clouds/turbulence.png"
          stbnTexture="/assets/core/stbn.bin"
          shadow-farScale={0.25}
          haze
        />}
        {!debugView && <AerialPerspective sky sunLight skyLight correctGeometricError albedoScale={2 / Math.PI} stbnTexture="/assets/core/stbn.bin" />}
        {!debugView && <primitive object={cityLightsPass} />}
        {!debugView && <primitive object={beamPass} />}
        {!debugView && <primitive object={lightning} />}
        {!debugView && <primitive object={waterPass} />}
        {!debugView && <primitive object={lightning.boltsPass} />}
        <primitive object={preExpose} />
        <primitive object={skyPass} />
        {/* meter the scene itself, before rain, lens blur and glare */}
        <primitive object={meter} />
        <primitive object={precip} />
        <primitive object={dof} />
        <primitive object={glare} />
        <primitive object={camPass} />
      </>
    </EffectComposer>
  )
}

// Grey-world auto white balance from the meter's colour average.
/** light thrown back by the ground: strength, and the share of it the sun reaches (streets lie half in shade, and clouds cover more) */
export const bounceOf = (v: Record<string, number>): [number, number] => [Math.max(0, v.bounce ?? 1), 0.55 * (1 - 0.9 * Math.max(0, Math.min(1, v.coverage ?? 0)))]

const awb = new Vector3(1, 1, 1)
function autoWB(): [number, number, number] {
  return [awb.x, awb.y, awb.z]
}
export function updateAutoWB(rgb: [number, number, number]): void {
  const l = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  if (l <= 0) return
  // only partially neutralise: real AWB keeps some warmth/coolness
  const target = new Vector3(l / Math.max(rgb[0], 1e-6), l / Math.max(rgb[1], 1e-6), l / Math.max(rgb[2], 1e-6))
  target.lerp(new Vector3(1, 1, 1), 0.4)
  awb.lerp(target, 0.1)
}
