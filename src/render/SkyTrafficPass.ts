// Aircraft lights and contrails, rendered after aerial perspective and before
// depth of field / glare, so they go out of focus and starburst like real
// point sources.
//
//  - Lights are point sprites whose radiance comes from real luminous
//    intensities (cd): E = I·T/d² at the lens, spread over a ~1 px Gaussian,
//    i.e. radiance = E / Ω_pixel. Converted to the renderer's units with the
//    exposure calibration (1 cd/m² = 1.44 / K_CAL units).
//  - Contrails are camera-facing ribbons storing only coverage. The
//    composite brightens what is behind them (sky) toward white with a
//    forward-scattering lobe around the sun, so a contrail picks up the
//    sky's colour at sunset and is invisible against a night sky.
// Both are depth-tested against the scene so buildings and terrain occlude.

import { Pass } from 'postprocessing'
import {
  AddEquation, BasicDepthPacking, BufferAttribute, BufferGeometry, Camera, CustomBlending, HalfFloatType, LinearFilter, Matrix4,
  Mesh, NoBlending, OneFactor, OneMinusSrcAlphaFactor, OrthographicCamera, PerspectiveCamera, Points, Scene, ShaderMaterial,
  Texture, Uniform, Vector2, Vector3, WebGLRenderTarget, WebGLRenderer, type DepthPackingStrategies,
} from 'three'
import { runtime } from '../state/runtime'

export const MAX_LIGHTS = 8192
export const MAX_TRAIL_VERTS = 24000

/** Filled every frame by the Traffic component (view-space positions). */
export const skyTraffic = {
  lightPos: new Float32Array(MAX_LIGHTS * 3),
  lightRad: new Float32Array(MAX_LIGHTS * 3), // E/Ω_px in renderer units (rgb)
  nLights: 0,
  trailPos: new Float32Array(MAX_TRAIL_VERTS * 3),
  trailAttr: new Float32Array(MAX_TRAIL_VERTS * 2), // opacity, across (-1..1)
  nTrail: 0,
  sunView: new Vector3(0, 1, 0),
  contrailVis: 1,
}

const depthTest = /* glsl */ `
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform vec2 resolution;
#include <packing>
bool occluded(float viewZ) {
  float d = texture2D(depthBuffer, gl_FragCoord.xy / resolution).r;
  float sceneZ = d >= 0.99999 ? 1e12 : -perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  return viewZ > sceneZ * 1.0005 + 0.5;
}
`

const lightVert = /* glsl */ `
uniform mat4 projMat;
uniform float spriteSize;
uniform float preExposure;
attribute vec3 rad;
varying vec3 vRad;
varying float vZ;
void main() {
  vRad = rad * preExposure;
  vZ = -position.z;
  gl_Position = projMat * vec4(position, 1.0);
  gl_PointSize = spriteSize;
}
`
const lightFrag = /* glsl */ `
${depthTest}
uniform float spriteSize;
uniform float sigma;
varying vec3 vRad;
varying float vZ;
void main() {
  if (occluded(vZ)) discard;
  // Antialiased point splat: a separable tent of radius sigma px, which has
  // exact unit energy and is exactly zero outside its support. (A Gaussian
  // cut at the sprite edge leaves a visible box and a fat blob around very
  // bright lights.) The lens spreads the light afterwards, in GlarePass.
  vec2 o = (gl_PointCoord - 0.5) * spriteSize;
  vec2 t = max(vec2(0.0), 1.0 - abs(o) / sigma);
  float k = t.x * t.y / (sigma * sigma);
  // capped ~14 stops above white: a train's headlight at night overflowed the half-float
  // image, and the infinities came out of the later passes as black specks
  gl_FragColor = vec4(min(vRad * k, vec3(2e4)), 0.0);
}
`

const trailVert = /* glsl */ `
uniform mat4 projMat;
attribute vec2 ta;
varying vec2 vA;
varying float vZ;
void main() {
  vA = ta;
  vZ = -position.z;
  gl_Position = projMat * vec4(position, 1.0);
}
`
const trailFrag = /* glsl */ `
${depthTest}
varying vec2 vA;
varying float vZ;
void main() {
  if (occluded(vZ)) discard;
  // Gaussian-ish density profile across the plume
  float prof = exp(-vA.y * vA.y * 3.0);
  gl_FragColor = vec4(0.0, 0.0, 0.0, clamp(vA.x * prof, 0.0, 1.0));
}
`

const fsVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`
const compFrag = /* glsl */ `
uniform sampler2D inputBuffer;
uniform sampler2D sky;
uniform mat4 invProj;
uniform vec3 sunView;
uniform float contrailVis;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(inputBuffer, vUv);
  vec4 s = texture2D(sky, vUv);
  if (s.a > 1e-4) {
    vec4 p = invProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
    vec3 dir = normalize(p.xyz / p.w);
    float mu = max(dot(dir, sunView), 0.0);
    // ice crystals: strong forward scattering near the sun + diffuse part
    float phase = 0.8 + 3.0 * pow(mu, 12.0) + 0.6 * pow(mu, 3.0);
    float L = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 lit = mix(c.rgb, vec3(L), 0.6) * 2.4 * phase;
    c.rgb = mix(c.rgb, lit, s.a * contrailVis);
  }
  c.rgb = min(c.rgb + s.rgb, vec3(3e4));
  gl_FragColor = c;
}
`

export class SkyTrafficPass extends Pass {
  viewCamera: Camera
  private target: WebGLRenderTarget
  private lightMat: ShaderMaterial
  private trailMat: ShaderMaterial
  private comp: ShaderMaterial
  private sScene = new Scene()
  private sCam = new OrthographicCamera()
  private lightGeo = new BufferGeometry()
  private trailGeo = new BufferGeometry()
  private _inv = new Matrix4()

  constructor(camera: Camera) {
    super('SkyTrafficPass')
    this.viewCamera = camera
    this.needsDepthTexture = true
    this.needsSwap = true
    this.target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
    const common = () => ({
      projMat: new Uniform(new Matrix4()), depthBuffer: new Uniform<Texture | null>(null), cameraNear: new Uniform(1), cameraFar: new Uniform(1e7),
      resolution: new Uniform(new Vector2(1, 1)),
    })
    // colour: additive; alpha: union of coverages
    const blend = {
      transparent: true, depthTest: false, depthWrite: false, blending: CustomBlending,
      blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor,
      blendEquationAlpha: AddEquation, blendSrcAlpha: OneFactor, blendDstAlpha: OneMinusSrcAlphaFactor,
    } as const
    this.lightMat = new ShaderMaterial({ vertexShader: lightVert, fragmentShader: lightFrag, ...blend, uniforms: { ...common(), spriteSize: new Uniform(4), sigma: new Uniform(1.0), preExposure: new Uniform(1) } })
    this.trailMat = new ShaderMaterial({ vertexShader: trailVert, fragmentShader: trailFrag, ...blend, uniforms: common() })
    this.lightGeo.setAttribute('position', new BufferAttribute(skyTraffic.lightPos, 3))
    this.lightGeo.setAttribute('rad', new BufferAttribute(skyTraffic.lightRad, 3))
    this.trailGeo.setAttribute('position', new BufferAttribute(skyTraffic.trailPos, 3))
    this.trailGeo.setAttribute('ta', new BufferAttribute(skyTraffic.trailAttr, 2))
    const pts = new Points(this.lightGeo, this.lightMat)
    const trails = new Mesh(this.trailGeo, this.trailMat)
    pts.frustumCulled = false; trails.frustumCulled = false
    this.sScene.add(trails, pts)
    this.comp = new ShaderMaterial({
      vertexShader: fsVert, fragmentShader: compFrag, depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: { inputBuffer: new Uniform(null), sky: new Uniform(this.target.texture), invProj: new Uniform(new Matrix4()), sunView: new Uniform(new Vector3()), contrailVis: new Uniform(1) },
    })
    this.fullscreenMaterial = this.comp
  }

  override setDepthTexture(depthTexture: Texture, _packing: DepthPackingStrategies = BasicDepthPacking): void {
    this.lightMat.uniforms.depthBuffer.value = depthTexture
    this.trailMat.uniforms.depthBuffer.value = depthTexture
  }

  override setSize(width: number, height: number): void {
    this.target.setSize(width, height)
    ;(this.lightMat.uniforms.resolution.value as Vector2).set(width, height)
    ;(this.trailMat.uniforms.resolution.value as Vector2).set(width, height)
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget): void {
    const cam = this.viewCamera as PerspectiveCamera
    const st = skyTraffic
    for (const m of [this.lightMat, this.trailMat]) {
      ;(m.uniforms.projMat.value as Matrix4).copy(cam.projectionMatrix)
      m.uniforms.cameraNear.value = cam.near
      m.uniforms.cameraFar.value = cam.far
    }
    // the splat scales with render size so a light keeps the same angular footprint
    const scale = Math.max(1, this.target.height / 1080)
    this.lightMat.uniforms.sigma.value = scale
    this.lightMat.uniforms.spriteSize.value = 2 * Math.ceil(scale) + 2
    this.lightGeo.setDrawRange(0, st.nLights)
    this.lightGeo.attributes.position.needsUpdate = true
    this.lightGeo.attributes.rad.needsUpdate = true
    this.lightMat.uniforms.preExposure.value = runtime.preExposure
    this.trailGeo.setDrawRange(0, st.nTrail)
    this.trailGeo.attributes.position.needsUpdate = true
    this.trailGeo.attributes.ta.needsUpdate = true

    renderer.setRenderTarget(this.target)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    if (st.nLights > 0 || st.nTrail > 0) {
      const ac = renderer.autoClear
      renderer.autoClear = false
      renderer.render(this.sScene, this.sCam)
      renderer.autoClear = ac
    }
    const cu = this.comp.uniforms
    cu.inputBuffer.value = inputBuffer.texture
    ;(cu.invProj.value as Matrix4).copy(this._inv.copy(cam.projectionMatrix).invert())
    ;(cu.sunView.value as Vector3).copy(st.sunView)
    cu.contrailVis.value = st.contrailVis
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer)
    renderer.render(this.scene, this.camera)
  }

  override dispose(): void {
    super.dispose()
    this.target.dispose()
    this.lightMat.dispose(); this.trailMat.dispose(); this.comp.dispose()
    this.lightGeo.dispose(); this.trailGeo.dispose()
  }
}
