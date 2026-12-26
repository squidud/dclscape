// Artificial light for cities at night.
//
// Google's photogrammetry tiles are daytime photographs: after sunset they are
// lit only by the moon and the sky, so a city goes black. Real night aerials
// are dominated by three man-made sources, modelled here physically (photometric
// units, then the renderer's cd/m² scale):
//
//  1. Street lighting, from the actual OpenStreetMap road network: a top-down
//     illuminance map (lux) with arterials brighter than residential streets,
//     lamp pools every ~30–40 m, sodium (2050 K) or LED (4000 K) by road. It
//     lights the photo albedo (read from the effect pass's input buffer, which
//     holds the unlit tiles) near street level, and building faces with a
//     falloff up the facade. (The colour comes from UnlitCopyPass, a copy taken
//     before lighting: the lit image is ~1e-9 at night and rounds to zero in a
//     half-float buffer, which once turned every wall into 'trees' with no windows.)
//  2. Lit windows on facades: a world-anchored floor/bay grid per block, with
//     occupancy by time of night, warm residential or neutral office lighting,
//     and per-window variation. Sub-pixel windows resolve to their average.
//  3. Urban sky glow: city light scattered by the air and haze, strongest at
//     the horizon, plus the same light scattered into the haze between camera
//     and city.
//
// Everything is attenuated through the haze to the camera and scaled by an
// urban-density estimate from the road network, so countryside stays dark.

import { BlendFunction, CopyMaterial, Effect, EffectAttribute, Pass } from 'postprocessing'
import {
  AddEquation,
  MaxEquation,
  MinEquation,
  DataTexture,
  FloatType,
  RGBAFormat,
  CustomBlending,
  DoubleSide,
  OneFactor,
  OneMinusDstColorFactor,
  NearestFilter,
  PlaneGeometry,
  ZeroFactor,
  NoBlending,
  BufferGeometry,
  Float32BufferAttribute,
  HalfFloatType,
  LinearFilter,
  Matrix3,
  Matrix4,
  Mesh,
  OrthographicCamera,
  Scene,
  ShaderMaterial,
  Texture,
  Uniform,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three'
import { RADIUS, type Network, type RoadClass } from '../sim/ground'
import { FACADE_RECT_GLSL } from './facadeGlass'
import { runtime } from '../state/runtime'
import { groundStatus } from './GroundTraffic'
import { waterLevel } from './waterLevel'

/** Shared with GroundTraffic: the road network and its ENU frame. */
export const cityNet: { net: Network | null; enuToWorld: Matrix4; version: number; urban: number; active: boolean } = { net: null, enuToWorld: new Matrix4(), version: 0, urban: 0, active: false }

/** Urban density 0..1 from road length per km² within the residential-street radius. */
export function urbanDensity(net: Network, radius: number): number {
  let m = 0
  for (const r of net.roads) {
    for (let i = 0; i + 1 < r.x.length; i++) {
      const mx = (r.x[i] + r.x[i + 1]) / 2, my = (r.y[i] + r.y[i + 1]) / 2
      if (mx * mx + my * my < radius * radius) m += r.cum[i + 1] - r.cum[i]
    }
  }
  const kmPerKm2 = (m / 1000) / (Math.PI * (radius / 1000) ** 2)
  // rural < 3, suburbs ~8–12, dense centres 18+ km of mapped road per km²
  return Math.max(0.05, Math.min(1, (kmPerKm2 - 2) / 14))
}

/**
 * Local urban density 0..1 on a GROUND_N² grid over the map (same layout as
 * the ground grid), from road length per km² within ~400 m. One number for the
 * whole area failed wherever the network's centre was unrepresentative: a
 * camera over a harbour scored the whole of downtown Miami as countryside.
 * Major roads are fetched out to 2.6 km and count everywhere; residential
 * streets only exist within 1 km, so they add density there.
 */
export function urbanGrid(net: Network): { grid: Float32Array; far: number; at: (x: number, y: number) => number } {
  const N = GROUND_N, cell = (2 * MAP_HALF) / N
  const major = new Float32Array(N * N), all = new Float32Array(N * N)
  for (const r of net.roads) {
    const isMajor = r.cls !== 'residential'
    for (let i = 0; i + 1 < r.x.length; i++) {
      const mx = (r.x[i] + r.x[i + 1]) / 2, my = (r.y[i] + r.y[i + 1]) / 2
      const cx = Math.floor((mx + MAP_HALF) / cell), cy = Math.floor((my + MAP_HALF) / cell)
      if (cx < 0 || cy < 0 || cx >= N || cy >= N) continue
      const len = r.cum[i + 1] - r.cum[i]
      all[cy * N + cx] += len
      if (isMajor) major[cy * N + cx] += len
    }
  }
  // box sums over a ~400 m radius via summed-area tables
  const R = Math.max(1, Math.round(400 / cell))
  const sat = (a: Float32Array): Float64Array => {
    const s = new Float64Array((N + 1) * (N + 1))
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) s[(y + 1) * (N + 1) + x + 1] = a[y * N + x] + s[y * (N + 1) + x + 1] + s[(y + 1) * (N + 1) + x] - s[y * (N + 1) + x]
    return s
  }
  const sM = sat(major), sA = sat(all)
  const box = (s: Float64Array, x0: number, y0: number, x1: number, y1: number): number => s[y1 * (N + 1) + x1] - s[y0 * (N + 1) + x1] - s[y1 * (N + 1) + x0] + s[y0 * (N + 1) + x0]
  const grid = new Float32Array(N * N)
  const ssm = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }
  const vals: number[] = []
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const x0 = Math.max(0, x - R), y0 = Math.max(0, y - R), x1 = Math.min(N, x + R + 1), y1 = Math.min(N, y + R + 1)
    const km2 = ((x1 - x0) * (y1 - y0) * cell * cell) / 1e6
    const dM = box(sM, x0, y0, x1, y1) / 1000 / km2, dA = box(sA, x0, y0, x1, y1) / 1000 / km2
    const px = (x + 0.5) * cell - MAP_HALF, py = (y + 0.5) * cell - MAP_HALF
    const inMinor = 1 - ssm(RADIUS.minor * 0.8, RADIUS.minor, Math.hypot(px, py))
    // majors: rural < 1, suburbs ~3, dense centres 7+ km/km²; all roads: see urbanDensity
    const u = Math.max(Math.min(1, Math.max(0, (dM - 0.8) / 6)), inMinor * Math.min(1, Math.max(0, (dA - 2) / 14)))
    grid[y * N + x] = u
    if (Math.hypot(px, py) < RADIUS.major) vals.push(u)
  }
  vals.sort((a, b) => a - b)
  const far = vals.length > 0 ? vals[Math.floor(vals.length * 0.9)] : 0
  // Beyond the fetched roads both renderers read the rim of this grid (the ±2160 m box) in the point's direction.
  // The rim itself is often water or a park: Lower Manhattan from a camera over the bay stood dark, because only
  // its tip lies inside the area. So the rim takes the densest streets seen that way (within ~7°, from 1 km out).
  const DIRS = 48, dir = (x: number, y: number): number => Math.floor(((Math.atan2(y, x) / (2 * Math.PI) + 1) % 1) * DIRS) % DIRS
  const best: number[][] = Array.from({ length: DIRS }, () => [])
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const px = (x + 0.5) * cell - MAP_HALF, py = (y + 0.5) * cell - MAP_HALF, d = Math.hypot(px, py)
    if (d > 1000 && d < RADIUS.major) best[dir(px, py)].push(grid[y * N + x])
  }
  // the second densest cell or so, not one crossing's worth
  const reach = best.map(b => { b.sort((p, q) => q - p); return b[Math.min(b.length - 1, Math.floor(b.length * 0.12))] ?? 0 })
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const px = (x + 0.5) * cell - MAP_HALF, py = (y + 0.5) * cell - MAP_HALF
    if (Math.max(Math.abs(px), Math.abs(py)) > 2100 && Math.hypot(px, py) > 2100) grid[y * N + x] = Math.max(grid[y * N + x], reach[dir(px, py)])
  }
  const at = (x: number, y: number): number => {
    const cx = Math.min(N - 1, Math.max(0, Math.floor((x + MAP_HALF) / cell))), cy = Math.min(N - 1, Math.max(0, Math.floor((y + MAP_HALF) / cell)))
    return grid[cy * N + cx]
  }
  return { grid, far, at }
}

// --- street lighting map --------------------------------------------------------
const MAP_SIZE = 2048
const MAP_HALF = 3000 // m
const DEG_R = Math.PI / 180
const GROUND_N = 96 // ground-height grid cells per side (~62 m)
const BUILT_HALF = 65 // m: built-up strip either side of a street

// average maintained illuminance on the carriageway (lux), lamp spacing (m),
// and lit half-width beyond the kerb (m): typical of EN 13201 / IES RP-8 classes
const ROAD_LIGHT: Record<RoadClass, { lux: number; spacing: number; spill: number }> = {
  motorway: { lux: 22, spacing: 45, spill: 10 },
  trunk: { lux: 22, spacing: 40, spill: 10 },
  primary: { lux: 20, spacing: 35, spill: 10 },
  secondary: { lux: 15, spacing: 35, spill: 9 },
  tertiary: { lux: 11, spacing: 32, spill: 8 },
  link: { lux: 15, spacing: 35, spill: 7 },
  residential: { lux: 6, spacing: 30, spill: 8 },
}
// CIE-ish colours normalised to unit luminance
const lumN = (r: number, g: number, b: number): [number, number, number] => { const l = 0.2126 * r + 0.7152 * g + 0.0722 * b; return [r / l, g / l, b / l] }
const SODIUM = lumN(1, 0.52, 0.13)
const LED = lumN(1, 0.87, 0.71)
const WARM_LED = lumN(1, 0.76, 0.5)

const mapVert = /* glsl */ `
attribute vec2 across;   // x: -1..1 across the lit band; y: arc length (m)
attribute vec3 lux;      // illuminance colour * lux
attribute float spacing;
attribute float built;   // 1: wide built-up buffer quad (alpha only)
varying float vBuilt;
varying vec2 vA;
varying vec3 vLux;
varying float vSpacing;
uniform float half_;
void main() {
  vA = across; vLux = lux; vSpacing = spacing; vBuilt = built;
  gl_Position = vec4(position.xy / half_, 0.0, 1.0);
}
`
const mapFrag = /* glsl */ `
varying vec2 vA;
varying vec3 vLux;
varying float vSpacing;
varying float vBuilt;
void main() {
  if (vBuilt > 0.5) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0 - smoothstep(0.6, 1.0, abs(vA.x))); return; }
  // across: flat on the carriageway, falling off over the verge
  float x = abs(vA.x);
  float across = 1.0 - smoothstep(0.45, 1.0, x);
  // along: pools under each lamp (staggered on wide roads), never fully dark
  float ph = fract(vA.y / vSpacing + (vA.x > 0.0 ? 0.5 : 0.0) * step(0.0, vSpacing - 38.0));
  float pool = 0.4 + 1.2 * pow(0.5 + 0.5 * cos(6.2831853 * ph), 2.0);
  gl_FragColor = vec4(vLux * across * pool, 0.0);
}
`

const roadMaskVert = /* glsl */ `
attribute float across;
varying float vA;
uniform float half_;
void main() { vA = across; gl_Position = vec4(position.xy / half_, 0.0, 1.0); }
`
const roadMaskFrag = /* glsl */ `
varying float vA;
void main() { gl_FragColor = vec4(1.0 - smoothstep(0.7, 1.0, abs(vA)), 0.0, 0.0, 1.0); }
`

// mapped water: a triangle from the map centre to each ring edge, inverting
// what is there (1 - dst), fills every ring even-odd without assembling them
const waterFillVert = /* glsl */ `
uniform float half_;
void main() { gl_Position = vec4(position.xy / half_, 0.0, 1.0); }
`
const waterFillFrag = /* glsl */ `
void main() { gl_FragColor = vec4(1.0); }
`
// a deck over water: r at most 0.5 (deck or the water under it: the height decides, WaterEffect.ts underDeck)
const waterCutFrag = /* glsl */ `
void main() { gl_FragColor = vec4(0.5, 1.0, 1.0, 1.0); }
`
// adds one kind's fill into the map: r = any water, g/b/a = river/still/harbour
const waterAddVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`
const waterAddFrag = /* glsl */ `
uniform sampler2D fill;
uniform vec3 kind;
varying vec2 vUv;
void main() { float v = texture2D(fill, vUv).r; gl_FragColor = vec4(v, v * kind); }
`

export class StreetLightMap {
  /** mapped water areas: r = 1 on any water, 0.5 where a bridge deck crosses it; g, b, a = river, still water (lakes, ponds), harbour / dock */
  waterMap = new WebGLRenderTarget(MAP_SIZE, MAP_SIZE, { depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  private waterTmp = new WebGLRenderTarget(MAP_SIZE, MAP_SIZE, { depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter })
  private waterAdd = new ShaderMaterial({ vertexShader: waterAddVert, fragmentShader: waterAddFrag, blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor, blendSrcAlpha: OneFactor, blendDstAlpha: OneFactor, depthTest: false, depthWrite: false, transparent: true, uniforms: { fill: new Uniform(null), kind: new Uniform(new Vector3()) } })
  private waterFill = new ShaderMaterial({ vertexShader: waterFillVert, fragmentShader: waterFillFrag, blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneMinusDstColorFactor, blendDst: ZeroFactor, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, uniforms: { half_: new Uniform(MAP_HALF) } })
  private waterCut = new ShaderMaterial({ vertexShader: waterFillVert, fragmentShader: waterCutFrag, blending: CustomBlending, blendEquation: MinEquation, blendSrc: OneFactor, blendDst: OneFactor, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, uniforms: { half_: new Uniform(MAP_HALF) } })
  target = new WebGLRenderTarget(MAP_SIZE, MAP_SIZE, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  /**
   * r = 1 on bridges over water (deck, towers, cables: the deck's width plus
   * 20 m each side). Window lights are switched off there: the built-up strip
   * along every road lit bridge towers and decks like office blocks.
   */
  bridgeMap = new WebGLRenderTarget(MAP_SIZE, MAP_SIZE, { depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  /** every mapped carriageway (lit or not), r = 1 on the road: snow cover keeps roads clear */
  roadMask = new WebGLRenderTarget(MAP_SIZE, MAP_SIZE, { depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  private maskMat = new ShaderMaterial({ vertexShader: roadMaskVert, fragmentShader: roadMaskFrag, blending: CustomBlending, blendEquation: MaxEquation, blendSrc: OneFactor, blendDst: OneFactor, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, uniforms: { half_: new Uniform(MAP_HALF) } })
  version = -1
  private mat = new ShaderMaterial({ vertexShader: mapVert, fragmentShader: mapFrag, blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor, blendSrcAlpha: OneFactor, blendDstAlpha: OneFactor, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, uniforms: { half_: new Uniform(MAP_HALF) } })
  private cam = new OrthographicCamera()

  build(renderer: WebGLRenderer, net: Network, seed: number, urbanAt: (x: number, y: number) => number): void {
    // Is a road lit? OSM's lit=* where mapped; otherwise by how built-up the
    // area is: country roads and rural highways are dark, town streets lit.
    const ss = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }
    const pos: number[] = [], acr: number[] = [], lux: number[] = [], spc: number[] = [], blt: number[] = []
    const mPos: number[] = [], mAcr: number[] = []
    for (const r of net.roads) {
      if (r.maxX < -MAP_HALF || r.minX > MAP_HALF || r.maxY < -MAP_HALF || r.minY > MAP_HALF) continue
      const L = ROAD_LIGHT[r.cls] ?? ROAD_LIGHT.residential
      const lanes = Math.max(2, r.lanes.length)
      // plowed carriageway plus a metre of shoulder each side
      const cw = lanes * 1.75 + 1.0
      for (let i = 0; i + 1 < r.x.length; i++) {
        const x0 = r.x[i], y0 = r.y[i], x1 = r.x[i + 1], y1 = r.y[i + 1]
        const len = Math.hypot(x1 - x0, y1 - y0)
        if (len < 0.1 || (r.gap[i] === 1 && r.gap[i + 1] === 1)) continue // (inside a passage)
        const nx = -(y1 - y0) / len * cw, ny = (x1 - x0) / len * cw
        for (const q of [[x0 - nx, y0 - ny, -1], [x0 + nx, y0 + ny, 1], [x1 + nx, y1 + ny, 1], [x0 - nx, y0 - ny, -1], [x1 + nx, y1 + ny, 1], [x1 - nx, y1 - ny, -1]]) { mPos.push(q[0], q[1], 0); mAcr.push(q[2]) }
      }
      const half = lanes * 1.75 + L.spill
      // lamp technology per road: older sodium on some streets, LED on most
      const h = Math.abs(Math.sin(r.id * 12.9898 + seed) * 43758.5453) % 1
      const c = h < 0.3 ? SODIUM : h < 0.8 ? LED : WARM_LED
      // untagged roads: lit in town, dark in the country, by the density where the road is
      const townLit = ss(0.06, 0.25, urbanAt((r.minX + r.maxX) / 2, (r.minY + r.maxY) / 2))
      const litK = r.lit === true ? 1 : r.lit === false ? 0 : r.cls === 'motorway' || r.cls === 'trunk' ? 0.25 + 0.75 * townLit : townLit
      const k = L.lux * litK * (0.75 + 0.5 * ((h * 7.31) % 1))
      for (let i = 0; i + 1 < r.x.length; i++) {
        const x0 = r.x[i], y0 = r.y[i], x1 = r.x[i + 1], y1 = r.y[i + 1]
        const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy)
        if (len < 0.1 || (r.gap[i] === 1 && r.gap[i + 1] === 1)) continue // (inside a passage)
        const s0 = r.cum[i], s1 = r.cum[i + 1]
        // the lit carriageway, then the built-up strip either side (buildings
        // front a street within ~60 m almost everywhere)
        for (const [w, b] of [[half, 0], [BUILT_HALF, 1]] as const) {
          if (b === 0 && litK <= 0) continue
          const nx = -dy / len * w, ny = dx / len * w
          const quad = [[x0 - nx, y0 - ny, -1, s0], [x0 + nx, y0 + ny, 1, s0], [x1 + nx, y1 + ny, 1, s1], [x0 - nx, y0 - ny, -1, s0], [x1 + nx, y1 + ny, 1, s1], [x1 - nx, y1 - ny, -1, s1]]
          for (const q of quad) { pos.push(q[0], q[1], 0); acr.push(q[2], q[3]); lux.push(c[0] * k, c[1] * k, c[2] * k); spc.push(L.spacing); blt.push(b) }
        }
      }
    }
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(pos, 3))
    g.setAttribute('across', new Float32BufferAttribute(acr, 2))
    g.setAttribute('lux', new Float32BufferAttribute(lux, 3))
    g.setAttribute('spacing', new Float32BufferAttribute(spc, 1))
    g.setAttribute('built', new Float32BufferAttribute(blt, 1))
    const mesh = new Mesh(g, this.mat)
    mesh.frustumCulled = false
    const scene = new Scene()
    scene.add(mesh)
    const prevTarget = renderer.getRenderTarget()
    const prevClear = renderer.getClearAlpha()
    renderer.setRenderTarget(this.target)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    renderer.render(scene, this.cam)
    // road mask for snow cover
    const mg = new BufferGeometry()
    mg.setAttribute('position', new Float32BufferAttribute(mPos, 3))
    mg.setAttribute('across', new Float32BufferAttribute(mAcr, 1))
    const mm = new Mesh(mg, this.maskMat)
    mm.frustumCulled = false
    const ms = new Scene()
    ms.add(mm)
    renderer.setRenderTarget(this.roadMask)
    renderer.clear(true, false, false)
    renderer.render(ms, this.cam)
    this.buildWater(renderer, net)
    this.buildBridges(renderer, net)
    renderer.setRenderTarget(prevTarget)
    renderer.setClearAlpha(prevClear)
    g.dispose()
    mg.dispose()
  }

  private buildWater(renderer: WebGLRenderer, net: Network): void {
    renderer.setRenderTarget(this.waterMap)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    const quad = new Mesh(new PlaneGeometry(2, 2), this.waterAdd)
    quad.frustumCulled = false
    const addScene = new Scene()
    addScene.add(quad)
    // the sea (from coastlines) moves like a harbour; its own fill, so where a mapped
    // harbour area overlaps it the even-odd fill doesn't cancel the two out
    const kinds = [['river', [1, 0, 0]], ['still', [0, 1, 0]], ['harbour', [0, 0, 1]], ['sea', [0, 0, 1]]] as const
    for (const [kind, k] of kinds) {
      const w = net.water?.[kind]
      if (w == null || w.length === 0) continue
      const tri = new Float32Array((w.length / 4) * 9)
      for (let i = 0, j = 0; i < w.length; i += 4, j += 9) {
        // pivot at the map centre (0, 0)
        tri[j + 3] = w[i]; tri[j + 4] = w[i + 1]
        tri[j + 6] = w[i + 2]; tri[j + 7] = w[i + 3]
      }
      const fg = new BufferGeometry()
      fg.setAttribute('position', new Float32BufferAttribute(tri, 3))
      const fm = new Mesh(fg, this.waterFill)
      fm.frustumCulled = false
      const fs = new Scene()
      fs.add(fm)
      renderer.setRenderTarget(this.waterTmp)
      renderer.clear(true, false, false)
      renderer.render(fs, this.cam)
      fg.dispose()
      this.waterAdd.uniforms.fill.value = this.waterTmp.texture
      ;(this.waterAdd.uniforms.kind.value as Vector3).set(k[0], k[1], k[2])
      renderer.setRenderTarget(this.waterMap)
      renderer.render(addScene, this.cam)
    }
    quad.geometry.dispose()
    const scene = new Scene()
    // bridges over the water are not water, the water under them is: mark their decks
    const cut: number[] = []
    for (const p of [...net.roads, ...net.rails]) {
      const half = 'lanes' in p ? Math.max(2, p.lanes.length) * 1.75 + 2.5 : 4
      for (let i = 0; i + 1 < p.x.length; i++) {
        if (p.elev[i] === 0 && p.elev[i + 1] === 0) continue
        const x0 = p.x[i], y0 = p.y[i], x1 = p.x[i + 1], y1 = p.y[i + 1]
        const len = Math.hypot(x1 - x0, y1 - y0)
        if (len < 0.1) continue
        const nx = -(y1 - y0) / len * half, ny = (x1 - x0) / len * half
        cut.push(x0 - nx, y0 - ny, 0, x0 + nx, y0 + ny, 0, x1 + nx, y1 + ny, 0, x0 - nx, y0 - ny, 0, x1 + nx, y1 + ny, 0, x1 - nx, y1 - ny, 0)
      }
    }
    const cg = new BufferGeometry()
    cg.setAttribute('position', new Float32BufferAttribute(cut, 3))
    const cm = new Mesh(cg, this.waterCut)
    cm.frustumCulled = false
    cm.renderOrder = 1
    scene.add(cm)
    renderer.setRenderTarget(this.waterMap)
    renderer.render(scene, this.cam)
    cg.dispose()
  }

  /**
   * Bridges over water: runs of elevated road or rail (OSM bridge=* or
   * layer>0) at least 60 m long with at least a third of their length over
   * mapped water. Elevated roads over land (urban viaducts, overpasses) are
   * left alone: buildings stand right beside them.
   */
  private buildBridges(renderer: WebGLRenderer, net: Network): void {
    const tris: Float32Array[] = []
    for (const kind of ['river', 'still', 'harbour', 'sea'] as const) { const w = net.water?.[kind]; if (w != null && w.length > 0) tris.push(w) }
    // the water fill is a fan from the map centre: a point is inside one kind's
    // water where an odd number of its fan triangles (0,0)-a-b contain it
    const onWater = (x: number, y: number): boolean => {
      for (const w of tris) {
        let n = 0
        for (let i = 0; i < w.length; i += 4) {
          const ax = w[i], ay = w[i + 1], bx = w[i + 2], by = w[i + 3]
          const d = ax * by - ay * bx
          if (d === 0) continue
          const u = (x * by - y * bx) / d, v = (ax * y - ay * x) / d
          if (u >= 0 && v >= 0 && u + v <= 1) n++
        }
        if ((n & 1) === 1) return true
      }
      return false
    }
    const pos: number[] = []
    for (const p of [...net.roads, ...net.rails]) {
      const deck = ('lanes' in p ? Math.max(2, p.lanes.length) * 1.75 : 4) + 20
      let i = 0
      while (i < p.x.length - 1) {
        if (p.elev[i] === 0 || p.elev[i + 1] === 0) { i++; continue }
        let j = i
        while (j + 1 < p.x.length && p.elev[j + 1] !== 0) j++
        const len = p.cum[j] - p.cum[i]
        if (len >= 60 && tris.length > 0) {
          let wet = 0, all = 0
          for (let s0 = p.cum[i]; s0 <= p.cum[j]; s0 += 20) {
            let k = i
            while (k < j && p.cum[k + 1] < s0) k++
            const f = Math.min(1, Math.max(0, (s0 - p.cum[k]) / Math.max(1e-6, p.cum[k + 1] - p.cum[k])))
            all++
            if (onWater(p.x[k] + (p.x[k + 1] - p.x[k]) * f, p.y[k] + (p.y[k + 1] - p.y[k]) * f)) wet++
          }
          if (all > 0 && wet / all >= 1 / 3) {
            for (let k = i; k < j; k++) {
              const x0 = p.x[k], y0 = p.y[k], x1 = p.x[k + 1], y1 = p.y[k + 1]
              const l = Math.hypot(x1 - x0, y1 - y0)
              if (l < 0.1) continue
              const nx = -(y1 - y0) / l * deck, ny = (x1 - x0) / l * deck
              // extend each end a little so the towers at the abutments are covered
              const ex = (x1 - x0) / l * (k === i ? deck : 0), ey = (y1 - y0) / l * (k === i ? deck : 0)
              const fx = (x1 - x0) / l * (k === j - 1 ? deck : 0), fy = (y1 - y0) / l * (k === j - 1 ? deck : 0)
              const a = [x0 - ex - nx, y0 - ey - ny], b = [x0 - ex + nx, y0 - ey + ny], c = [x1 + fx + nx, y1 + fy + ny], d = [x1 + fx - nx, y1 + fy - ny]
              pos.push(a[0], a[1], 0, b[0], b[1], 0, c[0], c[1], 0, a[0], a[1], 0, c[0], c[1], 0, d[0], d[1], 0)
            }
          }
        }
        i = j + 1
      }
    }
    renderer.setRenderTarget(this.bridgeMap)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    this.bridgeCount = pos.length / 18
    if (pos.length === 0) return
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(pos, 3))
    const m = new Mesh(g, this.waterFill)
    m.frustumCulled = false
    const sc = new Scene()
    sc.add(m)
    // waterFill XORs; draw with a plain fill instead so overlapping quads stay 1
    m.material = this.bridgeFill
    renderer.render(sc, this.cam)
    g.dispose()
  }
  /** bridge segments drawn into bridgeMap by the last build (for diagnostics) */
  bridgeCount = 0
  private bridgeFill = new ShaderMaterial({ vertexShader: waterFillVert, fragmentShader: waterFillFrag, blending: NoBlending, side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, uniforms: { half_: new Uniform(MAP_HALF) } })

  dispose(): void { this.bridgeMap.dispose(); this.bridgeFill.dispose(); this.target.dispose(); this.roadMask.dispose(); this.mat.dispose(); this.maskMat.dispose(); this.waterMap.dispose(); this.waterTmp.dispose(); this.waterFill.dispose(); this.waterCut.dispose(); this.waterAdd.dispose() }
}

// --- the effect ----------------------------------------------------------------------
const frag = /* glsl */ `
uniform sampler2D normalBuffer;
uniform sampler2D albedoBuffer; // the tiles' colours before lighting (UnlitCopyPass)
uniform sampler2D lightMap;
uniform sampler2D waterMap;
uniform sampler2D bridgeMap; // r = 1 on bridges over water: no windows there
uniform mat4 projInv;
uniform mat3 viewToEnu;
uniform vec3 camEnu;
uniform mat3 viewToWorld;
// map ENU -> a fixed 0.1° geographic cell, so the window pattern stays put
// in the world (also across road-network reloads)
uniform vec2 patOff;
uniform vec4 mapRect;       // x, y: height of the mapped water, ± (0: unknown; WaterMaskPass), z: half size, w: has map
uniform float minorRadius;  // m: residential streets are mapped within this radius
uniform float groundZ;
uniform sampler2D groundMap; // ground height (map ENU z) under each point, from the sampled road surfaces
uniform float groundOn;
uniform float urban; // regional (sky glow)
uniform float urbanFar; // density beyond the mapped area
uniform float streetOn;
uniform float occupancy;
uniform float beta;
uniform float cdUnits;
uniform float skyGlow;
uniform float strength;
uniform vec3 glowColor;
uniform vec3 fillColor;
uniform float pxAngle;      // radians per pixel
uniform float frameHeight;  // this frame's height in pixels
uniform mat4 projMat;
float fgLum(vec2 p) { return dot(texture(albedoBuffer, p).rgb, vec3(0.2126, 0.7152, 0.0722)); }
vec2 enuToUv(vec3 p) { vec4 c = projMat * vec4(transpose(viewToEnu) * (p - camEnu), 1.0); return c.xy / c.w * 0.5 + 0.5; }
${FACADE_RECT_GLSL}
#ifdef GLASS_MAP
// the windows found by the window model (src/glass/glassMarks.ts)
uniform sampler2D glassMap;   // r: glass, g: weight (0: not looked at)
uniform sampler2D glassPanes; // rg: where the window's middle is (m along the wall and up), ba: it has one that way
uniform float glassOn;
uniform float glassReach;     // how far off (m) walls have their windows (0: no limit)
#endif

// Without sin: sin of large numbers differs between WebGL (ANGLE) and the native engine's
// backends, so the same block came out office here and homes in an engine render (the
// lit windows differed, 2026-12-18). Multiply, add and fract round the same everywhere.
// Same as hash2 in native/engine/src/atmosphere.wgsl (Dave Hoskins' hash12).
float hash2(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }

// One window's light (cd/m2), black when it is dark. ci: its cell, blk: its 40 m block, pF: the share of floors in use.
vec3 windowLight(vec2 ci, vec2 blk, float office, float pF) {
  // Lights go on by floor: a floor is in use (most windows lit) or dark (a few).
  float floorOn = step(hash2(vec2(ci.y * 0.917, 3.7) + blk * 7.31), pF);
  if (hash2(ci + blk * 13.17) > mix(0.04, 0.8, floorOn)) return vec3(0.0);
  // Colour and brightness from night photos of apartment blocks and office
  // towers (2026-12-12): homes are mostly warm amber (2200-3000 K), some
  // neutral or cool LED, the odd blue TV glow; curtains make dim orange
  // windows, and lit windows differ ~5x in brightness. Offices share one
  // kind of lighting per building (fluorescent, cool LED or warm), often
  // seen through tinted (greenish) glass.
  float hb = hash2(ci * 1.37 + blk);
  float bright = mix(0.25, 1.9, hb * hb);
  float hc = hash2(ci + 3.3);
  vec3 cRes = hc < 0.5 ? vec3(1.0, 0.48, 0.16)     // warm LED / incandescent ~2700 K
            : hc < 0.66 ? vec3(1.0, 0.36, 0.08)    // through curtains / very warm ~2200 K
            : hc < 0.86 ? vec3(1.0, 0.7, 0.42)     // neutral ~3800 K
            : hc < 0.96 ? vec3(0.9, 0.95, 1.0)     // cool LED ~6000 K
            : hc < 0.985 ? vec3(0.55, 0.68, 1.0)   // TV glow
            : vec3(1.0, 0.6, 0.72);                // coloured lamp
  bright *= mix(1.0, 0.45, step(0.5, hc) * step(hc, 0.66));
  float hk = hash2(blk + 2.9);
  vec3 cOff = hk < 0.45 ? vec3(1.0, 0.88, 0.62)    // fluorescent ~4000 K
            : hk < 0.8 ? vec3(0.82, 0.92, 1.0)     // cool LED ~5000 K
            : vec3(1.0, 0.62, 0.3);                // warm ~3000 K
  cOff *= mix(vec3(0.93), vec3(1.07), vec3(hash2(ci + 7.7), hash2(ci + 8.1), hash2(ci + 8.9)));
  // tinted curtain walls (about a third of office towers)
  cOff *= hash2(blk + 4.4) < 0.33 ? vec3(0.82, 1.0, 0.9) : vec3(1.0);
  // (saturated beyond the photos' look: the tone curve pales bright lights)
  // each colour carries the same luminance
  cRes /= dot(cRes, vec3(0.2126, 0.7152, 0.0722));
  cOff /= dot(cOff, vec3(0.2126, 0.7152, 0.0722));
  return mix(cRes * 25.0, cOff * 70.0, office) * bright;
}

// Far away a window covers less than a pixel. Its light must not be spread over the pixel: a lit window is many times
// brighter than white, so a wall a quarter lit still came out white all over, and distant towers looked far more lit
// than near ones (user, 2026-12-24). So the cells gather in clusters of 2^lod, about a pixel in size, and each is
// wholly lit or dark: one of its windows stands in for all, and only as many are kept as the glass covers of the wall
// (share). The one standing in for a cluster is always one of those that stood in for its halves, so lights stay
// where they are as the distance changes. g: the place on the wall in cells, whole: it runs on (no panes known).
vec3 farLight(vec2 g, vec2 fw, vec2 blk, float office, float pF, float share, float lod, float whole) {
  vec2 cs = vec2(exp2(lod), exp2(max(0.0, lod - 1.0))); // wider than tall: a storey is about two bays high
  vec2 c = floor(g / cs), f = fract(g / cs);
  for (int i = 0; i < 12; i++) {
    float l = lod - float(i);
    if (l < 0.5) break;
    float h = hash2(c * 1.731 + blk * 3.1 + l * 7.0);
    c = vec2(c.x * 2.0 + step(0.5, h), l > 1.5 ? c.y * 2.0 + step(0.5, fract(h * 2.0)) : c.y);
  }
  if (hash2(c * 1.91 + blk * 2.3 + 5.5) > share) return vec3(0.0);
  vec2 edge = clamp((0.5 - abs(f - 0.5)) / max(fw / cs, vec2(1e-3)) + 0.5, 0.0, 1.0);
  return windowLight(c, blk, office, pF) * mix(1.0, edge.x * edge.y, whole);
}

// Too narrow for a room behind it: antennas, spires, masts, poles (atmosphere.wgsl thin_here). Along the wall both
// sides must end within 8 m altogether, with sky or something well behind next to them; within 14 m far above
// the street, where the feet of big masts are wider than that and no building is so narrow.
bool thinHere(vec3 pE, vec3 nE, float hG) {
  float most = mix(7.5, 13.5, smoothstep(120.0, 200.0, hG));
  vec3 nh = normalize(vec3(nE.xy, 0.0) + vec3(1e-5, 0.0, 0.0)), tw = vec3(-nh.y, nh.x, 0.0);
  float wide = 0.0;
  for (float side = -1.0; side < 2.0; side += 2.0) {
    bool ended = false;
    for (int i = 1; i <= 9; i++) {
      vec3 e = pE + tw * (side * 1.5 * float(i));
      vec2 q = enuToUv(e);
      if (q.x < 0.0 || q.y < 0.0 || q.x >= 1.0 || q.y >= 1.0) return false;
      float d = readDepth(q);
      vec4 v = projInv * vec4(q * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      if (d >= 0.9999999 || length(v.xyz / v.w) > length(e - camEnu) + 8.0) { ended = true; break; }
      wide += 1.5;
      if (wide > most) return false;
    }
    if (!ended) return false;
  }
  return true;
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  outputColor = inputColor;
  if (strength <= 0.0 || urban <= 0.0) return;
  vec4 vp = projInv * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 viewPos = vp.xyz / vp.w;
  vec3 dirE = viewToEnu * normalize(viewPos);
  float k = strength * cdUnits;

  // Stars are points just inside the far plane, with no normal: they are sky too (without the glow they were dark dots).
  vec4 farP = projInv * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  bool star = viewPos.z < 0.5 * farP.z / farP.w && texture(normalBuffer, uv).xyz == vec3(0.0);
  if (depth >= 0.9999999 || star) {
    // urban sky glow: brightest at the horizon, ~7° scale height
    float el = asin(clamp(dirE.z, -1.0, 1.0));
    outputColor.rgb += glowColor * (skyGlow * urban * exp(-max(el, 0.0) / 0.12)) * k;
    return;
  }

  float dist = length(viewPos);
  float T = exp(-beta * dist);
  vec3 pE = camEnu + viewToEnu * viewPos;
  vec3 nRaw = texture(normalBuffer, uv).xyz;
  vec3 nE = nRaw == vec3(0.0) ? vec3(0.0, 0.0, 1.0) : normalize(viewToEnu * (nRaw * 2.0 - 1.0));
  vec3 albedo = texture(albedoBuffer, uv).rgb;
  float lumA = dot(albedo, vec3(0.2126, 0.7152, 0.0722));

  // --- street lighting ---------------------------------------------------------
  vec2 mUv = pE.xy / (2.0 * mapRect.z) + 0.5;
  // Height above the ground under this point, not under the camera: a
  // world-anchored grid of the road surfaces' sampled heights. (Measuring from
  // the camera's height-above-ground made every window row slide whenever the
  // camera passed over a roof or a tree, i.e. constantly while flying.)
  bool inMap = mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0;
  float gZ = groundOn > 0.5 && inMap ? texture(groundMap, mUv).r : groundZ;
  // local urban density: the grid where roads were fetched (major roads reach
  // ~2.6 km); further out, the edge of the grid in that direction, never less
  // than the area's dense end
  float uEdge = texture(groundMap, clamp(mUv, vec2(0.5 - 0.36), vec2(0.5 + 0.36))).g;
  float uLoc = mapRect.w > 0.5 ? (inMap && length(pE.xy) < 2200.0 ? uEdge : max(uEdge, urbanFar)) : 0.0;
  float hG = pE.z - gZ;
  vec3 Emap = vec3(0.0);
  float mapped = 0.0;
  float built = 0.0;
  if (mapRect.w > 0.5 && mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0) {
    vec4 m = texture(lightMap, mUv);
    Emap = m.rgb;
    built = clamp(m.a, 0.0, 1.0);
    mapped = 1.0 - smoothstep(minorRadius * 0.85, minorRadius, length(pE.xy));
  }
  // Is there a building here? Inside the mapped area: only along streets (so
  // cliffs, quarries and canyon walls stay dark). Beyond it, where only major
  // roads are known: in proportion to how urban the area is.
  float builtUp = mix(smoothstep(0.12, 0.4, uLoc), built, mapped);
  if (mapRect.w > 0.5 && inMap) builtUp *= 1.0 - texture(bridgeMap, mUv).r;
  // beyond the mapped streets: the area average of a lit residential grid
  // (~6 lux over ~20% of the ground), plus sky glow lighting everything a little
  vec3 Eg = Emap + fillColor * (uLoc * (1.4 * (1.0 - mapped) + 0.15));
  float atStreet = 1.0 - smoothstep(4.0, 12.0, hG);
  float face = 0.4 * exp(-max(hG, 0.0) / 15.0);
  if (mapRect.w > 0.5 && inMap && mapRect.y > 0.0) {
    // a bridge's lamps light its deck, however high, and not the water far below it
    float bridge = texture(bridgeMap, mUv).r;
    float zW = pE.z + dot(pE.xy, pE.xy) / 12742000.0 - mapRect.x;
    float wet = min(1.0, 2.0 * texture(waterMap, mUv).r) * (1.0 - smoothstep(mapRect.y, mapRect.y + 0.8, abs(zW)));
    float overWater = zW - mapRect.y;
    float deck = smoothstep(2.0, 4.0, overWater) * (1.0 - smoothstep(75.0, 95.0, overWater));
    atStreet = mix(atStreet, max(atStreet * (1.0 - wet), deck), bridge);
  }
  vec3 E = Eg * mix(face, atStreet, smoothstep(0.35, 0.75, nE.z)) * streetOn;
  // open water (blue or teal, darker than the land) is mostly specular:
  // little diffuse street light on it
  // (flat, upward-facing only: dark blue-green glass curtain walls have the
  // same colour, and must keep their windows)
  float water = step(albedo.r + 0.02, albedo.b) * step(albedo.g * 0.6, albedo.b) * (1.0 - smoothstep(0.12, 0.3, lumA)) * smoothstep(0.75, 0.9, nE.z);
  E *= 1.0 - 0.95 * water;
  vec3 L = albedo * E / 3.14159265;

  // --- lit windows --------------------------------------------------------------
  float vertical = 1.0 - smoothstep(0.18, 0.32, abs(nE.z)); // walls, not roofs
  float leafy = step(albedo.r * 1.12, albedo.g) * step(albedo.b, albedo.g);
  float known = 0.0, glassHere = 0.0;
  #ifdef GLASS_MAP
  vec4 gm = texture(glassMap, uv);
  known = glassOn * smoothstep(0.02, 0.3, gm.g) * (glassReach > 0.0 ? 1.0 - smoothstep(glassReach * 0.86, glassReach, dist) : 1.0);
  glassHere = clamp(gm.r / max(gm.g, 1e-4), 0.0, 1.0);
  // low walls on which next to no glass was found (glassRects.ts BARE) get the drawn windows
  known *= 1.0 - smoothstep(0.3, 0.7, -texture(glassPanes, uv).b / max(gm.g, 1e-4)) * (1.0 - smoothstep(25.0, 40.0, hG));
  #endif
  // (a wall known to have no window here has no light either)
  if (vertical > 0.0 && hG > 3.0 && (leafy < 0.5 || known > 0.5) && water < 0.5 && builtUp > 0.01 && (known < 0.99 || glassHere > 0.004) && !thinHere(pE, nE, hG)) {
    // world-anchored pattern coordinates (metres east/north of a fixed point)
    vec2 q = pE.xy + patOff;
    // run along the facade on the axis it is closest to: photogrammetry
    // normals are noisy, and only two choices keep the grid stable on a wall
    float along = abs(nE.x) > abs(nE.y) ? q.y : q.x;
    vec2 blk = floor(q / 40.0);
    // floors count in absolute (ellipsoidal) height, not from the ground grid:
    // the grid refines as road heights are sampled, and rows counted from it
    // jumped whenever a new area filled in
    float hAbs = pE.z + dot(pE.xy, pE.xy) / 12742000.0;
    float r1 = hash2(blk), r2 = hash2(blk + 17.3), r3 = hash2(blk + 5.1), r4 = hash2(blk + 9.7);
    float office = step(0.62, r3);
    float floorH = office > 0.5 ? mix(3.6, 4.3, r1) : mix(2.9, 3.4, r1);
    // Window sizes from real facades (user found the old ones too large,
    // 2026-12-08): office glazing on a 1.2–1.8 m mullion module, about 0.9–1.4 m
    // wide by 1.8 m tall; residential windows about 0.8–1.3 m by 1.4 m.
    float bay = office > 0.5 ? mix(1.2, 1.8, r2) : mix(1.8, 3.0, r2);
    // rows count up from the world-anchored ground grid, so they never slide
    vec2 cell = vec2(along / bay, hAbs / floorH);
    vec2 ci = floor(cell), cf = fract(cell);
    // pixel footprint on the wall, in cells: from distance and incidence, not
    // screen derivatives (those spike at every crease of the photogrammetry mesh
    // and smear windows into grey halos)
    float cosI = max(abs(dot(nE, -dirE)), 0.25);
    vec2 fw = vec2(dist * pxAngle / cosI) / vec2(bay, floorH);
    vec2 halfWin = office > 0.5 ? vec2(0.38, 0.23) : vec2(0.22, 0.22);
    vec2 cWin = vec2(0.5, 0.56);
    vec2 inW = smoothstep(halfWin + fw, halfWin - fw, abs(cf - cWin));
    float win = inW.x * inW.y;
    // where the facade photo shows its windows, each pane is lit or dark as a whole:
    // its lit state and colour come from the grid cell its centre falls in
    vec3 nh = normalize(vec3(nE.xy, 0.0) + vec3(1e-5, 0.0, 0.0));
    vec2 uH = enuToUv(pE + vec3(-nh.y, nh.x, 0.0) * 0.5) - uv;
    vec2 uV = enuToUv(pE + vec3(0.0, 0.0, 0.5)) - uv;
    // (with the model's windows the rest keep the drawn grid: panes measured from the picture shift as the camera moves)
    #ifdef GLASS_MAP
    bool drawn = glassOn > 0.5;
    #else
    bool drawn = false;
    #endif
    vec4 fr = drawn ? vec4(0.0) : facadeWindowRect(uv, texelSize, uH, uV, max(1.0, frameHeight / 720.0), false);
    if (fr.y > 0.5) {
      vec2 qc = pE.xy + vec2(-nh.y, nh.x) * fr.z + patOff;
      ci = floor(vec2((abs(nE.x) > abs(nE.y) ? qc.y : qc.x) / bay, (hAbs + fr.w) / floorH));
    }
    #ifdef GLASS_MAP
    // The window model's panes: each is lit or dark as a whole, by the cell its middle is in. Where the glass
    // runs on (a band of windows, a glass wall) the drawn grid divides it, that way only.
    float share = 1.0;
    vec2 cg = cell;
    if (known > 0.0) {
      vec4 pn = texture(glassPanes, uv);
      vec2 has = step(0.5, pn.ba / max(gm.g, 1e-4)), to = pn.rg / max(pn.ba, vec2(1e-4)) * has;
      vec2 qc = pE.xy + vec2(-nh.y, nh.x) * to.x + patOff;
      cg = vec2((abs(nE.x) > abs(nE.y) ? qc.y : qc.x) / bay, (hAbs + to.y) / floorH);
      vec2 gap = mix(inW, vec2(1.0), has);
      if (known > 0.5) ci = floor(cg);
      vec2 open = mix(2.0 * halfWin, vec2(1.0), has);
      share = open.x * open.y * glassHere;
      win = mix(win, gap.x * gap.y * smoothstep(0.05, 0.95, glassHere), known);
      fr.y *= 1.0 - known;
    }
    #endif
    // Buildings differ a lot at night: some are lit up, many are mostly dark
    // (offices after hours, garages, curtains drawn). r4² * 2.2 has mean ~0.73
    // and puts ~20% of blocks below a tenth of the occupancy.
    float act = r4 * r4 * 2.2;
    float occ = clamp(occupancy * (office > 0.5 ? 0.6 : 1.0) * act, 0.0, 0.84);
    // pF, the share of floors in use (windowLight), is chosen so the facade still averages occ:
    // pF * 0.8 + (1 - pF) * 0.04 = occ.
    float pF = clamp((occ - 0.04) / 0.76, 0.0, 1.0);
    vec3 lamp = windowLight(ci, blk, office, pF);
    vec3 one = lamp * win;
    // where the facade photo shows its windows, light those instead of the
    // drawn grid (which floor / bay is lit still comes from the grid cells)
    one = mix(one, lamp * fr.x, fr.y);
    float cover = 4.0 * halfWin.x * halfWin.y;
    #ifdef GLASS_MAP
    cover = mix(cover, share, known);
    #endif
    float fpx = max(max(fw.x, fw.y), 1e-3), lodF = max(0.0, log2(fpx * 1.5)), lod0 = floor(lodF);
    vec2 at = cell;
    float whole = 1.0;
    #ifdef GLASS_MAP
    if (known > 0.5) { at = cg; whole = 0.0; }
    #endif
    // from one size to the next, and from drawn windows to points, each changes over at its own distance
    float avg = clamp((fpx - 0.3) / 0.5, 0.0, 1.0);
    vec3 light = one;
    if (avg > 0.0) {
      vec2 cs1 = vec2(exp2(lod0 + 1.0), exp2(lod0));
      float turn = 0.1 + 0.8 * hash2(floor(at / cs1) * 2.17 + blk * 1.7 + lod0), own = 0.1 + 0.8 * hash2(floor(at) * 2.61 + blk * 1.3);
      float t = smoothstep(turn - 0.1, turn + 0.1, lodF - lod0);
      vec3 far = vec3(0.0);
      if (t < 1.0) far += (1.0 - t) * farLight(at, fw, blk, office, pF, cover, lod0, whole);
      if (t > 0.0) far += t * farLight(at, fw, blk, office, pF, cover, lod0 + 1.0, whole);
      light = mix(one, far, smoothstep(own - 0.1, own + 0.1, avg));
    }
    // dark glass / glazed facades show more lit interior than pale masonry
    float glass = mix(1.0, 0.55, smoothstep(0.1, 0.45, lumA) * (1.0 - known));
    L += light * glass * vertical * smoothstep(3.0, 6.0, hG) * builtUp;
  }

  // city light scattered into the haze between the camera and this point
  vec3 inscatter = glowColor * skyGlow * urban * 0.3 * (1.0 - T);
  outputColor.rgb += (L * T + inscatter) * k;
}
`

const _m3 = new Matrix3()
const _camRot = new Matrix3()
const _v = new Vector3()

/**
 * Copies the frame as it is before lighting (the tiles' photo colours, after
 * fallen snow) for the city lights. Leaves the frame untouched.
 */
export class UnlitCopyPass extends Pass {
  readonly target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false })
  private copy = new CopyMaterial()
  constructor() {
    super('UnlitCopyPass')
    this.fullscreenMaterial = this.copy
    this.needsSwap = false
  }
  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.copy.inputBuffer = inputBuffer.texture
    renderer.setRenderTarget(this.target)
    renderer.render(this.scene, this.camera)
  }
  override setSize(width: number, height: number): void { this.target.setSize(width, height) }
  override dispose(): void { super.dispose(); this.target.dispose(); this.copy.dispose() }
}

export class CityLightsEffect extends Effect {
  readonly map = new StreetLightMap()

  constructor() {
    super('CityLightsEffect', frag, {
      blendFunction: BlendFunction.SET,
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, Uniform>([
        ['normalBuffer', new Uniform(null)],
        ['albedoBuffer', new Uniform(null)],
        ['lightMap', new Uniform(null)],
        ['bridgeMap', new Uniform(null)],
        ['waterMap', new Uniform(null)],
        ['projInv', new Uniform(new Matrix4())],
        ['projMat', new Uniform(new Matrix4())],
        ['viewToEnu', new Uniform(new Matrix3())],
        ['camEnu', new Uniform(new Vector3())],
        ['viewToWorld', new Uniform(new Matrix3())],
        ['patOff', new Uniform(new Vector2())],
        ['mapRect', new Uniform(new Vector4(0, 0, MAP_HALF, 0))],
        ['minorRadius', new Uniform(1000)],
        ['groundZ', new Uniform(0)],
        ['groundMap', new Uniform(null)],
        ['groundOn', new Uniform(0)],
        ['urban', new Uniform(0)],
        ['urbanFar', new Uniform(0)],
        ['streetOn', new Uniform(0)],
        ['occupancy', new Uniform(0)],
        ['beta', new Uniform(1e-4)],
        ['cdUnits', new Uniform(1)],
        ['skyGlow', new Uniform(0)],
        ['strength', new Uniform(0)],
        ['glowColor', new Uniform(new Vector3(1, 0.8, 0.6))],
        ['fillColor', new Uniform(new Vector3(1, 0.85, 0.65))],
        ['pxAngle', new Uniform(0.001)],
        ['frameHeight', new Uniform(720)],
        ['glassMap', new Uniform(null)],
        ['glassPanes', new Uniform(null)],
        ['glassOn', new Uniform(0)],
        ['glassReach', new Uniform(0)],
      ]),
    })
  }

  // ground heights under the map, GROUND_N² cells of 2·MAP_HALF/GROUND_N m
  private groundData = new Float32Array(GROUND_N * GROUND_N * 4)
  readonly groundTex = (() => {
    const t = new DataTexture(this.groundData, GROUND_N, GROUND_N, RGBAFormat, FloatType)
    t.minFilter = LinearFilter; t.magFilter = LinearFilter
    return t
  })()
  /** the windows found by the window model (src/glass/glassMarks.ts), or none */
  useGlass(g: { map: Texture; panes: Texture; reach: number } | null): void {
    if ((g != null) !== this.defines.has('GLASS_MAP')) {
      if (g != null) this.defines.set('GLASS_MAP', '1'); else this.defines.delete('GLASS_MAP')
      this.setChanged()
    }
    this.set('glassMap', g?.map ?? null); this.set('glassPanes', g?.panes ?? null); this.set('glassOn', g != null ? 1 : 0); this.set('glassReach', g?.reach ?? 0)
  }

  private groundKey = ''
  private groundMoves = 0
  private groundFrame = 0
  private groundSeeded = false
  private urbanFar = 0

  /**
   * Lowest sampled road surface per cell (bridges excluded), holes filled from
   * their neighbours. Rebuilt only when more of the network has been sampled,
   * so it is fixed in the world and never follows the camera.
   */
  private updateGround(net: Network, version: number, fallbackZ: number): boolean {
    let sampled = 0
    for (const r of net.roads) sampled += r.sampled
    // re-measured heights count too, but not in the middle of an export: the lights must not shift during a shot
    if (!runtime.exportMode || runtime.groundSnap) this.groundMoves = groundStatus.moves ?? 0
    const key = `${version}:${sampled}:${this.groundMoves}`
    if (key === this.groundKey) return true
    if (sampled === 0) return false
    const fresh = !this.groundKey.startsWith(`${version}:`) || this.groundTarget == null
    this.groundKey = key
    const N = GROUND_N, cell = (2 * MAP_HALF) / N
    const g = new Float32Array(N * N).fill(Infinity)
    for (const r of net.roads) {
      if (r.sampled === 0) continue
      for (let i = 0; i < r.x.length; i++) {
        const h = r.h[i]
        if (!Number.isFinite(h) || r.elev[i] === 1) continue
        const cx = Math.floor((r.x[i] + MAP_HALF) / cell), cy = Math.floor((r.y[i] + MAP_HALF) / cell)
        if (cx < 0 || cy < 0 || cx >= N || cy >= N) continue
        // ellipsoidal height -> the map's ENU z (Earth curvature drop)
        const z = h - (r.x[i] * r.x[i] + r.y[i] * r.y[i]) / (2 * 6371000)
        const k = cy * N + cx
        if (z < g[k]) g[k] = z
      }
    }
    // fill holes by growing known cells outward
    let known = 0
    for (let k = 0; k < N * N; k++) if (Number.isFinite(g[k])) known++
    if (known === 0) { g.fill(fallbackZ) } else {
      for (let pass = 0; pass < N && known < N * N; pass++) {
        const src = g.slice()
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
          const k = y * N + x
          if (Number.isFinite(src[k])) continue
          let s = 0, c = 0
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy
            if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue
            const v = src[yy * N + xx]
            if (Number.isFinite(v)) { s += v; c++ }
          }
          if (c > 0) { g[k] = s / c; known++ }
        }
      }
    }
    this.groundTarget = g
    // first map for this network: take it at once; refinements ease in (easeGround)
    if (fresh) {
      for (let k = 0; k < N * N; k++) this.groundData[k * 4] = g[k]
      this.groundTex.needsUpdate = true
    }
    return true
  }

  private groundTarget: Float32Array | null = null
  /** Move the ground grid toward its latest rebuild over ~1 s, so refined heights never snap. */
  private easeGround(): void {
    const g = this.groundTarget
    if (g == null) return
    let moved = false
    for (let k = 0; k < g.length; k++) {
      const cur = this.groundData[k * 4], d = g[k] - cur
      if (d === 0) continue
      this.groundData[k * 4] = runtime.groundSnap || Math.abs(d) < 0.05 ? g[k] : cur + d * 0.06
      moved = true
    }
    if (moved) this.groundTex.needsUpdate = true
  }

  private height = 1
  override setSize(width: number, height: number): void { super.setSize(width, height); this.height = height }

  private u<T>(name: string): T { return this.uniforms.get(name)!.value as T }
  private set(name: string, v: unknown): void { this.uniforms.get(name)!.value = v }

  /**
   * Per-frame update. `enuToWorld` is the ENU frame of the street map (its
   * origin = the road network's anchor); without a network the camera's own
   * ENU frame is used and the map is off.
   */
  sync(o: {
    renderer: WebGLRenderer; camera: { matrixWorld: Matrix4; projectionMatrix: Matrix4; projectionMatrixInverse: Matrix4; position: Vector3 }
    cameraEnu: Matrix4; normalBuffer: Texture | null; albedoBuffer: Texture | null; agl: number; urban: number; strength: number
    sunElevationDeg: number; hourLocal: number; visibilityM: number; cdUnits: number; seed: number
  }): void {
    let net = cityNet.active ? cityNet.net : null
    if (net != null) {
      // a network left behind somewhere else (the new area is still loading)
      // must not light this one
      _v.setFromMatrixPosition(cityNet.enuToWorld)
      if (_v.distanceTo(o.camera.position) > MAP_HALF + 2000) net = null
    }
    const hasMap = net != null
    if (net != null && this.map.version !== cityNet.version) {
      const ug = urbanGrid(net)
      for (let k = 0; k < GROUND_N * GROUND_N; k++) this.groundData[k * 4 + 1] = ug.grid[k]
      this.groundTex.needsUpdate = true
      this.urbanFar = ug.far
      this.map.build(o.renderer, net, o.seed, ug.at)
      this.map.version = cityNet.version
    }
    this.set('urbanFar', this.urbanFar)
    const enu = hasMap ? cityNet.enuToWorld : o.cameraEnu
    // world -> ENU (rotation transpose; origin from the matrix translation)
    _m3.setFromMatrix4(enu).transpose()
    const camRot = _camRot.setFromMatrix4(o.camera.matrixWorld)
    this.u<Matrix3>('viewToEnu').copy(_m3).multiply(camRot)
    this.u<Matrix3>('viewToWorld').copy(camRot)
    _v.setFromMatrixPosition(enu)
    const ce = this.u<Vector3>('camEnu').copy(o.camera.position).sub(_v).applyMatrix3(_m3)
    // fallback only (no sampled roads yet): the ground under the camera, held
    // until it changes by more than a storey so it doesn't follow every roof
    const gNow = ce.z - Math.max(0, o.agl)
    if (Math.abs(gNow - this.u<number>('groundZ')) > 25 || !this.groundSeeded) { this.set('groundZ', gNow); this.groundSeeded = true }
    let groundOn = false
    if (net != null) {
      if (this.groundFrame++ % (runtime.groundSnap ? 6 : 30) === 0 || this.groundKey === '') groundOn = this.updateGround(net, cityNet.version, this.u<number>('groundZ'))
      else groundOn = this.groundKey.startsWith(`${cityNet.version}:`)
    }
    if (groundOn) this.easeGround()
    this.set('groundOn', groundOn ? 1 : 0)
    this.set('groundMap', this.groundTex)
    this.u<Matrix4>('projInv').copy(o.camera.projectionMatrixInverse)
    this.u<Matrix4>('projMat').copy(o.camera.projectionMatrix)
    // projection[5] = 1 / tan(fov/2): one pixel spans 2·tan(fov/2) / height
    this.set('pxAngle', 2 / (o.camera.projectionMatrix.elements[5] * Math.max(1, this.height)))
    this.set('frameHeight', Math.max(1, this.height))
    if (net != null) {
      // (the old camera-position-mod-65536 anchor wrapped as the camera crossed
      // those boundaries, and every window jumped)
      const lonRef = Math.floor(net.lon0 * 10) / 10, latRef = Math.floor(net.lat0 * 10) / 10
      this.u<Vector2>('patOff').set((net.lon0 - lonRef) * DEG_R * 6378137 * Math.cos(latRef * DEG_R), (net.lat0 - latRef) * DEG_R * 6378137)
    }
    const wl = hasMap ? waterLevel(net, cityNet.enuToWorld) : null
    this.u<Vector4>('mapRect').set(wl?.[0] ?? 0, wl?.[1] ?? 0, MAP_HALF, hasMap ? 1 : 0)
    this.set('lightMap', this.map.target.texture)
    this.set('bridgeMap', this.map.bridgeMap.texture)
    this.set('waterMap', this.map.waterMap.texture)
    this.set('normalBuffer', o.normalBuffer)
    this.set('albedoBuffer', o.albedoBuffer)
    // no road network yet (still loading, or offline): no city lights rather
    // than guessed ones
    // regional density for the sky glow: the dense end of the area, not its centre
    this.set('urban', hasMap ? Math.max(o.urban, this.urbanFar) : 0)
    this.set('strength', o.normalBuffer == null || o.albedoBuffer == null ? 0 : o.strength)
    // street lights switch on around sunset (photocells at ~10–50 lux)
    this.set('streetOn', Math.min(1, Math.max(0, (1.5 - o.sunElevationDeg) / 3)))
    // fraction of windows lit through the night
    const h = ((o.hourLocal % 24) + 24) % 24
    // (night aerials of downtowns show a quarter or less of windows lit)
    const evening = h >= 17 || h < 1 ? 0.25 : h < 5 ? 0.1 + 0.08 * Math.max(0, 1 - h) : h < 8 ? 0.2 : 0.25
    this.set('occupancy', evening)
    this.set('beta', 3.912 / Math.max(300, o.visibilityM))
    this.set('cdUnits', o.cdUnits)
    // horizon sky glow over a big city: ~0.05–0.2 cd/m² (cf. light-pollution
    // measurements of 16–18 mag/arcsec² at city centres)
    const night = Math.min(1, Math.max(0, (2 - o.sunElevationDeg) / 10))
    this.set('skyGlow', 0.12 * night)
    this.u<Vector3>('glowColor').set(1.0, 0.78, 0.55)
    this.u<Vector3>('fillColor').set(1.0, 0.82, 0.6)
  }

  override dispose(): void { super.dispose(); this.map.dispose(); this.groundTex.dispose() }
}
