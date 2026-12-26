// Finds the glass on the buildings in view with the small window model and hands
// the building reflections (WaterEffect, GLASS_MAP) a screen-size map of it.
//
//  1. plan   a tiny copy of the frame says which walls are in view; they are split into cells of 50 x 35 m,
//            in 8 directions that follow the street grid
//  2. look   the tiles are drawn squarely at one cell at a time (60 x 45 m, 12 degrees down: the way the model
//            learned to see walls), read back, the model marks the glass, and glassRects.ts squares it up. A wall
//            waits until its tiles are as sharp as this view gets them (blurry ones gave blobs); it is looked at
//            again when they get finer, or when parts of it had been off screen
//  3. draw   every frame, the looks are laid back over what the camera sees
//
// Exports first step through the shot small (record/keep, driven by exporter.ts), keep every look and each
// frame's mirrored surroundings, and then draw from that record, so nothing loads or changes during the render.
//
// Everything stays in memory and is gone when the page closes. Nothing is written down or learned from.

import {
  AddEquation, BackSide, BoxGeometry, BufferGeometry, Color, CustomBlending, DataArrayTexture, DataTexture, DataUtils, DepthTexture, Float32BufferAttribute, FloatType, HalfFloatType,
  InstancedBufferAttribute, InstancedMesh, LinearFilter, Matrix3, Matrix4, Mesh, NearestFilter, NoBlending, OneFactor, OrthographicCamera, RedFormat, RGBAFormat, RGFormat, Scene, ShaderMaterial,
  Sphere, Uniform, UnsignedByteType, Vector2, Vector3, WebGLRenderTarget, type Camera, type Object3D, type PerspectiveCamera, type Texture, type WebGLRenderer,
} from 'three'
import { Pass } from 'postprocessing'
import { enu } from '../lib/geo'
import { runtime } from '../state/runtime'
import { loadGlassNet, NH, NW, type GlassNet } from './glassNet'
import { GH, GW, QH, QW, REACH } from './glassRects'
import { GlassSky, type SkySource } from './glassSky'
import { GlassCity } from './glassCity'
import { GlassTiles, type TileTree } from './glassTiles'

const PXM = 8, WM = NW / PXM, HM = NH / PXM // metres a look covers
const CW = 50, CH = 35, CD = 30 // the cell it is for
const FRONT = 12, BACK = 45, DEEP = FRONT + BACK
export const FAR = 650 // walls further away are too small to find windows on: they get an even sheen
const MAX = 512 // looks kept
const MAX_FAR = 2048 // more for an export's further walls, at half size, in each of up to three sets (glass.rs TIERS)
const TILT = 12 * Math.PI / 180
const PW = 192, PH = 108 // the plan's copy of the frame

interface Look { key: string; at: Vector3; f: Vector3; r: Vector3; u: Vector3; slot: number; seen: number; tris: number; checked: number; born: number; n: number; blind: number; geo: Uint8Array | null }
interface Want { news: boolean; key: string; k: number; c: [number, number, number]; n: number; miss: number; first: number; score: number }
interface Squared { glass: Uint8Array; geo: Uint8Array; panes: Uint8Array }
/** a look kept for an export (map frame) */
export interface KeptLook { key: string; at: Vector3; f: Vector3; glass: Uint8Array; geo: Uint8Array; panes: Uint8Array }
/** what the panes mirror in one frame: a WebP of the panorama, value = sqrt(radiance / scale) */
export interface KeptMirror { image: Blob; scale: number }
const AT_ONCE = 3 // looks under way together: each spends most of its time waiting for the graphics card
const AT_ONCE_EXPORT = 8 // (an export needn't stay smooth meanwhile)
/** an export's further walls, half size */
interface FarSet { maps: DataArrayTexture[]; boxes: InstancedMesh; slots: Map<string, number>; free: number[] }
interface Tile { at: Vector3; r: number; fine: number; soft: boolean }

const full = new BufferGeometry()
full.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
const VERT = 'varying vec2 vUv; void main() { vUv = position.xy * .5 + .5; gl_Position = vec4(position.xy, 0., 1.); }'

const VIEW = /* glsl */ `
#include <packing>
uniform sampler2D depthBuffer; uniform sampler2D normalBuffer; uniform float near; uniform float far;
uniform mat4 projInv; uniform mat3 toLocal; uniform vec3 camLocal;
// where the surface at a pixel is, in the local frame (metres east, north, up)
bool surface(vec2 uv, out vec3 p, out vec3 n) {
  float d = texture(depthBuffer, uv).r; vec3 nr = texture(normalBuffer, uv).xyz;
  if (d >= 0.9999999 || nr == vec3(0.)) return false;
  float vz = perspectiveDepthToViewZ(d, near, far); vec4 q = projInv * vec4(uv * 2. - 1., 1., 1.); vec3 dir = q.xyz / q.w; vec3 v = dir * (vz / dir.z);
  p = camLocal + toLocal * v; n = toLocal * normalize(nr * 2. - 1.); return true;
}`

export class GlassMarksPass extends Pass {
  /** r: glass (weighted), g: the weight, 0 where no look covers it yet; ba: which way the pane faces (east, north), weighted */
  readonly target = new WebGLRenderTarget(1, 1, { count: 2, type: HalfFloatType, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter })
  /** which window it is, for the lights: rg how far along the wall (seen from outside, to the right) and up its middle is (m), ba whether it has one; all weighted */
  get panes(): Texture { return this.target.textures[1] }
  readonly stats = { state: 'loading', looks: 0, waiting: 0, fresh: 0, soft: 0, made: 0, redone: 0, planMs: 0, lookMs: 0 }
  /** view-space normals of the frame (set every frame) */
  normals: Texture | null = null
  on = false
  /** the atmosphere, for what the panes mirror (set every frame) */
  sky: SkySource | null = null
  readonly mirror = new GlassSky()
  readonly city = new GlassCity()
  readonly mirrored = new GlassTiles()
  /** clouds (0-1) and direct sunlight, as the frame has them */
  weather = { cloud: 0, sun: new Vector3(), sunDir: new Vector3(0, 0, 1) }
  mirrorReady = false
  /** the reflections need the mirrored city; the lights alone don't */
  mirrors = true
  /** the map's frame (metres east, north, up) -> view space */
  readonly toView = new Matrix3()

  private net: GlassNet | null = null
  private looks = new Map<string, Look>()
  private queue: Want[] = []
  private since = new Map<string, number>()
  private readonly worker = new Worker(new URL('./glassRects.worker.ts', import.meta.url), { type: 'module' })
  private free: number[] = Array.from({ length: MAX }, (_, i) => MAX - 1 - i)
  private origin: Vector3 | null = null
  private rot = new Matrix3() // world -> local
  private inv = new Matrix3()
  private grid: number | null = null
  private era = 0
  private planning = false
  private looking = 0
  private lookingNew = 0
  private readonly keptFine = new Map<string, number>() // how fine the tiles were for each saved look
  private known = new WeakMap<Object3D, { origin: Vector3 | null; at: Vector3; r: number; fine: number }>()
  private netTurn: Promise<unknown> = Promise.resolve()
  private squares = new Map<number, (o: Squared) => void>()
  private job = 0
  private tick = 0
  private plans = 0
  private kept: Map<string, KeptLook> | null = null
  private mirrorsKept: (KeptMirror | null)[] = []
  private playing = false
  private far: FarSet[] = []
  /** walls further away than this keep the drawn lights and the even sheen: how far looks are made, or all of an export's (0: no limit) */
  reach = FAR
  private pano: DataTexture | null = null
  private readonly panoQuad = this.quad(new ShaderMaterial({
    vertexShader: VERT, uniforms: { map: new Uniform<Texture | null>(null), scale: new Uniform(1) }, depthTest: false, depthWrite: false, blending: NoBlending,
    fragmentShader: 'uniform sampler2D map; uniform float scale; varying vec2 vUv; void main() { vec3 c = texture(map, vUv).rgb; gl_FragColor = vec4(c * c * scale, 1.); }',
  }))
  private readonly cam: PerspectiveCamera

  private readonly view = {
    depthBuffer: new Uniform<Texture | null>(null), normalBuffer: new Uniform<Texture | null>(null), near: new Uniform(1), far: new Uniform(1e7),
    projInv: new Uniform(new Matrix4()), toLocal: new Uniform(new Matrix3()), camLocal: new Uniform(new Vector3()),
  }
  private readonly planTarget = new WebGLRenderTarget(PW, PH, { type: FloatType, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter })
  private readonly planQuad = this.quad(new ShaderMaterial({
    vertexShader: VERT, uniforms: this.view, depthTest: false, depthWrite: false, blending: NoBlending,
    fragmentShader: `${VIEW}
      varying vec2 vUv; void main() { vec3 p, n; gl_FragColor = surface(vUv, p, n) && abs(n.z) < .6 ? vec4(p, atan(-n.y, -n.x)) : vec4(0., 0., 0., -99.); }`,
  }))

  // the look: the tiles' photos at 16 px/m, then half of it, as the model wants it
  private readonly photo = new WebGLRenderTarget(NW * 2, NH * 2, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthTexture: new DepthTexture(NW * 2, NH * 2, FloatType) })
  private readonly benches = Array.from({ length: AT_ONCE_EXPORT }, () => ({ small: new WebGLRenderTarget(NW, NH, { type: UnsignedByteType, depthBuffer: false }), bytes: new Uint8Array(NW * NH * 4), used: false }))
  private readonly wallCam = new OrthographicCamera(-WM / 2, WM / 2, HM / 2, -HM / 2, 0, DEEP)
  private readonly smallQuad = this.quad(new ShaderMaterial({
    vertexShader: VERT, uniforms: { photo: new Uniform(this.photo.texture), dep: new Uniform(this.photo.depthTexture) }, depthTest: false, depthWrite: false, blending: NoBlending,
    // top row first; alpha: distance into the look, 0 where there is nothing
    fragmentShader: `uniform sampler2D photo; uniform sampler2D dep; varying vec2 vUv; void main() { vec2 q = vec2(vUv.x, 1. - vUv.y);
      vec3 c = max(texture(photo, q).rgb, 0.); c = mix(c * 12.92, 1.055 * pow(c, vec3(1. / 2.4)) - .055, step(.0031308, c)); float d = texelFetch(dep, ivec2(q * vec2(textureSize(dep, 0))), 0).r;
      gl_FragColor = d >= .99999 ? vec4(0.) : vec4(c, (1. + 254. * d) / 255.); }`,
  }))

  // glass, and the geometry a quarter of its size (r distance, g facing, a: there is a wall); one layer a look
  private readonly atlas: DataArrayTexture
  private readonly shape: DataArrayTexture
  private readonly panesOf: DataArrayTexture
  private readonly boxes: InstancedMesh
  private readonly boxScene = new Scene()

  constructor(camera: PerspectiveCamera) {
    super('GlassMarksPass')
    this.cam = camera
    this.needsSwap = false
    this.needsDepthTexture = true
    this.atlas = new DataArrayTexture(new Uint8Array(NW * NH * MAX), NW, NH, MAX)
    this.atlas.format = RedFormat
    this.atlas.minFilter = this.atlas.magFilter = LinearFilter
    this.atlas.unpackAlignment = 1
    this.atlas.needsUpdate = true
    this.shape = new DataArrayTexture(new Uint8Array(GW * GH * 4 * MAX), GW, GH, MAX)
    this.shape.format = RGBAFormat
    this.shape.needsUpdate = true
    this.panesOf = new DataArrayTexture(new Uint8Array(QW * QH * 2 * MAX), QW, QH, MAX)
    this.panesOf.format = RGFormat
    this.panesOf.unpackAlignment = 1
    this.panesOf.needsUpdate = true
    this.boxes = this.boxesFor(this.atlas, this.shape, this.panesOf, MAX)
    this.boxScene.add(this.boxes)
    this.wallCam.matrixAutoUpdate = false
    this.worker.onmessage = (e: MessageEvent<Squared & { id: number }>) => { this.squares.get(e.data.id)?.(e.data); this.squares.delete(e.data.id) }
    this.worker.onerror = e => { this.net = null; this.stats.state = `stopped: ${e.message}`; console.warn('glass model', this.stats.state) }
    loadGlassNet(why => { this.net = null; this.stats.state = `stopped: ${why}` })
      .then(n => { this.net = n; this.stats.state = 'ready' })
      .catch((e: unknown) => { this.stats.state = `off: ${e instanceof Error ? e.message : String(e)}`; console.warn('glass model', this.stats.state) })
  }

  private boxesFor(atlas: DataArrayTexture, shape: DataArrayTexture, panes: DataArrayTexture, max: number): InstancedMesh {
    const g = new BoxGeometry(1, 1, 1)
    for (const [k, n] of [['iAt', 3], ['iF', 3], ['iLayer', 2]] as const) g.setAttribute(k, new InstancedBufferAttribute(new Float32Array(max * n), n))
    const m = new InstancedMesh(g, new ShaderMaterial({
      uniforms: { ...this.view, atlas: new Uniform(atlas), shape: new Uniform(shape), panes: new Uniform(panes), toView: new Uniform(new Matrix3()), proj: new Uniform(new Matrix4()), size: new Uniform(new Vector2(1, 1)), pixel: new Uniform(.001) },
      side: BackSide, depthTest: false, depthWrite: false, transparent: true, blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor,
      vertexShader: `attribute vec3 iAt; attribute vec3 iF; attribute vec2 iLayer; uniform mat3 toView; uniform mat4 proj; uniform vec3 camLocal;
        flat varying vec3 vAt; flat varying vec3 vF; flat varying vec3 vR; flat varying vec3 vU; flat varying vec2 vL;
        void main() { vAt = iAt; vF = iF; vR = normalize(vec3(iF.y, -iF.x, 0.)); vU = cross(vR, vF); vL = iLayer;
          vec3 p = iAt + vR * position.x * ${WM.toFixed(1)} + vU * position.y * ${HM.toFixed(1)} + vF * (${((BACK - FRONT) / 2).toFixed(1)} - position.z * ${DEEP.toFixed(1)});
          gl_Position = proj * vec4(toView * (p - camLocal), 1.); }`,
      fragmentShader: `precision highp sampler2DArray; ${VIEW}
        layout(location = 1) out highp vec4 pane; uniform sampler2DArray atlas; uniform sampler2DArray shape; uniform sampler2DArray panes; uniform vec2 size; uniform float pixel; flat varying vec3 vAt; flat varying vec3 vF; flat varying vec3 vR; flat varying vec3 vU; flat varying vec2 vL;
        void main() { vec3 p, n; if (!surface(gl_FragCoord.xy / size, p, n)) discard;
          float face = -dot(normalize(vec2(n.xy)), normalize(vF.xy)); if (abs(n.z) > .7 || face < .4) discard;
          vec3 d = p - vAt; vec2 q = vec2(dot(d, vR) / ${WM.toFixed(1)}, -dot(d, vU) / ${HM.toFixed(1)}); vec2 e = .5 - abs(q); if (min(e.x, e.y) <= 0.) discard; q += .5;
          float z = dot(d, vF) + ${FRONT.toFixed(1)}; if (z < 0. || z > ${DEEP.toFixed(1)}) discard;
          // the nearest of the four cells around whose wall is this wall
          vec4 g = vec4(0.); float off = 99.; ivec2 gs = textureSize(shape, 0).xy, b = ivec2(floor(q * vec2(gs) - .5));
          for (int i = 0; i < 4; i++) { vec4 c = texelFetch(shape, ivec3(clamp(b + ivec2(i & 1, i >> 1), ivec2(0), gs - 1), int(vL.x)), 0); float o = abs(c.r * ${DEEP.toFixed(1)} - z); if (c.a > .5 && o < off) { off = o; g = c; } }
          float w = 1. - smoothstep(2., 3.5, off); if (w <= 0.) discard;
          w *= pow(face, 4.) * smoothstep(0., .1, min(e.x, e.y)) * vL.y;
          float a = (g.g * 255. - 128.) / 127. * ${(Math.PI / 3).toFixed(6)}; vec2 f = sin(a) * vR.xy - cos(a) * normalize(vF.xy);
          // the share of this pixel that is glass, not just its middle: pane edges stay still as the camera moves
          float px = length(p - camLocal) * pixel; vec2 s = vec2(px / max(face, .25) / ${WM.toFixed(1)}, px / ${HM.toFixed(1)}); float c = 0.;
          for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) c += texture(atlas, vec3(q + (vec2(float(x), float(y)) - 1.5) / 3. * s, vL.x)).r;
          gl_FragColor = vec4(c / 16. * w, w, f * w);
          vec2 ps = vec2(textureSize(panes, 0).xy); vec2 m = texelFetch(panes, ivec3(clamp(ivec2(q * ps), ivec2(0), ivec2(ps) - 1), int(vL.x)), 0).rg * 255., has = step(.5, m); float bare = step(254.5, min(m.x, m.y)); has *= 1. - bare;
          // (measured from the middle of the map's cell: add the way there)
          vec2 cell = ((floor(q * ps) + .5) / ps - q) * vec2(${WM.toFixed(1)}, ${(-HM / Math.cos(TILT)).toFixed(4)});
          pane = vec4(((m - 128.) / 127. * ${REACH.toFixed(1)} + cell) * has, has - bare) * w; }`,
    }), max)
    m.frustumCulled = false
    m.count = 0
    return m
  }

  /** the model runs and its map can be used */
  get ready(): boolean { return this.on && this.net != null }
  /** it runs, or will in a moment: what the shaders are built for, so that they aren't built a second time then */
  get coming(): boolean { return this.on && (this.net != null || this.stats.state === 'loading') }

  private quad(m: ShaderMaterial): Scene { const s = new Scene(), q = new Mesh(full, m); q.frustumCulled = false; s.add(q); return s }

  override setDepthTexture(t: Texture): void { this.view.depthBuffer.value = t }

  private restart(pos: Vector3): void {
    const { east: e, north: n, up: u } = enu(pos)
    this.origin = pos.clone()
    this.rot.set(e.x, e.y, e.z, n.x, n.y, n.z, u.x, u.y, u.z)
    this.inv.copy(this.rot).transpose()
    this.era++
    this.looks.clear()
    this.queue = []
    this.grid = null
    this.since.clear()
    this.free = Array.from({ length: MAX }, (_, i) => MAX - 1 - i)
  }

  override render(gl: WebGLRenderer): void {
    if (!this.ready || this.normals == null) return
    const cam = this.cam, pos = new Vector3().setFromMatrixPosition(cam.matrixWorld)
    // (an export keeps one frame for the whole shot)
    if (this.origin == null || (this.origin.distanceTo(pos) > 2000 && this.kept == null)) this.restart(pos)
    const v = this.view, cr = new Matrix3().setFromMatrix4(cam.matrixWorld)
    v.normalBuffer.value = this.normals
    v.near.value = cam.near; v.far.value = cam.far
    v.projInv.value.copy(cam.projectionMatrixInverse)
    v.toLocal.value.copy(this.rot).multiply(cr)
    v.camLocal.value.copy(pos).sub(this.origin!).applyMatrix3(this.rot)
    const target = gl.getRenderTarget(), auto = gl.autoClear, clear = gl.getClearColor(new Color()), alpha = gl.getClearAlpha()
    gl.autoClear = true
    gl.setClearColor(0, 0)
    this.tick++
    if (!this.playing) {
      if (!this.planning && (this.tick % 10 === 1 || this.kept != null)) this.plan(gl)
      if (this.looking < (this.kept != null ? AT_ONCE_EXPORT : AT_ONCE)) this.next(gl)
    }
    // lay the looks over the frame
    const g = this.boxes.geometry, at = g.getAttribute('iAt'), f = g.getAttribute('iF'), layer = g.getAttribute('iLayer')
    let n = 0
    const now = performance.now()
    for (const l of this.looks.values()) {
      if (l.geo == null) continue
      at.setXYZ(n, l.at.x, l.at.y, l.at.z); f.setXYZ(n, l.f.x, l.f.y, l.f.z); layer.setXY(n, l.slot, this.kept != null ? 1 : Math.min(1, (now - l.born) / 500) ** 2 + 1e-4); n++
    }
    at.needsUpdate = f.needsUpdate = layer.needsUpdate = true
    this.boxes.count = n
    for (const x of [this.boxes, ...this.far.map(o => o.boxes)]) {
      const m = x.material as ShaderMaterial
      m.uniforms.toView.value.copy(v.toLocal.value).transpose()
      m.uniforms.proj.value.copy(cam.projectionMatrix)
      m.uniforms.size.value.set(this.target.width, this.target.height)
      m.uniforms.pixel.value = 2 * Math.tan(cam.getEffectiveFOV() * Math.PI / 360) / this.target.height
    }
    gl.setRenderTarget(this.target)
    gl.clear(true, false, false)
    if (n > 0 || this.far.length > 0) gl.render(this.boxScene, cam)
    gl.setRenderTarget(target); gl.autoClear = auto; gl.setClearColor(clear, alpha)
    this.stats.looks = n
    // local frame -> view, for the panes' facing
    this.toView.copy(v.toLocal.value).transpose()
    if (this.playing) { this.mirrorReady = true; return }
    this.mirrorReady = this.mirrors && this.sky != null && this.mirror.render(gl, cam, this.sky, this.inv)
    if (this.mirrorReady && runtime.tiles != null) {
      this.mirrored.update(gl, runtime.tiles as unknown as TileTree, pos)
      this.city.render(gl, pos, this.rot, this.inv, this.mirror.target.texture, this.weather, (c, t) => { this.mirrored.draw(gl, c, t) })
    }
  }

  /** which walls are in view, and which of them still need a look */
  private plan(gl: WebGLRenderer): void {
    this.planning = true
    const era = this.era, eye = this.view.camLocal.value.clone(), t0 = performance.now(), out = new Float32Array(PW * PH * 4)
    gl.setRenderTarget(this.planTarget)
    gl.render(this.planQuad, this.cam)
    gl.readRenderTargetPixelsAsync(this.planTarget, 0, 0, PW, PH, out).then(() => {
      if (era !== this.era) return
      const P = new Vector3(), walls: number[] = []
      for (let i = 0; i < out.length; i += 4) if (out[i + 3] > -9 && P.set(out[i], out[i + 1], out[i + 2]).distanceTo(eye) < FAR) walls.push(i)
      if (this.grid == null) {
        if (walls.length < 150) {
          // no buildings near: nothing to look for (an export waits for this answer)
          this.queue = []
          Object.assign(this.stats, { waiting: 0, fresh: 0, soft: 0 })
          this.plans++
          return
        }
        let s = 0, c = 0 // the main street direction, a quarter turn being the same
        for (const i of walls) { s += Math.sin(4 * out[i + 3]); c += Math.cos(4 * out[i + 3]) }
        this.grid = Math.atan2(s, c) / 4
      }
      const now = performance.now(), want = new Map<string, Want>(), D = new Vector3()
      for (const i of walls) {
        const k = ((Math.round((out[i + 3] - this.grid) / (Math.PI / 4)) % 8) + 8) % 8, { f, r, u } = this.axes(k)
        P.set(out[i], out[i + 1], out[i + 2])
        const c: [number, number, number] = [Math.floor(P.dot(r) / CW), Math.floor(P.dot(u) / CH), Math.floor(P.dot(f) / CD)], key = [k, ...c].join()
        let w = want.get(key)
        if (w == null) want.set(key, w = { news: true, key, k, c, n: 0, miss: 0, first: now, score: 0 })
        w.n++
        // does the look it has show this very wall?
        const l = this.looks.get(key)
        if (l?.geo != null) {
          D.copy(P).sub(l.at)
          const x = Math.floor((D.dot(r) / WM + .5) * GW), y = Math.floor((.5 - D.dot(u) / HM) * GH), z = D.dot(f) + FRONT
          let ok = x < 0 || y < 0 || x >= GW || y >= GH
          for (let dy = -1; dy <= 1 && !ok; dy++) for (let dx = -1; dx <= 1 && !ok; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < GW && Y < GH) { const o = (Y * GW + X) * 4; ok = l.geo[o + 3] > 0 && Math.abs(l.geo[o] / 255 * DEEP - z) < 3 } }
          if (!ok) w.miss++
        }
      }
      const tiles = this.tiles(), busy = runtime.tilesBusy(), keep = new Map<string, number>(), queue: Want[] = []
      let soft = 0, fresh = 0
      for (const w of want.values()) {
        const l = this.looks.get(w.key)
        if (l != null) { l.seen = now; l.n = w.n }
        // (one still being worked out is not wanted again: every wall was looked at twice)
        if (w.n < 2 || (l != null && l.geo == null)) continue
        const [fine, blurry] = this.detail(tiles, w), saved = l == null ? this.keptFine.get(w.key) : undefined, news = l?.geo == null && saved == null, part = w.miss / w.n
        w.news = news
        // an export already has this wall, though its place here went to another: only a clearly finer look is worth it
        if (saved != null && fine <= saved * 1.25) continue
        // what a fresh look can't see (something stands in front of the wall) stays unseen: only more than that counts
        if (l?.geo != null && l.blind < 0) l.blind = part
        const lost = l?.geo != null && w.miss > 2 && part > l.blind + .15 && now - l.checked > 1500
        const finer = saved != null || (l?.geo != null && fine > l.tris * 1.25 && now - l.checked > 1000)
        if (!news && !lost && !finer) continue
        w.first = this.since.get(w.key) ?? now; keep.set(w.key, w.first)
        // tiles here are still on their way: wait for them (but not for ever)
        if (blurry && busy && now - w.first < 45000) { if (news) soft++; continue }
        w.score = news ? w.n * 4 : lost ? w.miss * 3 : .5 * w.n * Math.min(2, fine / Math.max(1e-6, l?.tris ?? saved!) - 1)
        if (news) fresh++
        queue.push(w)
      }
      this.since = keep
      this.queue = queue.sort((a, b) => b.score - a.score)
      this.stats.waiting = queue.length + soft
      this.stats.fresh = fresh
      this.stats.soft = soft
      this.stats.planMs = now - t0
      this.plans++
    }).catch((e: unknown) => { console.warn('glass model: plan failed', e); this.plans++ }).finally(() => { this.planning = false })
  }

  private axes(k: number): { f: Vector3; r: Vector3; u: Vector3 } {
    const a = k * Math.PI / 4 + (this.grid ?? 0), f = new Vector3(Math.cos(a) * Math.cos(TILT), Math.sin(a) * Math.cos(TILT), -Math.sin(TILT)), r = new Vector3(f.y, -f.x, 0).normalize()
    return { f, r, u: new Vector3().crossVectors(r, f) }
  }

  /** the tiles on screen: where, how fine, and whether finer ones are still to come for this view */
  private tiles(): Tile[] {
    const t = runtime.tiles as unknown as { errorTarget: number; visibleTiles: Set<{ children: unknown[]; traversal: { error: number }; engineData?: { scene?: Object3D | null } }> } | null, out: Tile[] = [], s = new Sphere()
    if (t == null) return out
    // (only the ones on show, and where each is only once: this runs while flying, and going through every loaded tile took 12 ms)
    for (const tile of t.visibleTiles) {
      const soft = tile.traversal.error > t.errorTarget * 1.05 && tile.children.length > 0
      tile.engineData?.scene?.traverse(x => {
        const g = (x as Mesh).isMesh ? (x as Mesh).geometry : null
        if (g == null) return
        let k = this.known.get(x)
        if (k == null || k.origin !== this.origin) {
          if (g.boundingSphere == null) g.computeBoundingSphere()
          s.copy(g.boundingSphere!).applyMatrix4(x.matrixWorld)
          k = { origin: this.origin, at: s.center.clone().sub(this.origin!).applyMatrix3(this.rot), r: s.radius, fine: (g.index?.count ?? g.getAttribute('position').count) / 3 / Math.max(1, s.radius * s.radius) }
          this.known.set(x, k)
        }
        out.push({ at: k.at, r: k.r, fine: k.fine, soft })
      })
    }
    return out
  }

  private centre(w: { k: number; c: [number, number, number] }): Vector3 {
    const { f, r, u } = this.axes(w.k)
    return r.clone().multiplyScalar((w.c[0] + .5) * CW).addScaledVector(u, (w.c[1] + .5) * CH).addScaledVector(f, (w.c[2] + .5) * CD)
  }

  private detail(tiles: Tile[], w: Want): [number, boolean] {
    const c = this.centre(w)
    let fine = 0, soft = false
    for (const t of tiles) { const d = t.at.distanceTo(c); if (d < t.r + 12) { fine += t.fine; if (t.soft) soft = true } }
    return [fine, soft]
  }

  /** the next look: the wall that gains most */
  private next(gl: WebGLRenderer): void {
    if (runtime.tiles == null) return
    const now = performance.now(), q = this.queue.shift()
    if (q == null) return
    let l = this.looks.get(q.key) ?? null
    if (l == null) {
      let slot = this.free.pop()
      if (slot == null) { // full: the wall longest out of view goes, else the smallest one in view
        const old = [...this.looks.values()].filter(x => x.geo != null).reduce((a, b) => (now - a.seen > 1500 || now - b.seen > 1500 ? a.seen < b.seen : a.n < b.n) ? a : b)
        if (this.kept == null && now - old.seen < 1500 && old.n >= q.n) return // (an export has them all saved)
        this.looks.delete(old.key); slot = old.slot
      }
      const { f, r, u } = this.axes(q.k)
      l = { key: q.key, f, r, u, slot, seen: now, tris: -1, checked: now, born: 0, n: q.n, blind: -1, geo: null, at: r.clone().multiplyScalar((q.c[0] + .5) * CW).addScaledVector(u, (q.c[1] + .5) * CH).addScaledVector(f, q.c[2] * CD + FRONT) }
      this.looks.set(l.key, l)
    } else this.stats.redone++
    l.checked = now
    this.stats.waiting = Math.max(0, this.stats.waiting - 1)
    if (q.news) { this.stats.fresh = Math.max(0, this.stats.fresh - 1); this.lookingNew++ }
    const look = l, era = this.era, [fine] = this.detail(this.tiles(), q)
    const bench = this.benches.find(b => !b.used)!, bytes = bench.bytes
    bench.used = true
    this.looking++
    this.shoot(gl, l, bench.small)
    gl.readRenderTargetPixelsAsync(bench.small, 0, 0, NW, NH, bytes)
      .then(() => { const turn = this.netTurn.then(() => this.net?.(bytes)); this.netTurn = turn.catch(() => null); return turn })
      .then(p => p == null ? null : new Promise<Squared>(ok => { const id = ++this.job; this.squares.set(id, ok); this.worker.postMessage({ id, p, a: bytes }) }))
      .then(o => {
        if (o == null || era !== this.era || this.looks.get(look.key) !== look) return
        this.put(look.slot, o)
        if (look.geo == null) look.born = performance.now()
        look.geo = o.geo
        if (this.kept != null) { this.kept.set(look.key, { key: look.key, at: look.at, f: look.f, ...o }); this.keptFine.set(look.key, fine) }
        look.tris = fine
        look.blind = -1
        this.stats.made++
        this.stats.lookMs = performance.now() - now
      })
      .catch((e: unknown) => { console.warn('glass model: a look failed', e) })
      .finally(() => { if (look.geo == null && this.looks.get(look.key) === look) { this.looks.delete(look.key); this.free.push(look.slot) } bench.used = false; this.looking--; if (q.news) this.lookingNew-- })
  }

  /** draws only the map tiles, from straight in front of the wall */
  private shoot(gl: WebGLRenderer, l: Look, small: WebGLRenderTarget): void {
    const w = (v: Vector3): Vector3 => v.clone().applyMatrix3(this.inv)
    this.wallCam.matrix.makeBasis(w(l.r), w(l.u), w(l.f).negate()).setPosition(w(l.at.clone().addScaledVector(l.f, -FRONT)).add(this.origin!))
    this.wallCam.updateMatrixWorld(true)
    this.tilesOnly(gl, this.wallCam, this.photo)
    gl.setRenderTarget(small)
    gl.render(this.smallQuad, this.cam)
  }

  private tilesOnly(gl: WebGLRenderer, cam: Camera, target: WebGLRenderTarget): void {
    if (runtime.tiles == null) return
    const group: Object3D = runtime.tiles.group, keep = new Set<Object3D>(), hidden: Object3D[] = []
    let scene = group
    for (let x: Object3D | null = group; x != null; x = x.parent) { keep.add(x); scene = x }
    const hide = (o: Object3D): void => { for (const x of o.children) if (!keep.has(x)) { if (x.visible) { x.visible = false; hidden.push(x) } } else if (x !== group) hide(x) }
    hide(scene)
    const sc = scene as Scene, bg = sc.background, over = sc.overrideMaterial, fog = sc.fog
    sc.background = null; sc.overrideMaterial = null; sc.fog = null
    // the tiles skip three's own check for what is in view (they do that for the main camera); a wall photo needs it
    const loose: Mesh[] = []
    group.traverseVisible(x => { const m = x as Mesh; if (m.isMesh && !m.frustumCulled) { m.frustumCulled = true; loose.push(m) } })
    gl.setRenderTarget(target)
    try { gl.render(scene, cam) } finally { for (const m of loose) m.frustumCulled = false; sc.background = bg; sc.overrideMaterial = over; sc.fog = fog; for (const x of hidden) x.visible = true }
  }

  // --- exports ---------------------------------------------------------------------

  /** start keeping looks (the ones already made count) */
  record(): void {
    this.playing = false
    this.kept = new Map()
    this.keptFine.clear()
    this.mirrorsKept = []
    if (this.origin != null && this.origin.distanceTo(new Vector3().setFromMatrixPosition(this.cam.matrixWorld)) > 2000) { this.origin = null; return }
    const cut = (t: DataArrayTexture, n: number, slot: number): Uint8Array => (t.image.data as Uint8Array).slice(slot * n, (slot + 1) * n)
    for (const l of this.looks.values()) if (l.geo != null) { this.keptFine.set(l.key, l.tris); this.kept.set(l.key, { key: l.key, at: l.at, f: l.f, glass: cut(this.atlas, NW * NH, l.slot), geo: l.geo, panes: cut(this.panesOf, QW * QH * 2, l.slot) }) }
  }

  /**
   * draw frames until every wall new in this view has its look (or `ms` have gone by), then keep what the panes mirror.
   * A look found in any frame counts for the whole shot, so walls whose tiles are still on their way, and second looks,
   * are only waited for when `all` is set (the first and last frame), and nothing is waited for that makes no headway.
   * Without `walls` only the mirrored surroundings are waited for: the walls go on being looked at meanwhile, and a
   * frame a moment later waits for them.
   */
  async keep(step: () => void, ms: number, stop: () => void, all = true, walls = true): Promise<void> {
    if (this.kept == null) return
    const t0 = performance.now()
    let from = -1, least = Infinity, at = t0
    while (this.ready && performance.now() - t0 < ms) {
      stop()
      step()
      await new Promise(r => setTimeout(r, 12))
      if (from < 0) from = this.plans
      if (walls && this.plans < from + 2) continue
      const s = this.stats, open = (all ? s.waiting + this.looking : walls ? s.fresh + this.lookingNew : 0) + this.mirrored.stats.waiting
      if (open === 0) break
      if (open < least) { least = open; at = performance.now() } else if (!all && performance.now() - at > 1000) break
    }
    this.mirrorsKept.push(this.mirrorReady ? await this.panorama() : null)
  }

  private async panorama(): Promise<KeptMirror> {
    const t = this.city.target, w = t.width, h = t.height, half = new Uint16Array(w * h * 4), px = new Uint8ClampedArray(w * h * 4)
    await runtime.gl!.readRenderTargetPixelsAsync(t, 0, 0, w, h, half)
    const table = this.halves ??= Float32Array.from({ length: 65536 }, (_, i) => Math.max(0, DataUtils.fromHalfFloat(i)))
    let top = 1e-6
    for (let i = 0; i < half.length; i++) if ((i & 3) !== 3) { const x = table[half[i]]; if (x > top && x < 6e4) top = x }
    for (let i = 0; i < half.length; i++) px[i] = (i & 3) === 3 ? 255 : 255 * Math.sqrt(table[half[i]] / top)
    const cv = new OffscreenCanvas(w, h)
    cv.getContext('2d')!.putImageData(new ImageData(px, w, h), 0, 0)
    return { image: await cv.convertToBlob({ type: 'image/webp', quality: 0.95 }), scale: top }
  }
  private halves: Float32Array | null = null

  /**
   * the looks this frame can see, and its mirrored surroundings; from here on nothing new is looked for. Every wall found
   * anywhere along the shot is used in every frame that shows it, so no wall changes its lights or panes on the way.
   */
  async play(frame: number, gl: WebGLRenderer): Promise<void> {
    if (this.kept == null || this.origin == null) return
    this.playing = true
    this.queue = []
    const eye = new Vector3().setFromMatrixPosition(this.cam.matrixWorld).sub(this.origin).applyMatrix3(this.rot)
    const all = this.inView(eye), near = all.slice(0, MAX), want = new Set(near.map(k => k.key))
    this.reach = this.playFar(gl, all.slice(MAX), eye)
    for (const l of [...this.looks.values()]) if (!want.has(l.key)) { this.looks.delete(l.key); this.free.push(l.slot) }
    for (const k of near) {
      if (this.looks.get(k.key)?.geo != null) continue
      const slot = this.looks.get(k.key)?.slot ?? this.free.pop()
      if (slot == null) break
      const r = new Vector3(k.f.y, -k.f.x, 0).normalize()
      this.looks.set(k.key, { key: k.key, f: k.f, r, u: new Vector3().crossVectors(r, k.f), at: k.at, slot, seen: 0, tris: 0, checked: 0, born: -1e9, n: 0, blind: 0, geo: k.geo })
      this.put(slot, k)
    }
    const m = this.mirrorsKept[Math.min(frame, this.mirrorsKept.length - 1)]
    if (m == null) return
    const bmp = await createImageBitmap(m.image), cv = new OffscreenCanvas(bmp.width, bmp.height), c = cv.getContext('2d', { willReadFrequently: true })!
    c.drawImage(bmp, 0, 0)
    bmp.close()
    this.pano?.dispose()
    this.pano = new DataTexture(new Uint8Array(c.getImageData(0, 0, cv.width, cv.height).data.buffer), cv.width, cv.height)
    this.pano.minFilter = this.pano.magFilter = LinearFilter
    this.pano.needsUpdate = true
    const u = ((this.panoQuad.children[0] as Mesh).material as ShaderMaterial).uniforms, back = gl.getRenderTarget()
    u.map.value = this.pano; u.scale.value = m.scale
    gl.setRenderTarget(this.city.target); gl.render(this.panoQuad, this.cam); gl.setRenderTarget(back)
  }

  /** an export's looks that this frame can see, nearest first */
  private inView(eye: Vector3): KeptLook[] {
    const size = 75, cam = this.cam, v = new Matrix3().setFromMatrix4(cam.matrixWorld).transpose().multiply(this.inv), d = new Vector3(), e = cam.projectionMatrix.elements
    // (half the view at distance 1, with a shifted lens's far side; pieces of a frame show less)
    const x = Math.max(Math.abs(1 + e[8]), Math.abs(1 - e[8])) / e[0] * 1.05, y = Math.max(Math.abs(1 + e[9]), Math.abs(1 - e[9])) / e[5] * 1.05, nx = Math.hypot(1, x), ny = Math.hypot(1, y), out: [number, KeptLook][] = []
    for (const k of this.kept!.values()) {
      d.copy(k.at).sub(eye)
      const far = d.length()
      if (far > 2 * size && d.dot(k.f) < -size) continue // seen from behind
      if (cam.view?.enabled !== true) { d.applyMatrix3(v); if (d.z > size || Math.abs(d.x) > -d.z * x + size * nx || Math.abs(d.y) > -d.z * y + size * ny) continue }
      out.push([far, k])
    }
    return out.sort((a, b) => a[0] - b[0]).map(o => o[1])
  }

  /** the walls beyond the nearest, at half size; returns how far off every wall had room (0: all) */
  private playFar(gl: WebGLRenderer, looks: KeptLook[], eye: Vector3): number {
    const most = Math.min(MAX_FAR, gl.capabilities.maxTextureSize > 0 ? (gl.getContext() as WebGL2RenderingContext).getParameter(WebGL2RenderingContext.MAX_ARRAY_TEXTURE_LAYERS) as number : MAX_FAR)
    while (looks.length > this.far.length * most && this.far.length < 3) {
      const room = Math.min(most, Math.max(256, this.kept!.size - MAX - this.far.length * most)), mk = (w: number, h: number, n: number, f: typeof RGBAFormat | typeof RGFormat | typeof RedFormat): DataArrayTexture => {
        const t = new DataArrayTexture(new Uint8Array(w * h * n * room), w, h, room)
        t.format = f; t.unpackAlignment = 1; t.needsUpdate = true
        return t
      }
      const maps = [mk(NW / 2, NH / 2, 1, RedFormat), mk(GW / 2, GH / 2, 4, RGBAFormat), mk(QW / 2, QH / 2, 2, RGFormat)]
      maps[0].minFilter = maps[0].magFilter = LinearFilter
      const boxes = this.boxesFor(maps[0], maps[1], maps[2], room)
      this.boxScene.add(boxes)
      this.far.push({ maps, boxes, slots: new Map(), free: Array.from({ length: room }, (_, i) => room - 1 - i) })
    }
    const shares: KeptLook[][] = this.far.map(() => []), homeless: KeptLook[] = []
    let reach = 0
    for (const k of looks) { const i = this.far.findIndex(o => o.slots.has(k.key)); if (i >= 0) shares[i].push(k); else homeless.push(k) }
    for (const k of homeless) {
      const i = this.far.findIndex((o, j) => shares[j].length < o.slots.size + o.free.length)
      if (i < 0) { reach = k.at.distanceTo(eye); break }
      shares[i].push(k)
    }
    this.far.forEach((o, i) => {
      const want = new Set(shares[i].map(k => k.key)), g = o.boxes.geometry, at = g.getAttribute('iAt'), f = g.getAttribute('iF'), layer = g.getAttribute('iLayer')
      for (const [key, slot] of [...o.slots]) if (!want.has(key)) { o.slots.delete(key); o.free.push(slot) }
      shares[i].forEach((k, n) => {
        let slot = o.slots.get(k.key)
        if (slot == null) {
          slot = o.free.pop()!
          o.slots.set(k.key, slot)
          const half = [shrink(k.glass, NW, NH, 1, true), shrink(k.geo, GW, GH, 4, false), shrinkPanes(k.panes)]
          o.maps.forEach((t, j) => { (t.image.data as Uint8Array).set(half[j], slot! * half[j].length); t.addLayerUpdate(slot!); t.needsUpdate = true })
        }
        at.setXYZ(n, k.at.x, k.at.y, k.at.z); f.setXYZ(n, k.f.x, k.f.y, k.f.z); layer.setXY(n, slot, 1)
      })
      at.needsUpdate = f.needsUpdate = layer.needsUpdate = true
      o.boxes.count = shares[i].length
    })
    return reach
  }

  private dropFar(): void {
    for (const o of this.far) { this.boxScene.remove(o.boxes); o.boxes.geometry.dispose(); (o.boxes.material as ShaderMaterial).dispose(); for (const t of o.maps) t.dispose() }
    this.far = []
    this.reach = FAR
  }

  /** the record, for the native engine; mapToWorld: the map frame (metres east, north, up) in the world */
  recorded(): { looks: KeptLook[]; mirrors: (KeptMirror | null)[]; mapToWorld: Matrix4 } | null {
    if (this.kept == null || this.origin == null) return null
    return { looks: [...this.kept.values()], mirrors: this.mirrorsKept, mapToWorld: new Matrix4().setFromMatrix3(this.inv).setPosition(this.origin) }
  }

  /** back to the live view */
  stop(): void { this.playing = false; this.dropFar(); this.kept = null; this.mirrorsKept = []; this.pano?.dispose(); this.pano = null }

  private put(slot: number, o: Squared): void {
    ;(this.atlas.image.data as Uint8Array).set(o.glass, slot * NW * NH)
    ;(this.shape.image.data as Uint8Array).set(o.geo, slot * GW * GH * 4)
    ;(this.panesOf.image.data as Uint8Array).set(o.panes, slot * QW * QH * 2)
    for (const t of [this.atlas, this.shape, this.panesOf]) { t.addLayerUpdate(slot); t.needsUpdate = true }
  }

  /** dev: the last look as the model got it */
  lastLook(): Uint8Array { return this.benches[0].bytes }

  override setSize(w: number, h: number): void { this.target.setSize(w, h) }

  override dispose(): void {
    super.dispose()
    this.dropFar()
    this.era++; this.net = null; this.worker.terminate(); this.mirror.dispose(); this.city.dispose(); this.mirrored.dispose()
    for (const t of [this.shape, this.panesOf, this.target, this.planTarget, this.photo, ...this.benches.map(b => b.small), this.atlas]) t.dispose()
    this.boxes.geometry.dispose(); (this.boxes.material as ShaderMaterial).dispose()
  }
}

/** a map half its size: averaged, or each block's first texel as it is (as glass.rs shrink) */
function shrink(b: Uint8Array, w: number, h: number, n: number, average: boolean): Uint8Array {
  const out = new Uint8Array((w / 2) * (h / 2) * n)
  for (let y = 0, o = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) for (let k = 0; k < n; k++) {
    const i = (y * w + x) * n + k
    out[o++] = average ? (b[i] + b[i + n] + b[i + w * n] + b[i + w * n + n] + 2) >> 2 : b[i]
  }
  return out
}

/** window middles are measured from their own texel's middle: here from the bigger one's, so a window stays in the same cell of lights (as glass.rs shrink_panes) */
function shrinkPanes(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(QW / 2 * QH / 2 * 2), sx = WM / QW / REACH * 127 / 2, sy = HM / QH / Math.cos(TILT) / REACH * 127 / 2
  for (let y = 0, o = 0; y < QH; y += 2) for (let x = 0; x < QW; x += 2, o += 2) {
    let best = -1, i = 0, j = 0
    for (let k = 0; k < 4; k++) { const a = ((y + (k >> 1)) * QW + x + (k & 1)) * 2, has = b[a] === 255 && b[a + 1] === 255 ? 0.5 : +(b[a] > 0) + +(b[a + 1] > 0); if (has > best) { best = has; i = k & 1; j = k >> 1 } }
    const a = ((y + j) * QW + x + i) * 2
    if (best === 0.5) { out[o] = out[o + 1] = 255; continue }
    if (b[a] > 0) out[o] = Math.min(254, Math.max(1, Math.round(b[a] + (i * 2 - 1) * sx)))
    if (b[a + 1] > 0) out[o + 1] = Math.min(254, Math.max(1, Math.round(b[a + 1] - (j * 2 - 1) * sy)))
  }
  return out
}
