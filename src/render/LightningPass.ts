// Lightning: thunderstorm strikes, set by the keyframable "Lightning" rate.
//
// - Strikes come from the timeline time and the project seed (1 s slots,
//   each with a chance of a strike), so a render shows the same storm as
//   the preview.
// - About 40% are cloud-to-ground: a branching channel from the cloud base
//   to the ground, fixed in the world where it struck, drawn with a hot core
//   and a glow and hidden behind buildings (depth test). The rest flash
//   inside the clouds and only light them.
// - A flash is 3–4 return strokes (~10 ms each) over a few tenths of a
//   second, with a dim continuing current between them.
// - Each flash lights the scene from the cloud above: illuminance falling
//   off with distance (a few lux at 5 km, like a lit street at night; lost in
//   daylight, as real flashes are), and a glow in the sky around the strike.
// - Runs in scene units before pre-exposure, like the city lights.

import { Pass } from 'postprocessing'
import {
  AdditiveBlending, BasicDepthPacking, DoubleSide, BufferGeometry, Float32BufferAttribute, HalfFloatType, LinearFilter, Matrix3,
  Matrix4, Mesh, NoBlending, OrthographicCamera, Scene, ShaderMaterial, Uniform, Vector3, WebGLRenderTarget,
  type DepthPackingStrategies, type PerspectiveCamera, type Texture, type WebGLRenderer,
} from 'three'
import { enu } from '../lib/geo'

const boltVert = /* glsl */ `
#include <packing>
attribute vec3 pa;      // segment start, view space (m)
attribute vec3 pb;      // segment end
attribute vec2 corner;  // x: 0 start / 1 end, y: -1..1 across
attribute float widthM; // channel glow width (m)
attribute float bright;
attribute float mirror; // 1: the channel's reflection in water
attribute vec3 preal;   // reflection: the real channel point this vertex mirrors (view space)
uniform mat4 projMat;
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
varying float vOcc;
uniform vec2 resolution;
varying float vAcross;
varying float vBright;
varying float vDepth;
varying float vWidthPx;
varying float vMirror;
void main() {
  vec3 a = pa, b = pb;
  vMirror = mirror;
  // reflection: hidden where the real channel point is hidden (shore,
  // buildings); tested per vertex so it fades along the channel instead of
  // breaking into specks along a jagged skyline
  vOcc = 1.0;
  if (mirror > 0.5) {
    vec4 rc = projMat * vec4(preal, 1.0);
    vec2 ruv = rc.xy / rc.w * 0.5 + 0.5;
    if (rc.w > 0.0 && ruv.x > 0.0 && ruv.y > 0.0 && ruv.x < 1.0 && ruv.y < 1.0) {
      float rd = textureLod(depthBuffer, ruv, 0.0).r;
      float rz = rd >= 0.99999 ? 1e9 : -perspectiveDepthToViewZ(rd, cameraNear, cameraFar);
      vOcc = -preal.z > rz ? 0.0 : 1.0;
    }
  }
  if (a.z > -1.0 && b.z > -1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 ca = projMat * vec4(a, 1.0), cb = projMat * vec4(b, 1.0);
  vec2 sa = ca.xy / ca.w * 0.5 * resolution, sb = cb.xy / cb.w * 0.5 * resolution;
  vec2 d = sb - sa;
  vec2 dir = length(d) > 1e-4 ? normalize(d) : vec2(0.0, 1.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  vec3 p = mix(a, b, corner.x);
  float focalPx = projMat[1][1] * resolution.y * 0.5;
  // at least ~3 px so the core and glow resolve; wider up close
  float wPx = max(widthM * focalPx / max(-p.z, 1.0), 3.0);
  vec2 s = mix(sa, sb, corner.x) + nrm * corner.y * wPx * 0.5 + dir * (corner.x * 2.0 - 1.0) * wPx * 0.25;
  vec4 c = projMat * vec4(p, 1.0);
  gl_Position = vec4(s / (0.5 * resolution) * c.w, c.z, c.w);
  vAcross = corner.y;
  vBright = bright;
  vDepth = -p.z;
  vWidthPx = wPx;
}
`
const boltFrag = /* glsl */ `
#include <packing>
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform vec2 resolution;
uniform vec3 boltColor;
uniform sampler2D waterMask; // r: live-water coverage
uniform float time;
// cd/m² -> scene units, applied here: the channel core is millions of cd/m²,
// past the largest half float (65504), so in cd/m² the target clipped it
uniform float boltUnits;
varying float vOcc;
float rh(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float rn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(rh(i), rh(i + vec2(1.0, 0.0)), u.x), mix(rh(i + vec2(0.0, 1.0)), rh(i + vec2(1.0, 1.0)), u.x), u.y);
}
varying float vAcross;
varying float vBright;
varying float vDepth;
varying float vWidthPx;
varying float vMirror;
void main() {
  vec2 uv = gl_FragCoord.xy / resolution;
  float x = abs(vAcross);
  float corePx = 1.2 / vWidthPx;
  float core = 1.0 - smoothstep(corePx * 0.5, corePx, x);
  float glow = exp(-x * x * 9.0);
  if (vMirror > 0.5) {
    // the mirror image lies under the surface, behind the water's own depth:
    // show it only where the frame sees water (anything else in front of
    // the water, buildings or shore, isn't masked as water). Waves break the
    // core up into a softer, wider glow.
    float wm = texture2D(waterMask, uv).r;
    if (wm < 0.05) discard;
    // (for a camera near the water the mirrored viewpoint is close to the
    // real one, so what hides the channel's foot hides its reflection too)
    wm *= vOcc;
    if (wm < 0.02) discard;
    // ripples break the mirror image into short horizontal glints that
    // shimmer: bright where a wave facet tilts the channel into view, dark
    // between (energy kept on average)
    vec2 q = gl_FragCoord.xy / resolution.y * vec2(18.0, 110.0);
    float rip = rn(q + vec2(time * 0.7, time * 2.3)) * 0.65 + rn(q * 2.3 + vec2(-time * 1.1, time * 3.1)) * 0.35;
    float glit = smoothstep(0.55, 0.72, rip) * 3.0;
    gl_FragColor = vec4(boltColor * vBright * boltUnits * wm * glit * (core * 1.2 + glow * 0.8), 1.0);
    return;
  }
  float d = texture2D(depthBuffer, uv).r;
  float sceneZ = d >= 0.99999 ? 1e9 : -perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  if (vDepth > sceneZ) discard;
  // a thin white-hot core (about a pixel) inside a violet-blue glow
  gl_FragColor = vec4(boltColor * vBright * boltUnits * (core * 6.0 + glow * 0.6), 1.0);
}
`
const compVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`
const compFrag = /* glsl */ `
#include <packing>
uniform sampler2D inputBuffer;
uniform sampler2D bolts;
uniform sampler2D depthBuffer;
uniform sampler2D albedoMask; // g,b,a: sqrt-encoded unlit tile colour
uniform sampler2D normalBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform mat4 projInv;
uniform vec3 upView;
uniform vec3 strikeView;      // direction to the flash (cloud base above the strike), view space
uniform float flashLux;       // illuminance on the ground from this flash (lux, at the scene)
uniform float skyCd;          // peak sky glow around the flash (cd/m²)
uniform float skyFill;        // overall sky brightening (cd/m²)
uniform float cdUnits;        // cd/m² -> scene units
uniform vec3 flashColor;
varying vec2 vUv;
void main() {
  vec3 col = texture2D(inputBuffer, vUv).rgb;
  float d = texture2D(depthBuffer, vUv).r;
  vec4 vp = projInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 dirV = normalize(vp.xyz / vp.w);
  if (flashLux > 0.0 || skyCd > 0.0) {
    if (d >= 0.99999) {
      // the cloud deck glows around the flash and lights up overall
      float c = max(dot(dirV, strikeView), -1.0);
      float ang = acos(clamp(c, -1.0, 1.0));
      float above = smoothstep(-0.05, 0.15, dot(dirV, upView));
      col += flashColor * (skyCd * exp(-ang * ang / 0.09) + skyFill) * above * cdUnits;
    } else {
      vec3 alb = texture2D(albedoMask, vUv).gba;
      alb *= alb;
      vec3 nRaw = texture2D(normalBuffer, vUv).xyz;
      float up = nRaw == vec3(0.0) ? 0.6 : dot(normalize(nRaw * 2.0 - 1.0), upView);
      // light from the cloud deck above: roofs and ground most, walls less
      float k = mix(0.35, 1.0, clamp(up * 0.5 + 0.5, 0.0, 1.0));
      col += alb * flashColor * (flashLux * k / 3.14159265) * cdUnits;
    }
  }
  gl_FragColor = vec4(col, 1.0);
}
`
// The channels go on after the live water: its sky reflection reads sky
// pixels from the frame as if infinitely far, and smeared a bolt drawn
// before it into a bright blob away from the strike. The bolts draw their own
// reflection instead (mirrored about the water at the strike).
const boltsCompFrag = /* glsl */ `
uniform sampler2D inputBuffer;
uniform sampler2D bolts;  // already in scene units
varying vec2 vUv;
void main() {
  gl_FragColor = vec4(texture2D(inputBuffer, vUv).rgb + texture2D(bolts, vUv).rgb, 1.0);
}
`

/** Adds the lightning channels (rendered by LightningPass) to the frame. */
export class LightningBoltsPass extends Pass {
  readonly material: ShaderMaterial
  constructor(bolts: Texture) {
    super('LightningBoltsPass')
    this.needsSwap = true
    this.material = new ShaderMaterial({
      vertexShader: compVert, fragmentShader: boltsCompFrag, depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: { inputBuffer: new Uniform(null), bolts: new Uniform(bolts) },
    })
    this.fullscreenMaterial = this.material
  }
  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget): void {
    this.material.uniforms.inputBuffer.value = inputBuffer.texture
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer)
    renderer.render(this.scene, this.camera)
  }
  override dispose(): void { super.dispose(); this.material.dispose() }
}

interface Strike {
  id: number
  t0: number
  ground: boolean
  /** strike point (ground) in world (ECEF) */
  pos: Vector3
  /** channel segments in the strike's local ENU (m): x0,y0,z0,x1,y1,z1,width,bright */
  segs: number[]
  basis: Matrix3 // ENU -> world
  dist: number
}

const hash = (n: number): number => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }

/** brightness envelope of a flash, t seconds after it began (peak 1) */
function envelope(t: number, id: number): number {
  if (t < 0 || t > 0.9) return 0
  const n = 2 + Math.floor(hash(id * 3.1) * 3) // 3–5 strokes
  let e = 0
  let at = 0
  for (let i = 0; i < n; i++) {
    const amp = i === 0 ? 1 : 0.4 + 0.5 * hash(id * 7.7 + i)
    const dt = t - at
    if (dt >= 0) e += amp * Math.exp(-dt / 0.014) + 0.08 * amp * (dt < 0.12 ? 1 - dt / 0.12 : 0)
    at += 0.04 + 0.12 * hash(id * 5.3 + i)
  }
  return Math.min(1.4, e)
}

function makeChannel(id: number, top: number): number[] {
  const segs: number[] = []
  let r = id * 13.7
  const rnd = (): number => hash(r += 1.618)
  // main channel: midpoint displacement from cloud base to the ground
  const start: [number, number, number] = [(rnd() - 0.5) * 600, (rnd() - 0.5) * 600, top]
  let pts: [number, number, number][] = [start, [0, 0, 0]]
  for (let level = 0; level < 7; level++) {
    const next: [number, number, number][] = [pts[0]]
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
      const j = len * 0.22
      next.push([(a[0] + b[0]) / 2 + (rnd() - 0.5) * j, (a[1] + b[1]) / 2 + (rnd() - 0.5) * j, (a[2] + b[2]) / 2 + (rnd() - 0.5) * j * 0.3], b)
    }
    pts = next
  }
  for (let i = 0; i + 1 < pts.length; i++) segs.push(...pts[i], ...pts[i + 1], 6, 1)
  // branches: forks off the upper channel, heading down and out, fading
  const nb = 3 + Math.floor(rnd() * 4)
  for (let b = 0; b < nb; b++) {
    let p = pts[Math.floor(rnd() * pts.length * 0.7)]
    const ang = rnd() * Math.PI * 2
    const len = 150 + rnd() * 450
    const steps = 12 + Math.floor(rnd() * 14)
    const br = 0.25 + rnd() * 0.35
    for (let s = 0; s < steps; s++) {
      const step = len / steps
      const q: [number, number, number] = [p[0] + Math.cos(ang) * step * 0.7 + (rnd() - 0.5) * step, p[1] + Math.sin(ang) * step * 0.7 + (rnd() - 0.5) * step, p[2] - step * (0.6 + rnd() * 0.5)]
      if (q[2] < 30) break
      segs.push(...p, ...q, 3, br * (1 - s / steps))
      p = q
    }
  }
  return segs
}

export interface LightningParams {
  rate: number // 0..1 (slider)
  time: number // timeline seconds
  seed: number
  agl: number
  cdUnits: number
  normalBuffer: Texture | null
  albedoMask: Texture | null
}

export class LightningPass extends Pass {
  params: LightningParams = { rate: 0, time: 0, seed: 1, agl: 100, cdUnits: 1, normalBuffer: null, albedoMask: null }
  private viewCamera: PerspectiveCamera
  private boltTarget = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  /** composite the channels with this, after the water */
  readonly boltsPass = new LightningBoltsPass(this.boltTarget.texture)
  private boltMat: ShaderMaterial
  private comp: ShaderMaterial
  private boltGeo = new BufferGeometry()
  private boltScene = new Scene()
  private boltCam = new OrthographicCamera()
  private strikes = new Map<number, Strike>()
  private _v = new Vector3()
  private _w = new Vector3()
  private _m = new Matrix4()

  constructor(camera: PerspectiveCamera) {
    super('LightningPass')
    this.viewCamera = camera
    this.needsDepthTexture = true
    this.needsSwap = true
    this.boltMat = new ShaderMaterial({
      vertexShader: boltVert, fragmentShader: boltFrag, blending: AdditiveBlending, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true,
      uniforms: {
        projMat: new Uniform(new Matrix4()), resolution: new Uniform({ x: 1, y: 1 }), depthBuffer: new Uniform(null),
        cameraNear: new Uniform(1), cameraFar: new Uniform(1e7), boltColor: new Uniform(new Vector3(0.82, 0.86, 1.0)),
        waterMask: new Uniform(null), time: new Uniform(0), boltUnits: new Uniform(1),
      },
    })
    const mesh = new Mesh(this.boltGeo, this.boltMat)
    mesh.frustumCulled = false
    this.boltScene.add(mesh)
    this.comp = new ShaderMaterial({
      vertexShader: compVert, fragmentShader: compFrag, depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: {
        inputBuffer: new Uniform(null), bolts: new Uniform(this.boltTarget.texture), depthBuffer: new Uniform(null),
        albedoMask: new Uniform(null), normalBuffer: new Uniform(null), cameraNear: new Uniform(1), cameraFar: new Uniform(1e7),
        projInv: new Uniform(new Matrix4()), upView: new Uniform(new Vector3(0, 1, 0)), strikeView: new Uniform(new Vector3(0, 0, -1)),
        flashLux: new Uniform(0), skyCd: new Uniform(0), skyFill: new Uniform(0), cdUnits: new Uniform(1),
        flashColor: new Uniform(new Vector3(0.85, 0.88, 1.0)),
      },
    })
    this.fullscreenMaterial = this.comp
  }

  override setDepthTexture(depthTexture: Texture, _packing: DepthPackingStrategies = BasicDepthPacking): void {
    this.boltMat.uniforms.depthBuffer.value = depthTexture
    this.comp.uniforms.depthBuffer.value = depthTexture
  }

  override setSize(width: number, height: number): void {
    this.boltTarget.setSize(width, height)
    this.boltMat.uniforms.resolution.value = { x: width, y: height }
  }

  /** flashes active at time t (started within the last second) */
  private active(t: number): { id: number; t0: number; ground: boolean }[] {
    const p = this.params
    // strikes per second: an active storm cell, up to one every ~2 s
    const rate = Math.pow(Math.max(0, p.rate), 1.5) * 0.5
    const out: { id: number; t0: number; ground: boolean }[] = []
    for (let k = Math.floor(t) - 1; k <= Math.floor(t); k++) {
      const id = k * 7919 + p.seed * 104729
      if (hash(id) >= rate) continue
      const t0 = k + hash(id * 1.37) * 0.9
      if (t - t0 >= 0 && t - t0 < 0.9) out.push({ id, t0, ground: hash(id * 2.71) < 0.4 })
    }
    return out
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget): void {
    const p = this.params
    const cam = this.viewCamera
    const cu = this.comp.uniforms
    cu.inputBuffer.value = inputBuffer.texture
    cu.cdUnits.value = p.cdUnits
    this.boltMat.uniforms.boltUnits.value = p.cdUnits
    this.boltMat.uniforms.waterMask.value = p.albedoMask
    this.boltMat.uniforms.time.value = p.time
    cu.albedoMask.value = p.albedoMask
    cu.normalBuffer.value = p.normalBuffer
    cu.cameraNear.value = cam.near
    cu.cameraFar.value = cam.far
    ;(cu.projInv.value as Matrix4).copy(cam.projectionMatrixInverse)
    const camPos = this._v.setFromMatrixPosition(cam.matrixWorld)
    const { east, north, up } = enu(camPos)
    ;(cu.upView.value as Vector3).copy(up).transformDirection(cam.matrixWorldInverse)

    const live = p.rate > 0 ? this.active(p.time) : []
    // forget strikes that are over
    for (const id of [...this.strikes.keys()]) if (!live.some(l => l.id === id)) this.strikes.delete(id)
    let lux = 0, sky = 0, fill = 0, best = -1
    const segA: number[] = [], segB: number[] = [], corner: number[] = [], wid: number[] = [], bri: number[] = [], mir: number[] = [], real: number[] = []
    const view = this._m.copy(cam.matrixWorldInverse)
    for (const l of live) {
      let s = this.strikes.get(l.id)
      if (s == null) {
        // placed where it struck, relative to the camera when it began; most
        // strikes fall in the direction the camera looks (a storm in shot)
        const fwd = this._w.set(0, 0, -1).transformDirection(cam.matrixWorld)
        const hd = Math.atan2(fwd.dot(east), fwd.dot(north))
        const inView = hash(l.id * 4.4) < 0.6
        const bearing = inView ? hd + (hash(l.id * 6.1) - 0.5) * 1.0 : hash(l.id * 6.1) * Math.PI * 2
        const dist = 1500 + Math.pow(hash(l.id * 8.3), 1.5) * 10000
        const ground = camPos.clone()
          .addScaledVector(east, Math.sin(bearing) * dist).addScaledVector(north, Math.cos(bearing) * dist)
          .addScaledVector(up, -Math.max(0, p.agl))
        const e2 = enu(ground)
        const basis = new Matrix3().set(e2.east.x, e2.north.x, e2.up.x, e2.east.y, e2.north.y, e2.up.y, e2.east.z, e2.north.z, e2.up.z)
        const top = 1200 + hash(l.id * 9.9) * 800
        s = { id: l.id, t0: l.t0, ground: l.ground, pos: ground, segs: l.ground ? makeChannel(l.id, top) : [], basis, dist }
        this.strikes.set(l.id, s)
      }
      const env = envelope(p.time - s.t0, s.id)
      if (env <= 0) continue
      const d = camPos.distanceTo(s.pos)
      // ground illuminance from the flash: ~4 lux at 5 km (cloud-to-ground);
      // flashes inside the cloud are dimmer and more diffuse
      const k = (s.ground ? 1 : 0.5) * env
      lux += k * 4 * Math.min(25, (5000 / Math.max(d, 800)) ** 2)
      const skyK = k * Math.min(20, (5000 / Math.max(d, 800)) ** 2)
      // cloud base lit from inside: tens of cd/m² at 5 km (a night sky is ~0.001–1)
      if (skyK * 60 > sky) {
        sky = skyK * 60
        best = s.id
        // glow centred on the cloud base above the strike
        const c = this._w.copy(s.pos).addScaledVector(up, 1400).sub(camPos).normalize().transformDirection(view)
        ;(cu.strikeView.value as Vector3).copy(c)
      }
      fill += skyK * 3
      // channel geometry, view space
      if (s.ground) {
        const sg = s.segs
        const bright = env * 4e5 // cd/m² of the channel glow region (clips, blooms)
        // its reflection: the channel mirrored about the ground plane at the
        // strike (where water is, that is the water level). Water reflects
        // little looking down and most at grazing angles (Fresnel), and waves
        // scatter part of it away.
        const cosI = Math.max(0.0, p.agl) / Math.hypot(Math.max(0.0, p.agl), d)
        const fres = (0.02 + 0.98 * Math.pow(1 - cosI, 5)) * 0.45
        for (const m of [0, 1]) {
          const zs = m === 1 ? -1 : 1
          for (let i = 0; i < sg.length; i += 8) {
            const a = this._w.set(sg[i], sg[i + 1], sg[i + 2] * zs).applyMatrix3(s.basis).add(s.pos).applyMatrix4(view)
            const ax = a.x, ay = a.y, az = a.z
            const ra = this._w.set(sg[i], sg[i + 1], sg[i + 2]).applyMatrix3(s.basis).add(s.pos).applyMatrix4(view).toArray()
            const rb = this._w.set(sg[i + 3], sg[i + 4], sg[i + 5]).applyMatrix3(s.basis).add(s.pos).applyMatrix4(view).toArray()
            const b = this._w.set(sg[i + 3], sg[i + 4], sg[i + 5] * zs).applyMatrix3(s.basis).add(s.pos).applyMatrix4(view)
            const w = sg[i + 6] * (m === 1 ? 5 : 1)
            const br = sg[i + 7] * bright * (m === 1 ? fres : 1)
            for (const [cx, cy] of [[0, -1], [0, 1], [1, 1], [0, -1], [1, 1], [1, -1]]) {
              segA.push(ax, ay, az); segB.push(b.x, b.y, b.z); corner.push(cx, cy); wid.push(w); bri.push(br); mir.push(m)
              const r = cx === 0 ? ra : rb
              real.push(r[0], r[1], r[2])
            }
          }
        }
      }
    }
    void best
    cu.flashLux.value = lux
    cu.skyCd.value = sky
    cu.skyFill.value = fill

    // bolts
    renderer.setRenderTarget(this.boltTarget)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    if (segA.length > 0) {
      const g = this.boltGeo
      g.setAttribute('pa', new Float32BufferAttribute(segA, 3))
      g.setAttribute('pb', new Float32BufferAttribute(segB, 3))
      g.setAttribute('corner', new Float32BufferAttribute(corner, 2))
      g.setAttribute('widthM', new Float32BufferAttribute(wid, 1))
      g.setAttribute('bright', new Float32BufferAttribute(bri, 1))
      g.setAttribute('mirror', new Float32BufferAttribute(mir, 1))
      g.setAttribute('preal', new Float32BufferAttribute(real, 3))
      // three needs a position attribute for the draw count
      g.setAttribute('position', new Float32BufferAttribute(new Float32Array(segA.length), 3))
      const bu = this.boltMat.uniforms
      ;(bu.projMat.value as Matrix4).copy(cam.projectionMatrix)
      bu.cameraNear.value = cam.near
      bu.cameraFar.value = cam.far
      renderer.render(this.boltScene, this.boltCam)
    }
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer)
    renderer.render(this.scene, this.camera)
  }

  override dispose(): void {
    super.dispose()
    this.boltTarget.dispose()
    this.boltMat.dispose()
    this.comp.dispose()
    this.boltGeo.dispose()
    this.boltsPass.dispose()
  }
}
