// Export through the native render engine (native/engine, bundled with the desktop app).
//
// The app stays the author of every frame: it steps through the shot at a small size and low
// map detail, and records what each frame would draw (camera per sub-frame, sun, sky, exposure,
// lens and camera look, clouds, water, city lights, weather, lightning, traffic). The engine then
// renders those frames at full size and full map detail, and the app burns in labels and encodes
// them as before. Each recorded value is what the app's own passes use (checked pixel by pixel
// against the app: TODO.md, native engine CHECKS 1-23).

import { DataUtils, Matrix3, Matrix4, type PerspectiveCamera } from 'three'
import { runtime } from '../state/runtime'
import { getState } from '../state/store'
import { isTauri } from '../lib/native'
import { bounceOf, passRefs, shadowRef } from './Effects'
import { captureTraffic, captureVehicleEnv, takeTrafficLibrary } from './nativeTraffic'

type Num3 = [number, number, number]
type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

/** Where the engine listens: the desktop app starts the bundled one; the browser dev server can use a hand-started one (localStorage dclEnginePort). */
export async function enginePort(): Promise<number | null> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<number>('engine_start')
  }
  const p = Number(localStorage.getItem('dclEnginePort') ?? '')
  return Number.isFinite(p) && p > 0 ? p : null
}

/** Can this project export through the engine? (reason when not) */
export function engineSupport(format: string): string | null {
  const st = getState()
  const src = st.project.source
  if (!isTauri() && localStorage.getItem('dclEnginePort') == null) return 'only in the desktop app'
  if (src.type !== 'google' && src.type !== 'ion') return 'only for Google 3D Tiles (directly or through Cesium ion)'
  if (src.type === 'google' && src.googleKey === '') return 'needs a Google Maps key'
  if (src.type === 'ion' && src.ionToken === '') return 'needs a Cesium ion token'
  if (!['mp4', 'png8', 'jpg', 'mp4-log', 'mov', 'mov-log', 'png16-log', 'exr'].includes(format)) return 'not for this format yet'
  return null
}

const effects = (): Any[] => (runtime.composer as Any).passes.flatMap((p: Any) => p.effects ?? [])
const effect = (name: string): Any => effects().find(e => e.name === name)
const pass = (name: string): Any => (runtime.composer as Any).passes.find((p: Any) => p.name === name)
const arr = (v: Any): Any => (typeof v === 'number' ? v : v?.toArray ? v.toArray() : v)

/** tiles frame (ECEF) <- world */
function worldToTiles(): Matrix4 {
  const g = runtime.tiles!.group
  g.updateMatrixWorld()
  return g.matrixWorld.clone().invert()
}

export function cameraInTiles(cam: PerspectiveCamera): number[] {
  cam.updateMatrixWorld()
  return Array.from(worldToTiles().multiply(cam.matrixWorld).elements)
}

/** vertical field of view (degrees) and lens shift of the current projection, as the engine's Job.lenses */
export function lensOf(cam: PerspectiveCamera): Num3 {
  const e = cam.projectionMatrix.elements
  return [2 * Math.atan(1 / e[5]) * 180 / Math.PI, e[8], e[9]]
}

function cityOf(): Any {
  const cl = effect('CityLightsEffect')
  if (cl == null) return null
  const U = (k: string): Any => cl.uniforms.get(k).value
  // the street map's ENU frame from the live uniforms: viewToEnu = W2E * camRot, camEnu = W2E * (camPos - origin)
  const cam = runtime.camera!
  cam.updateMatrixWorld()
  const camRot = new Matrix3().setFromMatrix4(cam.matrixWorld)
  const w2e = U('viewToEnu').clone().multiply(camRot.clone().transpose())
  const e2w = w2e.clone().transpose()
  const origin = cam.position.clone().sub(U('camEnu').clone().applyMatrix3(e2w))
  const m = new Matrix4().setFromMatrix3(e2w).setPosition(origin)
  const enuToTiles = Array.from(worldToTiles().multiply(m).elements)
  const mr = U('mapRect')
  return {
    enuToTiles, hasMap: mr.w > 0.5, strength: U('strength'), cdUnits: U('cdUnits'), urban: U('urban'), urbanFar: U('urbanFar'), streetOn: U('streetOn'),
    occupancy: U('occupancy'), beta: U('beta'), skyGlow: U('skyGlow'), patOff: U('patOff').toArray(), minorRadius: U('minorRadius'), mapHalf: mr.z, waterZ: [mr.x, mr.y],
    groundZ: U('groundZ'), groundOn: U('groundOn') > 0.5, glowColor: U('glowColor').toArray(), fillColor: U('fillColor').toArray(),
  }
}

function shadowOf(): Any {
  const s = shadowRef.current as Any
  if (s == null || !(s.uniforms.dclShadowOn.value > 0)) return null
  const g = runtime.tiles!.group
  g.updateMatrixWorld()
  const v = (c: Any): number[] => Array.from(c.matrixWorldInverse.clone().multiply(g.matrixWorld).elements)
  return { view0: v(s.near.cam), view1: v(s.far.cam), radius: [s.near.radius, s.far.radius], far: [s.near.cam.far, s.far.cam.far], shift: s.uniforms.dclShadowShift.value.toArray(), on: s.uniforms.dclShadowOn.value }
}

const CLOUD_KEYS = ['coverage', 'scatteringCoefficient', 'absorptionCoefficient', 'localWeatherRepeat', 'localWeatherOffset', 'shapeRepeat', 'shapeOffset', 'shapeDetailRepeat', 'shapeDetailOffset', 'turbulenceRepeat', 'turbulenceDisplacement', 'minLayerHeights', 'maxLayerHeights', 'minIntervalHeights', 'maxIntervalHeights', 'densityScales', 'shapeAmounts', 'shapeDetailAmounts', 'weatherExponents', 'shapeAlteringBiases', 'coverageFilterWidths', 'minHeight', 'maxHeight', 'shadowTopHeight', 'shadowBottomHeight', 'shadowLayerMask', 'bottomRadius', 'altitudeCorrection', 'sunDirection', 'cameraHeight', 'cameraNear', 'cameraFar', 'mipLevelScale', 'skyLightScale', 'groundBounceScale', 'powderScale', 'powderExponent', 'maxIterationCount', 'minStepSize', 'maxStepSize', 'maxRayDistance', 'perspectiveStepScale', 'minDensity', 'minExtinction', 'minTransmittance', 'maxIterationCountToSun', 'maxIterationCountToGround', 'minSecondaryStepSize', 'secondaryStepScale', 'shadowFar', 'maxShadowFilterRadius', 'maxShadowLengthIterationCount', 'minShadowLengthStepSize', 'maxShadowLengthRayDistance', 'hazeDensityScale', 'hazeExponent', 'hazeScatteringCoefficient', 'hazeAbsorptionCoefficient']

function cloudsOf(): Any {
  const ce = effect('CloudsEffect'), ae = effect('AerialPerspectiveEffect')
  if (ce == null || (ce.coverage ?? 0) <= 0) return null
  const cu = ce.cloudsPass.currentMaterial.uniforms, su = ce.shadowPass.currentMaterial.uniforms
  const m = (x: Any): number[] => Array.from(x.elements)
  const out: Any = {}
  for (const k of CLOUD_KEYS) out[k] = arr(cu[k].value)
  const dp = cu.densityProfile.value
  out.densityProfile = { expTerms: dp.expTerms.toArray(), exponents: dp.exponents.toArray(), linearTerms: dp.linearTerms.toArray(), constantTerms: dp.constantTerms.toArray() }
  const n = ce.shadowMaps.cascadeCount
  out.shadowIntervals = cu.shadowIntervals.value.slice(0, n).map((x: Any) => x.toArray())
  out.shadowMatrices = cu.shadowMatrices.value.slice(0, n).map(m)
  out.viewMatrix = m(cu.viewMatrix.value)
  out.inverseShadowMatrices = su.inverseShadowMatrices.value.slice(0, n).map(m)
  out.shadowMaxIterationCount = su.maxIterationCount.value; out.shadowMinStepSize = su.minStepSize.value; out.shadowMaxStepSize = su.maxStepSize.value
  out.shadowMinDensity = su.minDensity.value; out.shadowMinExtinction = su.minExtinction.value; out.shadowMinTransmittance = su.minTransmittance.value
  out.opticalDepthTailScale = su.opticalDepthTailScale.value
  out.shadowMapSize = ce.shadowMaps.mapSize.x
  out.apShadowRadius = ae.uniforms.get('shadowRadius')?.value ?? 0
  return out
}

function waterOf(): Any {
  const we = effect('WaterEffect')
  if (we == null) return null
  const v = runtime.values
  const U = (k: string): Any => we.uniforms.get(k).value
  const se = U('sunE')
  return { strength: U('strength'), time: U('time'), wind: v.wind ?? 0.3, waveHeight: v.waveHeight ?? 1, waveDirDeg: v.waveDir ?? 90, reflect: v.waterReflect ?? 1, waveMost: [U('waveWind'), U('waveTall')], turning: U('waveTurn') >= 0, glass: U('glassK'), glassMix: U('glassMix').toArray(), glassGain: we.uniforms.get('glassGain')?.value ?? 1, sunE: [se.x, se.y, se.z], air: U('air'), ocean: U('ocean') > 0.5 }
}

function starsOf(): number[] | null {
  let pts: Any = null
  runtime.scene?.traverse((o: Any) => { if (o.isPoints && o.material?.name === 'StarsMaterial') pts = o })
  if (pts == null || !pts.visible) return null
  pts.updateMatrixWorld()
  return Array.from(new Matrix3().setFromMatrix4(worldToTiles().multiply(pts.matrixWorld)).elements)
}

function lightningOf(time: number, fps: number): Any {
  const lp = pass('LightningPass')
  if (lp == null || !(lp.params.rate > 0)) return null
  const p = lp.params
  const strikes = [...(lp.strikes as Map<number, Any>).values()].map(s => ({ id: s.id, t0: s.t0, ground: s.ground, pos: s.pos.toArray(), basis: Array.from(s.basis.elements) }))
  return { rate: p.rate, seed: p.seed, agl: p.agl, cdUnits: p.cdUnits, time, fps, strikes }
}

function precipOf(): Any {
  const pr = pass('PrecipPass')
  if (pr == null) return null
  const p = pr.params
  if (!(p.rain > 0) && !(p.snow > 0)) return null
  const a = (v: Any): Num3 => [v.x, v.y, v.z]
  return { rain: p.rain, snow: p.snow, wind: a(p.wind), camVel: a(p.camVel), camLocal: a(p.camLocal), enuBasis: Array.from(p.enuBasis.elements), shutter: p.shutter, time: p.time, run: [p.run.x, p.run.y], focusDist: p.focusDist, cocK: p.cocK, agl: p.agl,
    // 0 reads as 'not sent' (1) in the engine: flakes off goes as a tiny amount
    snowVis: p.snowVis ?? 1, snowFlakes: Math.max(1e-6, p.snowFlakes ?? 1) }
}

/** the frame's lighting (AtmosJob) */
export function atmosphereOf(time: number, fps: number): Any {
  const ae = effect('AerialPerspectiveEffect')
  const U = (k: string): Any => ae.uniforms.get(k).value
  return {
    sun: U('sunDirection').toArray(), sun_disc: ae.sun, moon: ae.moon ? U('moonDirection').toArray() : null, moon_radius: U('moonAngularRadius'),
    lunar_scale: U('lunarRadianceScale'), alt_corr: U('altitudeCorrection').toArray(), geo_err: U('geometricErrorCorrectionAmount'), albedo_scale: U('albedoScale'),
    pre_exposure: runtime.preExposure, city: cityOf(), shadow: shadowOf(), water: waterOf(), clouds: cloudsOf(), stars: starsOf(),
    lightning: lightningOf(time, fps), precip: precipOf(),
    // fallen snow (Snow Cover): the engine has had it since 0.6.9, but it was never sent (2026-12-18)
    snow: Math.max(0, Math.min(1, runtime.values.snowCover ?? 0)),
    bounce: bounceOf(runtime.values),
  }
}

/** Lens and camera files the glare uses, uploaded once per export */
export class EngineUploads {
  private psfIds = new Map<string, number>()
  psfs: { file: string; w: number; h: number }[] = []
  dirt: { file: string; w: number; h: number } | null = null
  drops: { file: string; w: number; h: number } | null = null
  private n = 0
  private base: string
  constructor(base: string) { this.base = base }

  async put(name: string, body: ArrayBufferLike | ArrayBufferView): Promise<string> {
    const r = await fetch(`${this.base}/upload/${name}`, { method: 'POST', body: new Blob([body as BlobPart]) })
    if (!r.ok) throw new Error(`The render engine could not take ${name}: ${await r.text()}`)
    this.n++
    return await r.text()
  }

  async glareOf(): Promise<Any> {
    const g = pass('GlarePass')
    if (g == null) return null
    const p = g.params
    let psf: number | null = null
    if (p.psf != null) {
      if (!this.psfIds.has(p.psf.uuid)) {
        const img = p.psf.image
        const file = await this.put(`psf${this.psfs.length}.f16`, img.data.buffer.slice(img.data.byteOffset, img.data.byteOffset + img.data.byteLength))
        this.psfIds.set(p.psf.uuid, this.psfs.length)
        this.psfs.push({ file, w: img.width, h: img.height })
      }
      psf = this.psfIds.get(p.psf.uuid)!
    }
    if (p.dirt != null && this.dirt == null) {
      const cv = p.dirt.image
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data
      this.dirt = { file: await this.put('dirt.rgba8', d.buffer), w: cv.width, h: cv.height }
    }
    if (p.drops != null && this.drops == null) {
      const img = p.drops.image
      this.drops = { file: await this.put('drops.rgba8', img.data.buffer), w: img.width, h: img.height }
    }
    const v3 = (v: Any): Num3 => [v.x, v.y, v.z]
    // how much of the sun comes through the clouds, as the pass worked it out for this frame
    const sv = new Uint16Array(4)
    runtime.gl?.readRenderTargetPixels(g.sunVisTarget, 0, 0, 1, 1, sv)
    const sunVis = p.cloudShadow == null ? 1 : Math.max(0, Math.min(1, DataUtils.fromHalfFloat(sv[0])))
    return {
      enabled: p.enabled, exposure: p.exposure, psf, psfDensity: p.psfDensity, glare: p.glare, spriteFull: p.spriteFull, squeeze: p.squeeze, ghostCount: p.ghostCount,
      ghostGain: p.ghostGain, ghostTints: p.ghostTints.map(v3), blades: p.blades, bladeCurve: p.bladeCurve, streak: p.streak, streakLength: p.streakLength,
      streakColor: v3(p.streakColor), halo: p.halo, dirt: p.dirt != null, dirtAmount: p.dirtAmount, drops: p.drops != null, rainDrops: p.rainDrops,
      dropTime: p.dropTime, dropDensity: p.dropDensity, dirtBlur: p.dirtBlur, sunUv: [p.sunUv.x, p.sunUv.y], sunAmt: p.sunAmt, sunTint: v3(p.sunTint),
      veil: p.veil, veilTint: v3(p.veilTint), sunVeil: p.sunVeil, sunGhost: v3(p.sunGhost), dispersion: p.dispersion, sunRadius: p.sunRadius, sunVis,
    }
  }

  glareAssets(): Any { return { psfs: this.psfs, dirt: this.dirt, drops: this.drops } }

  /** the street-light, bridge, ground and water maps the city lights use */
  async cityMaps(): Promise<Any> {
    const cl = effect('CityLightsEffect')
    if (cl?.map?.target == null) return null
    const gl = runtime.gl!
    const rd = (t: Any, Arr: Any, n: number): Any => { const b = new Arr(t.width * t.height * n); gl.readRenderTargetPixels(t, 0, 0, t.width, t.height, b); return b }
    const lt = cl.map.target
    const gt = cl.uniforms.get('groundMap').value
    const light = { file: await this.put('city_light.f16', rd(lt, Uint16Array, 4).buffer), w: lt.width, h: lt.height }
    const bridge = { file: await this.put('city_bridge.rgba8', rd(cl.map.bridgeMap, Uint8Array, 4).buffer), w: cl.map.bridgeMap.width, h: cl.map.bridgeMap.height }
    const ground = { file: await this.put('city_ground.f32', new Float32Array(gt.image.data).buffer), w: gt.image.width, h: gt.image.height }
    const water = { file: await this.put('city_water.rgba8', rd(cl.map.waterMap, Uint8Array, 4).buffer), w: cl.map.waterMap.width, h: cl.map.waterMap.height }
    // mapped roads: snow cover keeps them clear (plowed), as SnowEffect does
    const rm = cl.map.roadMask
    const road = rm == null ? null : { file: await this.put('city_road.rgba8', rd(rm, Uint8Array, 4).buffer), w: rm.width, h: rm.height }
    return { light, bridge, ground, water, road }
  }

  /** windows found by the window model, and what they mirror frame by frame */
  async glass(): Promise<Any> {
    const r = runtime.glass?.on === true ? runtime.glass.recorded() : null
    if (r == null || r.looks.length === 0) return null
    const perFile = 64, files: string[] = [], mirrors: Any[] = []
    for (let i = 0; i < r.looks.length; i += perFile) {
      const part = r.looks.slice(i, i + perFile), size = part[0].glass.length + part[0].geo.length + part[0].panes.length, b = new Uint8Array(size * part.length)
      part.forEach((l, k) => { b.set(l.glass, k * size); b.set(l.geo, k * size + l.glass.length); b.set(l.panes, k * size + l.glass.length + l.geo.length) })
      files.push(await this.put(`glass_${String(i / perFile).padStart(4, '0')}.bin`, b))
    }
    for (const [f, m] of r.mirrors.entries()) mirrors.push(m == null ? null : { file: await this.put(`mirror_${String(f).padStart(5, '0')}.webp`, await m.image.arrayBuffer()), scale: m.scale })
    const looks = r.looks.map(l => [l.at.x, l.at.y, l.at.z, l.f.x, l.f.y, l.f.z])
    return { files, perFile, looks, mapToTiles: Array.from(worldToTiles().multiply(r.mapToWorld).elements), mirrors }
  }

  async precipSeeds(): Promise<string | null> {
    const pr = pass('PrecipPass')
    const a = pr?.mesh?.geometry?.getAttribute('seed')?.array as Float32Array | undefined
    return a == null ? null : await this.put('precip_seeds.f32', a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength))
  }

  /** this sub-frame's traffic (and any geometry first seen); returns the folder they go in */
  async traffic(frame: number, sub: number): Promise<string | null> {
    if (runtime.scene == null || runtime.camera == null) return null
    // capturing registers the models it meets: take the library after it, or a single
    // sub-frame (a still without motion blur) renders with no vehicles or birds at all
    const rec = captureTraffic(runtime.scene, runtime.camera as PerspectiveCamera)
    const lib = takeTrafficLibrary()
    if (lib != null) await this.put(`lib_${String(this.n).padStart(6, '0')}.trf`, lib)
    const p = await this.put(`f${String(frame).padStart(4, '0')}_s${String(sub).padStart(2, '0')}.trf`, rec)
    return p.slice(0, p.lastIndexOf('/'))
  }

  async vehicleEnv(): Promise<void> {
    const env = runtime.gl == null ? null : captureVehicleEnv(runtime.gl)
    if (env != null) await this.put('env.trf', env)
  }
}

/** the camera look (CameraJob) for this frame; mode 0 = display output */
export async function lookOf(time: number, up: EngineUploads): Promise<Any> {
  const P = passRefs.current!.camera.params as Any
  const d = passRefs.current!.dof.params as Any
  const e = runtime.camera!.projectionMatrix.elements
  return {
    exposure: P.exposure, wbGains: P.wbGains.toArray(), distortion: P.distortion, mumps: P.mumps, lensFill: P.lensFill, ca: P.ca, vignette: P.vignette, lensContrast: P.lensContrast,
    halation: P.halation, diffBlur: P.diffBlur, rsSkew: P.rsSkew.toArray(), mode: 0, curve: P.curve, transform: P.transform, look: P.transform === 3 ? Array.from(P.look) : [], gamut: Array.from(P.gamut.elements),
    codec: P.codec?.on === true ? { comp: P.codec.comp, nr: P.codec.nr, sharp: P.codec.sharp, c420: Number(P.codec.c420), punch: P.codec.punch } : null,
    grain: P.grain, sharpen: P.sharpen, dynamicRange: P.dynamicRange, medium: P.medium, time,
    dof: {
      enabled: d.enabled, focalMm: d.focalMm, fNumber: d.fNumber, focusM: d.focusM, sensorWMm: d.sensorWmm, tiltShift: [1 / e[0], 1 / e[5], e[8], e[9]],
      tilt: d.tilt ?? 0, tiltAxis: d.tiltAxis ?? 0, blades: d.blades, bladeCurve: d.bladeCurve, bladeRotation: d.bladeRotation, squeeze: d.squeeze, anaBend: d.anaBend ?? 0,
      catEye: d.catEye, bokehEdge: d.bokehEdge, onion: d.onion, edgeSoft: d.edgeSoft, fringe: d.fringe, highlightThreshold: d.highlightThreshold, quality: 384,
    },
    glare: await up.glareOf(),
  }
}

/** follow a running engine job: resolves when frame `f` is on disk (or throws with the engine's error) */
export async function waitForFrame(base: string, f: number, signal: AbortSignal, onStatus: (s: string) => void, ext = 'png'): Promise<Blob> {
  const name = `frame_${String(f).padStart(4, '0')}.${ext}`
  let gone = 0
  for (;;) {
    if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
    const r = await fetch(`${base}/out/${name}`)
    if (r.ok) return await r.blob()
    const s = await (await fetch(`${base}/status`)).text()
    if (s.startsWith('ERROR')) throw new Error(`The render engine stopped: ${s.slice(6).trim().replace(/^render stopped: /, '')}`)
    // every frame is on disk before the engine is done: one that is missing now never comes
    if (s.startsWith('DONE') && ++gone > 5) throw new Error(`The render engine finished without frame ${f + 1}. The temporary folder may be full, or something deleted it.`)
    onStatus(s)
    await new Promise(res => setTimeout(res, 400))
  }
}

/** whose map data the frames so far show ("Google;Airbus"); empty with an engine that doesn't say */
export async function readCredits(base: string): Promise<string> {
  const r = await fetch(`${base}/out/credits.txt`)
  return r.ok ? await r.text() : ''
}

export async function readDepth(base: string, f: number, w: number, h: number): Promise<{ w: number; h: number; z: Float32Array; near: number } | null> {
  const r = await fetch(`${base}/out/frame_${String(f).padStart(4, '0')}.depth`)
  if (!r.ok) return null
  const d = new Float32Array(await r.arrayBuffer())
  const z = new Float32Array(d.length * 4)
  for (let i = 0; i < d.length; i++) z[i * 4] = d[i]
  return { w, h, z, near: 1 }
}
