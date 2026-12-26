// Ground traffic: road vehicles, metro / light rail / trams, commuter and
// long-distance freight trains, on the real road and rail network.
//
// The network comes from OpenStreetMap (Overpass API) for the area around the
// shot. Ways are stitched into long continuous "chains" (straightest
// continuation through each junction) so vehicles drive kilometres instead of
// popping at every OSM way split. Everything a vehicle does is a pure function
// of (network, seed, time): scrubbing, motion-blur sub-frames and exports are
// reproducible, and no state is integrated frame to frame.
//
// It is not a timetable simulation: densities are sliders, headways and flow
// come from them, not from real schedules.

import { drivesOnLeft } from '../lib/drivingSide'
import { hash } from './traffic'
import { seaEdges, type CoastWay } from '../lib/coastSea'
import { readStored, storedNames, writeStored } from '../lib/osmStore'

export const R_EARTH = 6378137
const DEG = Math.PI / 180

export type RoadClass = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'residential' | 'link'
export type RailKind = 'main' | 'metro' | 'light' | 'tram'

export interface Path {
  id: number
  x: Float32Array // local metres east of the anchor
  y: Float32Array // local metres north
  cum: Float32Array // arc length at each vertex
  len: number
  elev: Uint8Array // 1 = on a bridge / viaduct
  node: Float64Array // the map's own number of this vertex (0: one put in between): roads meet where they share it
  raw: Float32Array // ray-sampled surface heights (ellipsoidal m), NaN = not sampled yet
  levels: Map<number, number[]> // where the ray met several surfaces: all of them, from below
  gap: Uint8Array // 1 = nothing to measure here (inside a short tunnel or passage, or no map): the height comes from its neighbours
  known: Uint8Array // 1 = `h` can be relied on
  h: Float32Array // filtered heights vehicles actually use
  sun: Float32Array // 1 = direct sun reaches this vertex, 0 = in a building's shadow
  sky: Float32Array // how much of the sky's light reaches this vertex (0..1), evened out along the road
  skyRaw: Float32Array // the same as measured, NaN = not yet
  sampled: number // vertices with a raw height
  minX: number; minY: number; maxX: number; maxY: number
}

export interface Lane {
  dir: 1 | -1 // travel along (+1) or against (-1) the path's vertex order
  offset: number // metres to the right of the travel direction
  speed: number // m/s free flow
  loop: number // path length + off-map run
  off: Float32Array // car positions at τ = 0 (m along the loop)
  type: Uint8Array // vehicle type index
  col: Uint8Array // paint index
  pres: Float32Array // presence threshold (density slider reveals cars below it)
  amp: number; omega: number; phase: number // stop-and-go modulation
}

export interface Road extends Path {
  cls: RoadClass
  lanes: Lane[]
  weight: number // class density weight
  /** OSM lit=*: street lighting present (true), absent (false), or not mapped */
  lit?: boolean
}

export interface Rail extends Path {
  kind: RailKind
  stations: number[] // arc positions of stops (in vertex order)
  passenger: boolean
  dir: 1 | -1
  /** mostly electrified (OSM electrified=*): in the Americas these run as bilevel EMUs (Metra Electric, South Shore) */
  electric: boolean
  /** line speed from OSM maxspeed (m/s, length-weighted), if tagged */
  vmax?: number
  /** OSM railway:traffic_mode=mixed: freight runs in the gaps between passenger trains */
  mixed: boolean
  /** junctions out of this chain, by position along the travel direction */
  links: RailLink[]
  /** nothing runs into this chain: its trains start here (others only carry trains passing through) */
  source: boolean
}

/**
 * Where a train can go on from one rail chain to another: at the chain's far
 * end, or a diverging branch partway along it. Positions are arc lengths in
 * the travel direction (0 = where trains enter the chain).
 */
export interface RailLink { uFrom: number; to: Rail; uTo: number; end: boolean; /** straightness, cos of the turn */ w: number }

/** One train's way through the network: consecutive stretches of rail chains. */
export interface RailRoute { segs: { r: Rail; u0: number; u1: number; off: number }[]; len: number; stops: number[] }

export interface Network {
  lon0: number; lat0: number
  roads: Road[]
  rails: Rail[]
  leftHand: boolean
  americas: boolean
  stats: { roadKm: number; railKm: number; stations: number }
  /**
   * Mapped water areas (rivers, docks, ponds) as edges of closed rings, local
   * metres: [x0, y0, x1, y1, ...]. Filled even-odd, so rings need no assembly
   * or orientation. The photographed water isn't always blue (the Thames is
   * brown), so colour alone can't find it.
   */
  /** sea: filled in from OSM coastlines (lib/coastSea), which map the sea only as lines */
  water: { river: Float32Array; still: Float32Array; harbour: Float32Array; sea?: Float32Array }
  /** the sea is near (an OSM coastline): open water that isn't mapped as an area is ocean, not a big lake */
  coast: boolean
}

export type WaterKind = 'river' | 'still' | 'harbour'
/** what kind of water an OSM water area is, which sets how its surface moves */
function waterKind(t: Record<string, string>): WaterKind {
  const w = t.water ?? ''
  if (t.waterway === 'riverbank' || /^(river|canal|oxbow|stream|rapids|ditch|drain)$/.test(w)) return 'river'
  if (/^(harbour|dock|lagoon|bay|marina)$/.test(w) || t.leisure === 'marina') return 'harbour'
  return 'still' // lakes, ponds, reservoirs, basins, fountains, moats
}

// --- road vehicles ------------------------------------------------------------------
export interface VehicleType { id: string; len: number; width: number }
export const VEHICLES: VehicleType[] = [
  { id: 'sedan', len: 4.7, width: 1.85 },
  { id: 'suv', len: 4.9, width: 1.95 },
  { id: 'hatch', len: 4.1, width: 1.78 },
  { id: 'pickup', len: 5.8, width: 2.0 },
  { id: 'van', len: 5.4, width: 2.0 },
  { id: 'boxtruck', len: 8.0, width: 2.45 },
  { id: 'semi', len: 21, width: 2.55 },
  { id: 'bus', len: 12.2, width: 2.55 },
]
const VI = Object.fromEntries(VEHICLES.map((v, i) => [v.id, i])) as Record<string, number>

// Real-world paint shares (approx. global production mix)
export const PAINTS: { w: number; c: [number, number, number] }[] = [
  { w: 25, c: [0.72, 0.72, 0.7] }, // white
  { w: 20, c: [0.025, 0.025, 0.028] }, // black
  { w: 17, c: [0.13, 0.135, 0.14] }, // grey
  { w: 11, c: [0.38, 0.39, 0.4] }, // silver
  { w: 9, c: [0.025, 0.06, 0.2] }, // blue
  { w: 8, c: [0.38, 0.025, 0.02] }, // red
  { w: 3, c: [0.2, 0.15, 0.1] }, // brown / beige
  { w: 2, c: [0.03, 0.12, 0.05] }, // green
  { w: 1.5, c: [0.6, 0.42, 0.02] }, // yellow / taxi
  { w: 1, c: [0.55, 0.2, 0.02] }, // orange
]
const PAINT_SUM = PAINTS.reduce((a, p) => a + p.w, 0)
function pickPaint(r: number): number {
  let x = r * PAINT_SUM
  for (let i = 0; i < PAINTS.length; i++) { x -= PAINTS[i].w; if (x <= 0) return i }
  return 0
}

const CLASS_SPEED: Record<RoadClass, number> = { motorway: 29, trunk: 22, primary: 15, secondary: 13.5, tertiary: 12, residential: 8.5, link: 13 }
const CLASS_LANES: Record<RoadClass, number> = { motorway: 3, trunk: 2, primary: 2, secondary: 1, tertiary: 1, residential: 1, link: 1 }
const CLASS_WEIGHT: Record<RoadClass, number> = { motorway: 1, trunk: 0.9, primary: 0.75, secondary: 0.55, tertiary: 0.4, residential: 0.12, link: 0.45 }

function pickVehicle(cls: RoadClass, r: number): number {
  const heavy = cls === 'motorway' || cls === 'trunk'
  if (heavy) {
    if (r < 0.11) return VI.semi
    if (r < 0.14) return VI.boxtruck
    if (r < 0.2) return VI.van
    if (r < 0.31) return VI.pickup
  } else {
    if (cls !== 'residential' && r < 0.03) return VI.bus
    if (r < 0.045) return VI.boxtruck
    if (r < 0.1) return VI.van
    if (r < 0.2) return VI.pickup
  }
  const q = hash(r * 977)
  return q < 0.45 ? VI.sedan : q < 0.82 ? VI.suv : VI.hatch
}

// --- rail consists ------------------------------------------------------------------
export interface RailCarType { id: string; len: number }
export const RAILCARS: RailCarType[] = [
  { id: 'usLoco', len: 22.3 },
  { id: 'boxcar', len: 18.0 },
  { id: 'hopper', len: 18.3 },
  { id: 'coal', len: 16.2 },
  { id: 'tank', len: 18.6 },
  { id: 'stack', len: 21.6 },
  { id: 'autorack', len: 27.4 },
  { id: 'cmLoco', len: 20.5 },
  { id: 'bilevel', len: 25.9 },
  { id: 'metro', len: 14.7 },
  { id: 'lrv', len: 28.0 },
  { id: 'tram', len: 31.0 },
  { id: 'euLoco', len: 19.0 },
  { id: 'euWagon', len: 20.0 },
  { id: 'euTank', len: 16.5 },
  { id: 'emu', len: 25.0 },
]
const RC = Object.fromEntries(RAILCARS.map((v, i) => [v.id, i])) as Record<string, number>
const COUPLER = 0.9

export interface Consist { cars: Uint8Array; colors: Float32Array; flip: Uint8Array; len: number; speed: number; lights: 'freight' | 'passenger' }

const LOCO_LIVERIES: [number, number, number][] = [
  [0.55, 0.18, 0.02], // orange
  [0.55, 0.45, 0.03], // yellow
  [0.04, 0.07, 0.18], // dark blue
  [0.03, 0.03, 0.03], // black
  [0.4, 0.03, 0.02], // red
  [0.18, 0.2, 0.22], // grey
]
const FREIGHT_COLS: Record<string, [number, number, number][]> = {
  boxcar: [[0.2, 0.06, 0.03], [0.12, 0.1, 0.08], [0.03, 0.08, 0.15], [0.35, 0.3, 0.06], [0.08, 0.12, 0.06]],
  hopper: [[0.3, 0.3, 0.28], [0.2, 0.08, 0.04], [0.05, 0.06, 0.12], [0.4, 0.38, 0.32]],
  coal: [[0.06, 0.05, 0.05], [0.2, 0.08, 0.04], [0.28, 0.28, 0.27]],
  tank: [[0.03, 0.03, 0.03], [0.04, 0.04, 0.04], [0.45, 0.45, 0.43], [0.2, 0.05, 0.03]],
  stack: [[0.5, 0.06, 0.03], [0.04, 0.1, 0.28], [0.5, 0.5, 0.48], [0.05, 0.25, 0.08], [0.5, 0.25, 0.02], [0.3, 0.3, 0.3], [0.6, 0.45, 0.04]],
  autorack: [[0.4, 0.4, 0.4], [0.2, 0.06, 0.03]],
  euWagon: [[0.25, 0.08, 0.03], [0.05, 0.1, 0.25], [0.4, 0.4, 0.38], [0.45, 0.06, 0.03]],
  euTank: [[0.3, 0.3, 0.3], [0.04, 0.04, 0.04]],
}

function consist(rail: Rail, k: number, americas: boolean, seed: number, asFreight = false): Consist {
  const cars: number[] = [], cols: number[] = [], flip: number[] = []
  const r = (i: number): number => hash(seed, rail.id, k, i)
  const add = (type: number, c: [number, number, number], f = 0): void => { cars.push(type); cols.push(c[0], c[1], c[2]); flip.push(f) }
  const pick = <T,>(a: T[], x: number): T => a[Math.floor(x * a.length) % a.length]
  let speed = 15
  let lights: Consist['lights'] = 'passenger'
  const stainless: [number, number, number] = [0.66, 0.67, 0.69]
  if (rail.kind === 'metro') {
    const m = 2 * (2 + Math.floor(r(1) * 3)) // 4..8
    for (let i = 0; i < m; i++) add(RC.metro, stainless, i % 2)
    speed = 20
  } else if (rail.kind === 'light') {
    const m = 1 + Math.floor(r(1) * 3)
    for (let i = 0; i < m; i++) add(RC.lrv, pick([[0.55, 0.55, 0.53], [0.5, 0.06, 0.04], [0.04, 0.1, 0.3]], r(2)), i % 2)
    speed = 17
  } else if (rail.kind === 'tram') {
    add(RC.tram, pick([[0.6, 0.6, 0.58], [0.55, 0.4, 0.03], [0.45, 0.05, 0.04], [0.05, 0.25, 0.1]], r(2)))
    speed = 11
  } else if (rail.passenger && !asFreight) {
    if (americas && rail.electric) {
      // electric bilevel multiple units (Metra Electric Highliners, South Shore): no locomotive
      const m = 2 * (2 + Math.floor(r(1) * 3))
      for (let i = 0; i < m; i++) add(RC.bilevel, stainless, i === m - 1 ? 1 : 0)
    } else if (americas) {
      const m = 4 + Math.floor(r(1) * 5)
      const pushPull = r(3) < 0.5
      if (!pushPull) add(RC.cmLoco, pick(LOCO_LIVERIES, r(4)))
      for (let i = 0; i < m; i++) add(RC.bilevel, stainless)
      if (pushPull) add(RC.cmLoco, pick(LOCO_LIVERIES, r(4)), 1)
    } else {
      const m = 3 + Math.floor(r(1) * 6)
      const livery = pick([[0.55, 0.55, 0.53], [0.45, 0.05, 0.03], [0.55, 0.45, 0.03], [0.05, 0.12, 0.3]] as [number, number, number][], r(2))
      for (let i = 0; i < m; i++) add(RC.emu, livery, i === m - 1 ? 1 : 0)
    }
    speed = americas ? 30 : 33
    // line speed where mapped (approaches into downtown terminals are slow)
    if (rail.vmax != null) speed = Math.max(8, Math.min(speed, rail.vmax * 0.95))
  } else {
    lights = 'freight'
    if (americas) {
      // North American freight: 2-4 units up front, 50-120 cars, sometimes a rear DPU
      const units = 2 + Math.floor(r(1) * 3)
      const livery = pick(LOCO_LIVERIES, r(2))
      for (let i = 0; i < units; i++) add(RC.usLoco, r(10 + i) < 0.15 ? pick(LOCO_LIVERIES, r(20 + i)) : livery, i > 0 && r(30 + i) < 0.3 ? 1 : 0)
      const kind = r(3)
      const m = 50 + Math.floor(r(4) * 70)
      for (let i = 0; i < m; i++) {
        const q = r(100 + i)
        let t: string
        if (kind < 0.35) t = 'stack' // intermodal
        else if (kind < 0.5) t = 'coal' // unit coal
        else if (kind < 0.6) t = 'tank' // unit oil
        else if (kind < 0.7) t = 'hopper' // unit grain
        else t = q < 0.3 ? 'boxcar' : q < 0.5 ? 'tank' : q < 0.7 ? 'hopper' : q < 0.8 ? 'autorack' : q < 0.9 ? 'coal' : 'stack' // manifest
        add(RC[t], pick(FREIGHT_COLS[t], r(500 + i)))
      }
      if (r(5) < 0.35) add(RC.usLoco, livery, 1)
      speed = 12 + r(6) * 10
    } else {
      const units = 1 + (r(1) < 0.25 ? 1 : 0)
      const livery = pick(LOCO_LIVERIES, r(2))
      for (let i = 0; i < units; i++) add(RC.euLoco, livery)
      const m = 18 + Math.floor(r(4) * 20)
      const unit = r(3) < 0.4
      for (let i = 0; i < m; i++) {
        const t = (unit ? r(3) < 0.2 : r(100 + i) < 0.3) ? 'euTank' : 'euWagon'
        add(RC[t], pick(FREIGHT_COLS[t], r(500 + i)))
      }
      speed = 18 + r(6) * 8
    }
  }
  let len = 0
  for (const c of cars) len += RAILCARS[c].len + COUPLER
  return { cars: Uint8Array.from(cars), colors: Float32Array.from(cols), flip: Uint8Array.from(flip), len, speed, lights }
}

// --- motion profile with station stops ---------------------------------------------
interface Phase { t0: number; s0: number; v0: number; a: number; dur: number }
export interface Profile { phases: Phase[]; vEnd: number; tEnd: number; sEnd: number; vStart: number }

const ACC = 0.9 // m/s², service acceleration / braking
function buildProfile(stops: number[], vmax: number, dwell: number): Profile {
  const ph: Phase[] = []
  let t = 0, s = 0, v = vmax
  const push = (a: number, dur: number): void => {
    if (dur <= 0) return
    ph.push({ t0: t, s0: s, v0: v, a, dur })
    s += v * dur + 0.5 * a * dur * dur
    v = Math.max(0, v + a * dur)
    t += dur
  }
  for (const sp of stops) {
    const D = sp - s
    if (D <= 1) continue
    // v → vPeak → 0 over D, with vPeak ≤ vmax
    const vPeak = Math.min(vmax, Math.sqrt(ACC * D + v * v / 2))
    const dUp = Math.max(0, (vPeak * vPeak - v * v) / (2 * ACC))
    const dDown = (vPeak * vPeak) / (2 * ACC)
    if (dDown > D) { // too close to brake normally: brake harder
      push(-(v * v) / (2 * D), v / ((v * v) / (2 * D)))
    } else {
      push(ACC, (vPeak - v) / ACC)
      push(0, (D - dUp - dDown) / Math.max(vPeak, 0.1))
      push(-ACC, vPeak / ACC)
    }
    s = sp; v = 0
    push(0, dwell)
  }
  push(ACC, (vmax - v) / ACC)
  return { phases: ph, vEnd: vmax, tEnd: t, sEnd: s, vStart: vmax }
}

function evalProfile(p: Profile, tau: number): { s: number; v: number; a: number } {
  if (tau < 0) return { s: p.vStart * tau, v: p.vStart, a: 0 }
  for (const q of p.phases) {
    if (tau < q.t0 + q.dur) {
      const d = tau - q.t0
      return { s: q.s0 + q.v0 * d + 0.5 * q.a * d * d, v: q.v0 + q.a * d, a: q.a }
    }
  }
  return { s: p.sEnd + p.vEnd * (tau - p.tEnd), v: p.vEnd, a: 0 }
}
function profileTimeAt(p: Profile, s: number): number {
  if (s <= p.sEnd) {
    // bisection (monotone)
    let lo = 0, hi = p.tEnd
    for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (evalProfile(p, m).s < s) lo = m; else hi = m }
    return hi
  }
  return p.tEnd + (s - p.sEnd) / p.vEnd
}

// --- path geometry --------------------------------------------------------------------
/** Position along a path at arc a (clamped), with lateral offset to the right of `dir`. */
export function pathPoint(p: Path, a: number, dir: number, lateral: number, out: { x: number; y: number; z: number; sun?: number; sky?: number }): boolean {
  const n = p.x.length
  if (a <= 0) a = 0
  if (a >= p.len) a = p.len - 1e-3
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p.cum[m] <= a) lo = m; else hi = m }
  const seg = p.cum[hi] - p.cum[lo]
  const f = seg > 1e-6 ? (a - p.cum[lo]) / seg : 0
  const dx = p.x[hi] - p.x[lo], dy = p.y[hi] - p.y[lo]
  const L = Math.hypot(dx, dy) || 1
  // right of the travel direction (dir · tangent): (ty, -tx)
  const tx = (dx / L) * dir, ty = (dy / L) * dir
  out.x = p.x[lo] + dx * f + ty * lateral
  out.y = p.y[lo] + dy * f - tx * lateral
  out.z = p.h[lo] + (p.h[hi] - p.h[lo]) * f
  out.sun = p.sun[lo] + (p.sun[hi] - p.sun[lo]) * f
  out.sky = p.sky[lo] + (p.sky[hi] - p.sky[lo]) * f
  return p.known[lo] === 1 && p.known[hi] === 1
}

/** the longest stretch without a measured height that is bridged (m), and the longest passage under something cars are followed through */
const GAP_MAX = 330, PASSAGE_MAX = 250

/** `under`: for each stretch between two points, whether it runs under something */
function makePath(id: number, pts: number[][], elev: number[], under: number[], nodes: number[], maxSeg: number): Path {
  const xs: number[] = [], ys: number[] = [], es: number[] = [], ns: number[] = [], gs: number[] = []
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]
      const d = Math.hypot(x1 - x0, y1 - y0)
      // (the last one has to stay: another road may go on from there)
      if (d < 0.5) { if (i === pts.length - 1) ns[ns.length - 1] = nodes[i]; continue }
      const k = Math.ceil(d / maxSeg)
      for (let j = 1; j < k; j++) { xs.push(x0 + (x1 - x0) * j / k); ys.push(y0 + (y1 - y0) * j / k); es.push(elev[i] & elev[i - 1]); ns.push(0); gs.push(under[i - 1]) }
    }
    xs.push(pts[i][0]); ys.push(pts[i][1]); es.push(elev[i]); ns.push(nodes[i]); gs.push(i > 0 && i < pts.length - 1 ? under[i - 1] & under[i] : 0)
  }
  const n = xs.length
  const cum = new Float32Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1])
  const raw = new Float32Array(n).fill(NaN)
  return {
    id, x: Float32Array.from(xs), y: Float32Array.from(ys), cum, len: cum[n - 1], elev: Uint8Array.from(es), node: Float64Array.from(ns), raw, levels: new Map(), gap: Uint8Array.from(gs), known: new Uint8Array(n), h: new Float32Array(n), sun: new Float32Array(n).fill(1), sky: new Float32Array(n).fill(0.75), skyRaw: new Float32Array(n).fill(NaN), sampled: 0,
    minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys),
  }
}

/** Keeps every surface over a road point (m, any order). Returns the one to go by until the road as a whole is looked at: a bridge's top one, else the lowest. */
export function setLevels(p: Path, i: number, hs: number[]): number {
  const up = [...hs].sort((a, b) => a - b).filter((h, k, l) => k === 0 || h - l[k - 1] > 0.7)
  if (up.length > 1) p.levels.set(i, up); else p.levels.delete(i)
  return p.elev[i] === 1 ? up[up.length - 1] : up[0]
}

/**
 * Which of the surfaces over each point is the road. A bridge is usually the top one and a street the lowest, but
 * trusses, portals and elevated railways stand over bridges, and the last metres before a bridge often have another
 * road or the bank below them. So the road's course decides: a step up or down costs more than an unusual level.
 */
function roadLevels(p: Path, grade: number): Float32Array {
  const out = Float32Array.from(p.raw)
  // through a crack in the map a ray lands hundreds of metres below: no road is that far from the road around it
  const near: number[] = []
  for (let i = 0; i < p.x.length; i++) {
    if (Number.isNaN(p.raw[i])) continue
    near.length = 0
    for (let j = Math.max(0, i - 6); j <= Math.min(p.x.length - 1, i + 6); j++) if (!Number.isNaN(p.raw[j])) near.push(p.raw[j])
    near.sort((a, b) => a - b)
    if (Math.abs(p.raw[i] - near[near.length >> 1]) > 60) out[i] = NaN
  }
  if (p.levels.size === 0) return out
  const at: { i: number; hs: number[]; cost: number[]; from: number[] }[] = []
  for (let i = 0; i < p.x.length; i++) {
    if (Number.isNaN(out[i])) continue
    const hs = p.levels.get(i) ?? [p.raw[i]], usual = p.elev[i] === 1 ? hs.length - 1 : 0
    const cost = hs.map((_, k) => (k === usual ? 0 : p.elev[i] === 1 ? 0.8 : 0.6)), from = hs.map(() => 0)
    const last = at[at.length - 1]
    if (last != null) {
      const free = (p.cum[i] - p.cum[last.i]) * grade + 0.5
      hs.forEach((h, k) => {
        let best = Infinity
        last.hs.forEach((g, q) => { const c = last.cost[q] + Math.max(0, Math.abs(h - g) - free); if (c < best) { best = c; from[k] = q } })
        cost[k] += best
      })
    }
    at.push({ i, hs, cost, from })
  }
  let k = -1
  for (let n = at.length - 1; n >= 0; n--) {
    const a = at[n]
    if (k < 0) k = a.cost.indexOf(Math.min(...a.cost))
    out[a.i] = a.hs[k]
    k = a.from[k]
  }
  return out
}

/**
 * Recompute filtered heights from ray samples. Ground paths take a "cone"
 * lower envelope (raw_j + |Δs|·grade) so trees, parked trucks or an overpass
 * the ray hit are rejected while real grades are kept; viaduct sections use a
 * plain median (the ray hits the deck, which is what we want).
 */
export function filterHeights(p: Path, grade: number, fallback: number): void {
  const n = p.x.length
  const W = 6
  const raw = roadLevels(p, grade)
  for (let i = 0; i < n; i++) {
    let best = Infinity
    if (p.elev[i]) {
      const vals: number[] = []
      for (let j = Math.max(0, i - 1); j <= Math.min(n - 1, i + 1); j++) if (p.elev[j] && !Number.isNaN(raw[j])) vals.push(raw[j])
      if (vals.length > 0) { vals.sort((a, b) => a - b); best = vals[vals.length >> 1] }
    } else {
      for (let j = Math.max(0, i - W); j <= Math.min(n - 1, i + W); j++) {
        if (p.elev[j] || Number.isNaN(raw[j])) continue
        const v = raw[j] + Math.abs(p.cum[j] - p.cum[i]) * grade
        if (v < best) best = v
      }
    }
    p.h[i] = best
    p.known[i] = Number.isNaN(raw[i]) ? 0 : 1
  }
  // where there is nothing to measure (inside a passage, or a gap in the map) the road runs straight on to its next measured point
  for (let i = 1; i < n; i++) {
    const open = (k: number): boolean => p.known[k] === 0 && (p.gap[k] === 1 || !Number.isNaN(p.raw[k]))
    if (!open(i) || p.known[i - 1] === 0) continue
    let j = i
    while (j < n && open(j)) j++
    if (j < n && p.known[j] === 1 && p.cum[j] - p.cum[i - 1] < GAP_MAX) {
      for (let k = i; k < j; k++) { p.h[k] = p.h[i - 1] + (p.h[j] - p.h[i - 1]) * (p.cum[k] - p.cum[i - 1]) / (p.cum[j] - p.cum[i - 1]); p.known[k] = 1 }
    }
    i = j
  }
  // fill the rest from the nearest filtered value, else the fallback ground level
  let last = NaN
  for (let i = 0; i < n; i++) { if (Number.isFinite(p.h[i])) last = p.h[i]; else if (!Number.isNaN(last)) p.h[i] = last }
  last = NaN
  for (let i = n - 1; i >= 0; i--) { if (Number.isFinite(p.h[i])) last = p.h[i]; else p.h[i] = Number.isNaN(last) ? fallback : last }
  // light smoothing so vehicles don't step (where a bridge meets the street too, unless one of the two is far off)
  const tmp = Float32Array.from(p.h)
  for (let i = 1; i < n - 1; i++) {
    if ((p.elev[i] !== p.elev[i - 1] || p.elev[i] !== p.elev[i + 1]) && Math.abs(tmp[i + 1] - tmp[i - 1]) > 3) continue
    p.h[i] = (tmp[i - 1] + 2 * tmp[i] + tmp[i + 1]) / 4
  }
}

// --- OSM fetch + network build -------------------------------------------------------
export interface OsmWay { type: 'way'; id: number; nodes: number[]; geometry: { lat: number; lon: number }[]; tags?: Record<string, string> }
interface OsmNode { type: 'node'; id: number; lat: number; lon: number; tags?: Record<string, string> }
interface OsmRelation { type: 'relation'; id: number; members?: { type: string; ref: number; role: string; geometry?: ({ lat: number; lon: number } | null)[] }[]; tags?: Record<string, string> }
export type OsmEl = OsmWay | OsmNode | OsmRelation

// Public Overpass servers, tried in this order (a server that is resting goes last): those whose
// owners allow any project (wiki.openstreetmap.org/wiki/Overpass_API, read 2026-12-25). Not
// overpass-api.de: that one is for the OpenStreetMap community, not for apps, and bans them.
// (overpass.kumi.systems is private.coffee's old name.)
const ENDPOINTS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter', // VK's older address
]
/** per server: don't ask again before this time (ms since epoch). Kept across restarts,
 *  so relaunching the app doesn't hammer a server that just said no. */
const REST_KEY = 'dclscape-osm-rest'
const restUntil = new Map<string, number>(((): [string, number][] => {
  try { return Object.entries(JSON.parse(localStorage.getItem(REST_KEY) ?? '{}') as Record<string, number>).filter(([, t]) => t > Date.now()) } catch { return [] }
})())
/** rest a server for `ms`, or clear its rest with null */
function restServer(url: string, ms: number | null): void {
  if (ms == null) restUntil.delete(url)
  else restUntil.set(url, Date.now() + ms)
  try { localStorage.setItem(REST_KEY, JSON.stringify(Object.fromEntries(restUntil))) } catch { /* storage unavailable */ }
}
// a server that banned this connection is left alone for a week
const BANNED_REST = 7 * 86400000

// Request budget, kept across restarts (the servers ban connections that ask
// too often): one request at a time, at least REQUEST_GAP apart, at most
// DAILY_MAX in any 24 hours. Areas already stored never count: they are not asked for.
const LOG_KEY = 'dclscape-osm-log'
const REQUEST_GAP = 10000
const DAILY_MAX = 60
function requestLog(): number[] {
  try { return (JSON.parse(localStorage.getItem(LOG_KEY) ?? '[]') as number[]).filter(t => t > Date.now() - 86400000) } catch { return [] }
}
function logRequest(): void {
  const log = requestLog()
  log.push(Date.now())
  try { localStorage.setItem(LOG_KEY, JSON.stringify(log)) } catch { /* storage unavailable */ }
}
/** when each server was last asked, since the app started */
const asked = new Map<string, number>()
let queue: Promise<unknown> = Promise.resolve()
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject((signal.reason as Error | undefined) ?? new DOMException('Aborted', 'AbortError')) }, { once: true })
})
/** wait for this request's turn under the budget; throws once today's budget is spent */
async function requestSlot(url: string, signal?: AbortSignal): Promise<void> {
  const log = requestLog()
  if (log.length >= DAILY_MAX) {
    const wait = log[0] + 86400000 - Date.now()
    throw new BudgetError(`Paused OpenStreetMap downloads: ${log.length} requests in the last 24 hours (the servers ban connections that ask more). Areas already loaded still work.`, 'rate', wait)
  }
  // The gap is between requests to one server. Going on to the next server after one failed used to wait it out
  // too: with all four down it took half a minute to say so. (Right after a start any of them may have been asked.)
  const last = asked.get(url) ?? (asked.size > 0 ? 0 : log[log.length - 1] ?? 0)
  if (Date.now() - last < REQUEST_GAP) await sleep(REQUEST_GAP - (Date.now() - last), signal)
  asked.set(url, Date.now())
  logRequest()
}

export type OsmErrorKind = 'busy' | 'rate' | 'offline' | 'other'
/** A failed OpenStreetMap request: what went wrong and how long the servers asked us to wait. */
export class OsmError extends Error {
  readonly kind: OsmErrorKind
  readonly retryAfterMs: number
  constructor(message: string, kind: OsmErrorKind, retryAfterMs: number) { super(message); this.kind = kind; this.retryAfterMs = retryAfterMs }
}
/** today's request budget is spent (not the server's fault: no server is rested for it) */
class BudgetError extends OsmError {}

function retryAfter(res: Response): number {
  const h = res.headers.get('retry-after')
  if (h == null) return 0
  const secs = Number(h)
  if (Number.isFinite(secs)) return secs * 1000
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0
}

/** a stored area this close to a new centre covers it well enough: reuse it instead of downloading (the 1.3 km at which GroundTraffic moves to a new area) */
const CACHE_REUSE_M = 1300

export const RADIUS = { major: 2600, minor: 1000, rail: 4000, water: 2600 }
/** half size (m) of the square the sea is filled in from coastlines: the street map's (CityLights MAP_HALF) */
const SEA_HALF = 3000

/**
 * The parts of an area's OpenStreetMap download. An area is stored with the
 * layers it holds; when a new version needs another layer, only that layer is
 * fetched for the stored areas (never the whole area again).
 */
const LAYERS: { id: string; query: (bb: (r: number) => string) => string }[] = [
  { id: 'roads', query: bb => `(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|motorway_link|trunk_link|primary_link|secondary_link)$"](${bb(RADIUS.major)});
  way["highway"~"^(residential|unclassified|living_street)$"](${bb(RADIUS.minor)});
  way["railway"~"^(rail|subway|light_rail|tram|narrow_gauge)$"](${bb(RADIUS.rail)});
  node["railway"~"^(station|halt|stop|tram_stop)$"](${bb(RADIUS.rail)});
);
out body geom qt;` },
  { id: 'water', query: bb => `(
  relation["natural"="water"]["water"~"^(river|canal|harbour|dock|basin|reservoir|oxbow|lagoon|pond|reflecting_pool|moat)$"](${bb(RADIUS.water)});
  way["natural"="water"](${bb(RADIUS.water)});
  way["waterway"="riverbank"](${bb(RADIUS.water)});
  way["landuse"~"^(reservoir|basin)$"](${bb(RADIUS.water)});
);
out body geom qt;` },
  { id: 'seaNear', query: bb => `way["natural"="coastline"](${bb(RADIUS.water + 4000)});
out tags 1;` },
  { id: 'coast', query: bb => `way["natural"="coastline"](${bb(SEA_HALF + 300)});
out body geom qt;` },
]

/** a stored area: everything downloaded around (lon, lat) */
export interface StoredArea { v: 1; lon: number; lat: number; layers: string[]; saved: number; elements: OsmEl[] }
export const areaName = (lon: number, lat: number): string => `area_${lat.toFixed(5)}_${lon.toFixed(5)}.json`
const AREA_RE = /^area_(-?\d+\.\d+)_(-?\d+\.\d+)\.json$/

/** stored areas whose centre is within `m` metres of lon, lat, nearest first */
export async function storedAreasNear(lon: number, lat: number, m: number): Promise<{ name: string; lon: number; lat: number; d: number }[]> {
  const out: { name: string; lon: number; lat: number; d: number }[] = []
  for (const name of await storedNames()) {
    const mm = AREA_RE.exec(name)
    if (mm == null) continue
    const la = Number(mm[1]), lo = Number(mm[2])
    const d = Math.hypot((lo - lon) * DEG * R_EARTH * Math.cos(lat * DEG), (la - lat) * DEG * R_EARTH)
    if (d < m) out.push({ name, lon: lo, lat: la, d })
  }
  return out.sort((a, b) => a.d - b.d)
}

/** Areas the browser cache held before the permanent store (v4 = every current layer): moved over once. */
let migrated: Promise<void> | null = null
function migrateOldCache(): Promise<void> {
  migrated ??= (async () => {
    if (typeof caches === 'undefined' || !(await caches.has('dclscape-osm').catch(() => false))) return
    const old = await caches.open('dclscape-osm')
    const have = await storedNames()
    for (const req of await old.keys()) {
      const u = new URL(req.url)
      if (!u.pathname.endsWith('/v4')) continue
      const lon = Number(u.searchParams.get('lon')), lat = Number(u.searchParams.get('lat'))
      if (have.has(areaName(lon, lat))) continue
      const res = await old.match(req)
      if (res == null) continue
      try {
        const json = await res.json() as { elements: OsmEl[] }
        await writeStored(areaName(lon, lat), { v: 1, lon, lat, layers: LAYERS.map(l => l.id), saved: Number(res.headers.get('x-saved') ?? Date.now()), elements: json.elements } satisfies StoredArea)
      } catch { /* unreadable entry: skip */ }
    }
  })().catch(() => {})
  return migrated
}

/**
 * Roads, railways, water and coast around lon0, lat0. Every download is kept for
 * good (lib/osmStore): any stored area within CACHE_REUSE_M is used (anchored at its
 * own centre), so an area is downloaded once, ever. A stored area missing a layer
 * this version needs gets only that layer; if that fails it is used as it is.
 */
/** the street map of an area this computer already has, or null; never asks the servers */
export async function storedNetwork(lon0: number, lat0: number, seed: number): Promise<Network | null> {
  await migrateOldCache()
  const near = (await storedAreasNear(lon0, lat0, CACHE_REUSE_M))[0]
  const stored = near != null ? await readStored<StoredArea>(near.name) : null
  return stored == null ? null : buildNetwork(stored.elements, stored.lon, stored.lat, seed)
}

export async function fetchNetwork(lon0: number, lat0: number, seed: number, signal?: AbortSignal): Promise<Network> {
  await migrateOldCache()
  const near = (await storedAreasNear(lon0, lat0, CACHE_REUSE_M))[0]
  const stored = near != null ? await readStored<StoredArea>(near.name) : null
  const lon = stored?.lon ?? lon0, lat = stored?.lat ?? lat0
  const missing = LAYERS.filter(l => !(stored?.layers ?? []).includes(l.id))
  if (stored != null && missing.length === 0) return buildNetwork(stored.elements, lon, lat, seed)
  // bounding boxes are much cheaper for Overpass than around: filters
  const bb = (r: number): string => {
    const dLat = r / R_EARTH / DEG, dLon = r / (R_EARTH * Math.cos(lat * DEG)) / DEG
    return `${(lat - dLat).toFixed(5)},${(lon - dLon).toFixed(5)},${(lat + dLat).toFixed(5)},${(lon + dLon).toFixed(5)}`
  }
  const q = `[out:json][timeout:90];\n${missing.map(l => l.query(bb)).join('\n')}`
  let elements: OsmEl[]
  try {
    elements = (await overpass(q, signal)).elements
  } catch (e) {
    // an area we already have still works without the newer layers
    if (stored != null && (e as Error).name !== 'AbortError') return buildNetwork(stored.elements, lon, lat, seed)
    throw e
  }
  const area: StoredArea = { v: 1, lon, lat, layers: [...(stored?.layers ?? []), ...missing.map(l => l.id)], saved: Date.now(), elements: [...(stored?.elements ?? []), ...elements] }
  await writeStored(areaName(lon, lat), area)
  return buildNetwork(area.elements, lon, lat, seed)
}

/** Run an Overpass query on the public servers, busy or resting ones last. */
export function overpass(q: string, signal?: AbortSignal): Promise<{ elements: OsmEl[]; text: string }> {
  // one at a time, in order
  const run = queue.catch(() => {}).then(() => overpassNow(q, signal))
  queue = run
  return run
}

async function overpassNow(q: string, signal?: AbortSignal): Promise<{ elements: OsmEl[]; text: string }> {
  // Servers that recently said they were busy go last (or are skipped while resting).
  const now = Date.now()
  const order = [...ENDPOINTS].sort((a, b) => (restUntil.get(a) ?? 0) - (restUntil.get(b) ?? 0))
  let lastErr: OsmError | null = null
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new OsmError('No internet connection', 'offline', 0)
  for (const url of order) {
    // (out of time: the ones left would not be asked at all)
    if (signal?.aborted === true && lastErr != null) break
    const rest = restUntil.get(url) ?? 0
    if (rest > now) { lastErr ??= new OsmError('OpenStreetMap servers are overloaded', 'busy', rest - now); continue }
    try {
      await requestSlot(url, signal)
      let res: Response
      try {
        res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal })
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw e
        if ((e as Error).name === 'TimeoutError') throw new OsmError('OpenStreetMap did not answer in time', 'busy', 0)
        throw new OsmError('Could not reach OpenStreetMap (offline?)', 'offline', 0)
      }
      if (res.status === 429) throw new OsmError('OpenStreetMap is rate-limiting this connection', 'rate', retryAfter(res))
      if (res.status === 502 || res.status === 503 || res.status === 504) throw new OsmError('OpenStreetMap server is overloaded', 'busy', retryAfter(res))
      if (!res.ok) throw new OsmError(`OpenStreetMap server: HTTP ${res.status}`, 'other', 0)
      if (!(res.headers.get('content-type') ?? '').includes('json')) throw new OsmError('OpenStreetMap server returned an error page', 'busy', 0)
      const text = await res.text()
      const json = JSON.parse(text) as { elements?: OsmEl[]; remark?: string; error?: string }
      // a server that has banned this connection says so in a JSON error: leave it alone for a day
      if (json.elements == null) {
        const msg = json.error ?? json.remark ?? 'no data'
        if (/ban/i.test(msg)) { restServer(url, BANNED_REST); throw new OsmError('An OpenStreetMap server has blocked this connection', 'other', 0) }
        throw new OsmError(`OpenStreetMap: ${msg}`, 'busy', 0)
      }
      // "runtime error: Query timed out / out of memory" = the server is overloaded. What it had found until then comes
      // along; kept, it would be this area's map for good, without its water for example
      if (json.remark != null && (json.elements.length === 0 || /runtime error/i.test(json.remark))) throw new OsmError(`OpenStreetMap: ${json.remark}`, /timed out|memory|load/i.test(json.remark) ? 'busy' : 'other', 0)
      if (restUntil.has(url)) restServer(url, null)
      return { elements: json.elements, text }
    } catch (e) {
      if ((e as Error).name === 'AbortError' || e instanceof BudgetError) throw e
      const err = e instanceof OsmError ? e : (e as Error).name === 'TimeoutError' ? new OsmError('OpenStreetMap did not answer in time', 'other', 0) : new OsmError((e as Error).message ?? String(e), 'other', 0)
      // a busy or limiting server rests at least 2 minutes (or as long as it asked)
      if (err.kind === 'busy' || err.kind === 'rate') restServer(url, Math.max(120000, err.retryAfterMs))
      // keep the most telling error: rate limit > busy > the rest
      const rank = (k: OsmErrorKind): number => (k === 'rate' ? 3 : k === 'busy' ? 2 : k === 'other' ? 1 : 0)
      if (lastErr == null || rank(err.kind) >= rank(lastErr.kind)) lastErr = err
    }
  }
  throw lastErr ?? new OsmError('Could not reach OpenStreetMap', 'offline', 0)
}

function speedTag(s: string | undefined): number | null {
  if (s == null) return null
  const m = /([\d.]+)\s*(mph)?/.exec(s)
  if (m == null) return null
  const v = parseFloat(m[1])
  return m[2] != null ? v * 0.44704 : v / 3.6
}

const isWater = (t: Record<string, string>): boolean =>
  t.natural === 'water' || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.landuse === 'basin'

export function buildNetwork(all: OsmEl[], lon0: number, lat0: number, seed: number): Network {
  const cosLat = Math.cos(lat0 * DEG)
  const toXY = (lon: number, lat: number): [number, number] => [(lon - lon0) * DEG * R_EARTH * cosLat, (lat - lat0) * DEG * R_EARTH]
  // water areas: every ring edge. A way that is a relation's member and also
  // tagged as water itself is drawn once: twice would cancel in the even-odd
  // fill. (A boundary two relations share is meant to cancel: that merges them.)
  const water: Record<WaterKind, number[]> = { river: [], still: [], harbour: [] }
  const memberOf = new Set<number>()
  for (const e of all) if (e.type === 'relation' && isWater(e.tags ?? {})) for (const m of e.members ?? []) if (m.type === 'way') memberOf.add(m.ref)
  const addLine = (g: ({ lat: number; lon: number } | null)[] | undefined, kind: WaterKind): void => {
    if (g == null || g.length < 2) return
    const out = water[kind]
    let prev: [number, number] | null = null
    for (const n of g) {
      if (n == null) { prev = null; continue }
      const p = toXY(n.lon, n.lat)
      if (prev != null) out.push(prev[0], prev[1], p[0], p[1])
      prev = p
    }
  }
  const els: (OsmWay | OsmNode)[] = []
  let coast = false
  const coastWays: CoastWay[] = []
  for (const e of all) {
    if (e.tags?.natural === 'coastline') {
      coast = true
      if (e.type === 'way' && e.nodes != null && e.geometry != null && e.geometry.every(g => g != null)) coastWays.push({ nodes: e.nodes, pts: e.geometry.map(g => toXY(g.lon, g.lat)) })
      continue
    }
    if (e.type === 'relation') {
      if (isWater(e.tags ?? {})) for (const m of e.members ?? []) if (m.type === 'way' && (m.role === 'outer' || m.role === 'inner' || m.role === '')) addLine(m.geometry, waterKind(e.tags ?? {}))
    } else if (e.type === 'way' && isWater(e.tags ?? {}) && e.tags?.highway == null && e.tags?.railway == null) {
      // only closed ways are areas (a stray open way would flood the fill)
      const g = e.geometry
      if (g != null && g.length > 3 && !memberOf.has(e.id) && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon) addLine(g, waterKind(e.tags ?? {}))
    } else els.push(e)
  }
  const leftHand = drivesOnLeft(lon0, lat0)
  const americas = lon0 < -30

  interface W {
    id: number; nodes: number[]; pts: number[][]; elev: number; /** runs under something (a short tunnel, a passage through a building) */ under: number; group: string; tags: Record<string, string>; oneway: boolean
    /** rail only: OSM railway:traffic_mode etc. (+1 passenger or mixed, -1 freight, 0 untagged) */
    mode: number
    /** rail only: railway:preferred_direction along `pts` (+1 / -1, 0 both or untagged) */
    pref: number
  }
  const ways: W[] = [], short = passages(els, toXY)
  const stationsRaw: { x: number; y: number; tram: boolean; metro: boolean }[] = []
  for (const e of els) {
    if (e.type === 'node') {
      const t = e.tags ?? {}
      const [x, y] = toXY(e.lon, e.lat)
      stationsRaw.push({ x, y, tram: t.railway === 'tram_stop' || t.tram === 'yes', metro: t.station === 'subway' || t.subway === 'yes' || t.station === 'light_rail' || t.light_rail === 'yes' })
      continue
    }
    if (e.type !== 'way' || e.geometry == null || e.nodes == null || e.geometry.length < 2) continue
    const t = e.tags ?? {}
    const layer = parseFloat(t.layer ?? '0') || 0
    const under = (t.tunnel != null && t.tunnel !== 'no') || t.covered === 'yes' || layer < 0 || t.location === 'underground' ? 1 : 0
    if (under === 1 && !short.has(e.id)) continue
    if (t.area === 'yes' || t.access === 'no') continue
    let group: string
    let oneway = false
    if (t.highway != null) {
      const hw = t.highway
      const cls: RoadClass = hw.endsWith('_link') ? 'link' : hw === 'unclassified' || hw === 'living_street' ? 'residential' : hw as RoadClass
      oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' || t.oneway === '-1' || t.junction === 'roundabout' || hw === 'motorway' || (cls === 'link' && t.oneway !== 'no')
      group = `r:${cls}:${oneway ? 1 : 0}`
    } else {
      const rw = t.railway
      if (t.service != null && t.service !== 'main') continue // sidings, yards, spurs, crossovers
      if (t.usage === 'tourism' || t.usage === 'military' || t.usage === 'test') continue
      const kind: RailKind = rw === 'subway' ? 'metro' : rw === 'light_rail' ? 'light' : rw === 'tram' ? 'tram' : 'main'
      group = `t:${kind}`
    }
    let pts = e.geometry.map(g => toXY(g.lon, g.lat))
    let nodes = e.nodes
    const rev = t.oneway === '-1'
    if (rev) { pts = pts.reverse(); nodes = [...nodes].reverse() }
    const elev = under === 0 && ((t.bridge != null && t.bridge !== 'no') || layer > 0) ? 1 : 0
    // what runs on a main line: railway:traffic_mode is widely mapped (Chicago: Metra,
    // Amtrak and the freight subdivisions all carry it); usage=industrial and
    // passenger=no are freight-only
    const tm = t['railway:traffic_mode']
    const mode = t.highway != null ? 0
      : tm === 'passenger' || tm === 'mixed' || (t.passenger != null && t.passenger !== 'no') ? 1
      : tm === 'freight' || t.usage === 'industrial' || t.passenger === 'no' ? -1 : 0
    const pd = t['railway:preferred_direction']
    const pref = (pd === 'forward' ? 1 : pd === 'backward' ? -1 : 0) * (rev ? -1 : 1)
    ways.push({ id: e.id, nodes, pts, elev, under, group, tags: t, oneway, mode, pref })
  }

  // --- chain ways through junctions ---
  const ends = new Map<number, number[]>()
  ways.forEach((w, i) => {
    for (const n of [w.nodes[0], w.nodes[w.nodes.length - 1]]) { const l = ends.get(n); if (l) l.push(i); else ends.set(n, [i]) }
  })
  const used = new Uint8Array(ways.length)
  /** which way it points out at that end */
  const dirOf = (p: number[][], atEnd: boolean): [number, number] => {
    const a = atEnd ? p[p.length - 2] : p[1], b = atEnd ? p[p.length - 1] : p[0]
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const L = Math.hypot(dx, dy) || 1
    return [dx / L, dy / L]
  }
  interface Chain { pts: number[][]; elev: number[]; under: number[]; nodes: number[]; first: W; members: { w: W; rev: boolean }[] }
  let chains: Chain[] = []
  for (let i = 0; i < ways.length; i++) {
    if (used[i]) continue
    used[i] = 1
    const w0 = ways[i]
    let pts = w0.pts.slice()
    let elev = pts.map(() => w0.elev), under = pts.slice(1).map(() => w0.under), nodes = w0.nodes.slice()
    let endNode = w0.nodes[w0.nodes.length - 1], startNode = w0.nodes[0]
    const members = [{ w: w0, rev: false }], been = new Set(nodes)
    for (const forward of [true, false]) {
      for (let guard = 0; guard < 2000; guard++) {
        const node = forward ? endNode : startNode
        const cand = ends.get(node) ?? []
        const d0 = dirOf(pts, forward) // outward direction at this end
        let best = -1, bestDot = Math.cos(45 * DEG), bestRev = false
        for (const j of cand) {
          if (used[j] || ways[j].group !== w0.group) continue
          // (a road that would come back to itself ends there: its cars turn into it)
          if (ways[j].nodes.some(k => k !== node && been.has(k))) continue
          const wj = ways[j]
          const startsHere = wj.nodes[0] === node, endsHere = wj.nodes[wj.nodes.length - 1] === node
          // forward: the next way must start here (or end here if two-way, reversed)
          let rev: boolean
          if (forward) { if (startsHere) rev = false; else if (endsHere && !wj.oneway) rev = true; else continue }
          else { if (endsHere) rev = false; else if (startsHere && !wj.oneway) rev = true; else continue }
          const p = rev ? [...wj.pts].reverse() : wj.pts
          const d1 = forward ? (() => { const dx = p[1][0] - p[0][0], dy = p[1][1] - p[0][1], L = Math.hypot(dx, dy) || 1; return [dx / L, dy / L] })()
            : (() => { const a = p[p.length - 2], b = p[p.length - 1], dx = a[0] - b[0], dy = a[1] - b[1], L = Math.hypot(dx, dy) || 1; return [dx / L, dy / L] })()
          const dot = d0[0] * d1[0] + d0[1] * d1[1]
          if (dot > bestDot) { bestDot = dot; best = j; bestRev = rev }
        }
        if (best < 0) break
        used[best] = 1
        const wj = ways[best]
        const p = bestRev ? [...wj.pts].reverse() : wj.pts
        const n = bestRev ? [...wj.nodes].reverse() : wj.nodes
        for (const k of n) been.add(k)
        members.push({ w: wj, rev: bestRev })
        if (forward) { pts = pts.concat(p.slice(1)); elev = elev.concat(p.slice(1).map(() => wj.elev)); under = under.concat(p.slice(1).map(() => wj.under)); nodes = nodes.concat(n.slice(1)); endNode = n[n.length - 1] }
        else { pts = p.slice(0, -1).concat(pts); elev = p.slice(0, -1).map(() => wj.elev).concat(elev); under = p.slice(1).map(() => wj.under).concat(under); nodes = n.slice(0, -1).concat(nodes); startNode = n[0] }
      }
    }
    chains.push({ pts, elev, under, nodes, first: w0, members })
  }
  chains = joinRoads(chains, dirOf)

  // --- roads ---
  const roads: Road[] = []
  const rails: Rail[] = []
  /** per rail chain: length-weighted traffic mode (+1 passenger … -1 freight) and preferred direction votes */
  const votes = new Map<Rail, { mode: number; pref: number }>()
  let roadKm = 0, railKm = 0
  let pid = 0
  for (const c of chains) {
    const t = c.first.tags
    if (c.first.group.startsWith('r:')) {
      const cls = c.first.group.split(':')[1] as RoadClass
      const path = makePath(pid++, c.pts, c.elev, c.under, c.nodes, 18)
      if (path.len < 40) continue
      roadKm += path.len / 1000
      const oneway = c.first.oneway
      const total = parseInt(t.lanes ?? '', 10)
      const fwd = oneway ? (total > 0 ? total : CLASS_LANES[cls]) : parseInt(t['lanes:forward'] ?? '', 10) || (total > 1 ? Math.ceil(total / 2) : CLASS_LANES[cls])
      const back = oneway ? 0 : parseInt(t['lanes:backward'] ?? '', 10) || (total > 1 ? Math.floor(total / 2) : CLASS_LANES[cls])
      const speed = Math.min(40, speedTag(t.maxspeed) ?? CLASS_SPEED[cls])
      const litTag = t.lit
      const lit = litTag == null ? undefined : litTag === 'no' || litTag === 'disused' ? false : true
      const road: Road = { ...path, cls, lanes: [], weight: CLASS_WEIGHT[cls], lit }
      const laneW = cls === 'residential' ? 3.0 : 3.4
      const side = leftHand ? -1 : 1
      const mk = (dir: 1 | -1, i: number, n: number): void => {
        const offset = oneway ? (i - (n - 1) / 2) * laneW : side * (laneW * (i + 0.5) + (cls === 'residential' ? 0 : 0.2))
        const r = (k: number): number => hash(seed, path.id, dir, i, k)
        // inner (fast) lanes a little quicker
        const v = speed * (0.88 + 0.18 * r(1)) * (1 + 0.04 * (n - 1 - i))
        const loop = path.len + 150 + 0.25 * path.len
        const off: number[] = [], type: number[] = [], col: number[] = [], pres: number[] = []
        let s = r(2) * 20
        let k = 0
        while (s < loop && off.length < 4000) {
          const ty = pickVehicle(cls, hash(seed, path.id, dir, i, k, 7))
          off.push(s); type.push(ty)
          col.push(ty === VI.bus ? 0 : pickPaint(hash(seed, path.id, dir, i, k, 8)))
          pres.push(hash(seed, path.id, dir, i, k, 9))
          // gap at full density: length + 2 s headway at a crawl, exponential extra
          const g = VEHICLES[ty].len + 2.2 + -Math.log(1 - hash(seed, path.id, dir, i, k, 10) * 0.95) * (cls === 'motorway' ? 9 : 6)
          s += g
          k++
        }
        road.lanes.push({
          dir, offset, speed: v, loop, off: Float32Array.from(off), type: Uint8Array.from(type), col: Uint8Array.from(col), pres: Float32Array.from(pres),
          amp: cls === 'motorway' || cls === 'trunk' ? 0.25 : 0.7, omega: (2 * Math.PI) / (45 + 70 * r(3)), phase: r(4) * Math.PI * 2,
        })
      }
      for (let i = 0; i < Math.min(5, fwd); i++) mk(1, i, Math.min(5, fwd))
      for (let i = 0; i < Math.min(5, back); i++) mk(-1, i, Math.min(5, back))
      roads.push(road)
    } else {
      const kind = c.first.group.split(':')[1] as RailKind
      const path = makePath(pid++, c.pts, c.elev, c.under, c.nodes, 15)
      if (path.len < 150) continue
      railKm += path.len / 1000
      // length-weighted votes over the chain's OSM ways
      let mode = 0, pref = 0, elec = 0, total = 0, vSum = 0, vLen = 0, mixed = 0
      for (const { w, rev } of c.members) {
        let L = 0
        for (let i = 1; i < w.pts.length; i++) L += Math.hypot(w.pts[i][0] - w.pts[i - 1][0], w.pts[i][1] - w.pts[i - 1][1])
        total += L
        mode += w.mode * L
        if (w.tags['railway:traffic_mode'] === 'mixed') mixed += L
        pref += w.pref * (rev ? -1 : 1) * L
        const el = w.tags.electrified
        if (el != null && el !== 'no') elec += L
        const v = speedTag(w.tags.maxspeed)
        if (v != null && v > 3) { vSum += v * L; vLen += L }
      }
      const rail: Rail = {
        ...path, kind, stations: [], passenger: kind !== 'main', dir: 1, electric: elec > 0.5 * total,
        vmax: vLen > 0.3 * total ? vSum / vLen : undefined, mixed: mixed > 0.5 * total, links: [], source: true,
      }
      votes.set(rail, { mode: mode / (total || 1), pref: pref / (total || 1) })
      rails.push(rail)
    }
  }

  // --- stations along rail chains ---
  let nStations = 0
  for (const r of rails) {
    const hits: number[] = []
    for (const st of stationsRaw) {
      if (r.kind === 'tram' ? !st.tram : st.tram) continue
      if (st.x < r.minX - 40 || st.x > r.maxX + 40 || st.y < r.minY - 40 || st.y > r.maxY + 40) continue
      let best = 40 * 40, arc = -1
      for (let i = 0; i < r.x.length - 1; i++) {
        const ax = r.x[i], ay = r.y[i], bx = r.x[i + 1], by = r.y[i + 1]
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1
        const f = Math.max(0, Math.min(1, ((st.x - ax) * dx + (st.y - ay) * dy) / L2))
        const ex = ax + dx * f - st.x, ey = ay + dy * f - st.y
        const d2 = ex * ex + ey * ey
        if (d2 < best) { best = d2; arc = r.cum[i] + f * Math.sqrt(L2) }
      }
      if (arc > 60 && arc < r.len - 60) hits.push(arc)
    }
    hits.sort((a, b) => a - b)
    const minGap = r.kind === 'tram' ? 150 : 300
    for (const a of hits) if (r.stations.length === 0 || a - r.stations[r.stations.length - 1] > minGap) r.stations.push(a)
    nStations += r.stations.length
    if (r.kind === 'main') {
      // tagged traffic mode wins; untagged lines carry passengers if they have stops
      const vote = votes.get(r)?.mode ?? 0
      r.passenger = vote > 0.15 ? true : vote < -0.15 ? false : r.stations.length > 0
    }
  }

  // --- running direction: on double track, trains keep to one side ---
  const grid = new Map<string, { r: Rail; i: number }[]>()
  const G = 25
  for (const r of rails) for (let i = 0; i < r.x.length; i += 2) {
    const k = `${Math.floor(r.x[i] / G)},${Math.floor(r.y[i] / G)}`
    const l = grid.get(k); if (l) l.push({ r, i }); else grid.set(k, [{ r, i }])
  }
  /** chains whose running direction is clear (tagged, or a plain double track); the rest may be flipped to agree with their neighbours */
  const firm = new Set<Rail>()
  for (const r of rails) {
    let left = 0, right = 0
    for (let i = 1; i < r.x.length - 1; i += 4) {
      const tx = r.x[i + 1] - r.x[i - 1], ty = r.y[i + 1] - r.y[i - 1], L = Math.hypot(tx, ty) || 1
      const gx = Math.floor(r.x[i] / G), gy = Math.floor(r.y[i] / G)
      let found = 0
      for (let a = -1; a <= 1 && !found; a++) for (let b = -1; b <= 1 && !found; b++) {
        for (const o of grid.get(`${gx + a},${gy + b}`) ?? []) {
          if (o.r === r || o.r.kind !== r.kind) continue
          const dx = o.r.x[o.i] - r.x[i], dy = o.r.y[o.i] - r.y[i]
          const d = Math.hypot(dx, dy)
          if (d < 2.5 || d > 9) continue
          const cross = (tx * dy - ty * dx) / L // >0: the other track is on the left
          found = cross > 0 ? 1 : -1
          break
        }
      }
      if (found > 0) left++; else if (found < 0) right++
    }
    // right-hand running: if the other track is on our left we run in vertex order
    const rh = !leftHand
    const pv = votes.get(r)?.pref ?? 0
    if (Math.abs(pv) > 0.3) { r.dir = pv > 0 ? 1 : -1; firm.add(r) } // OSM railway:preferred_direction
    else if (left + right > 2) {
      r.dir = (left > right) === rh ? 1 : -1
      // tracks on both sides (a terminal throat, quadruple track) say little
      if (left + right >= 4 && Math.min(left, right) === 0) firm.add(r)
    } else r.dir = hash(seed, r.id, 77) < 0.5 ? 1 : -1
  }
  harmoniseDirections(rails, firm)
  linkRails(rails)

  return { lon0, lat0, roads, rails, leftHand, americas, stats: { roadKm, railKm, stations: nStations }, water: { river: new Float32Array(water.river), still: new Float32Array(water.still), harbour: new Float32Array(water.harbour), sea: new Float32Array(seaEdges(coastWays, SEA_HALF)) }, coast }
}

/**
 * The roads that run under something for a short way (a wide bridge, a building over the street): cars drive on through
 * these, out of sight, and come out on the other side. Longer tunnels are left out, with everything under the ground.
 */
function passages(els: (OsmWay | OsmNode)[], toXY: (lon: number, lat: number) => [number, number]): Set<number> {
  const list: { e: OsmWay; len: number }[] = [], at = new Map<number, number[]>()
  for (const e of els) {
    const t = e.tags
    if (e.type !== 'way' || t?.highway == null || e.geometry == null || e.nodes == null || e.geometry.length < 2) continue
    if (!((t.tunnel != null && t.tunnel !== 'no') || t.covered === 'yes' || (parseFloat(t.layer ?? '0') || 0) < 0)) continue
    let len = 0
    for (let i = 1; i < e.geometry.length; i++) { const a = toXY(e.geometry[i - 1].lon, e.geometry[i - 1].lat), b = toXY(e.geometry[i].lon, e.geometry[i].lat); len += Math.hypot(b[0] - a[0], b[1] - a[1]) }
    for (const n of e.nodes) { const l = at.get(n); if (l == null) at.set(n, [list.length]); else l.push(list.length) }
    list.push({ e, len })
  }
  // tunnels are mapped in pieces: those that hang together count as one
  const out = new Set<number>(), seen = new Uint8Array(list.length)
  for (let i = 0; i < list.length; i++) {
    if (seen[i] === 1) continue
    const all = [i]
    let len = 0
    seen[i] = 1
    for (let q = 0; q < all.length; q++) { len += list[all[q]].len; for (const n of list[all[q]].e.nodes) for (const j of at.get(n)!) if (seen[j] === 0) { seen[j] = 1; all.push(j) } }
    if (len <= PASSAGE_MAX) for (const j of all) out.add(list[j].e.id)
  }
  return out
}

/**
 * A road often changes its class where nothing else meets it, above all at a bridge: there it goes on as one. (As two
 * roads the cars of one had to find room among the other's, and short pieces in between were left out altogether.)
 * The longer of the two says what the road is.
 */
function joinRoads<W extends { group: string; oneway: boolean }, C extends { pts: number[][]; elev: number[]; under: number[]; nodes: number[]; first: W; members: { w: W; rev: boolean }[] }>(chains: C[], dirOf: (p: number[][], atEnd: boolean) => [number, number]): C[] {
  const len = (c: C): number => c.pts.reduce((l, p, i) => (i === 0 ? 0 : l + Math.hypot(p[0] - c.pts[i - 1][0], p[1] - c.pts[i - 1][1])), 0)
  const at = new Map<number, Set<C>>(), rest: C[] = []
  for (const c of chains) {
    if (!c.first.group.startsWith('r:')) { rest.push(c); continue }
    for (const n of c.nodes) { const l = at.get(n); if (l == null) at.set(n, new Set([c])); else l.add(c) }
  }
  const roads = new Set(chains.filter(c => c.first.group.startsWith('r:')))
  for (const [n, here] of at) {
    if (here.size !== 2) continue
    let [a, b] = here
    const ends = (c: C): boolean => c.nodes[0] !== c.nodes[c.nodes.length - 1] && (c.nodes[0] === n || c.nodes[c.nodes.length - 1] === n)
    if (!ends(a) || !ends(b) || a.first.oneway !== b.first.oneway) continue
    // a comes to this place and b leaves it
    if (a.nodes[a.nodes.length - 1] !== n) [a, b] = [b, a]
    const turned = (c: C): C => ({ ...c, pts: [...c.pts].reverse(), elev: [...c.elev].reverse(), under: [...c.under].reverse(), nodes: [...c.nodes].reverse(), members: [...c.members].reverse().map(m => ({ w: m.w, rev: !m.rev })) })
    let p = a, q = b
    if (p.nodes[p.nodes.length - 1] !== n) { if (p.first.oneway) continue; p = turned(p) }
    if (q.nodes[0] !== n) { if (q.first.oneway) continue; q = turned(q) }
    const d0 = dirOf(p.pts, true), d1 = dirOf(q.pts, false)
    if (-(d0[0] * d1[0] + d0[1] * d1[1]) < Math.cos(60 * DEG)) continue
    // (it must not come back to itself)
    if (q.nodes.some(k => k !== n && p.nodes.includes(k))) continue
    const c: C = { ...p, pts: p.pts.concat(q.pts.slice(1)), elev: p.elev.concat(q.elev.slice(1)), under: p.under.concat(q.under), nodes: p.nodes.concat(q.nodes.slice(1)), first: len(p) >= len(q) ? p.first : q.first, members: p.members.concat(q.members) }
    roads.delete(a); roads.delete(b); roads.add(c)
    for (const k of c.nodes) { const l = at.get(k)!; l.delete(a); l.delete(b); l.add(c) }
  }
  return [...roads, ...rest]
}

// --- rail junctions --------------------------------------------------------------------
/** travel-direction arc of vertex i */
const travelArc = (r: Rail, i: number): number => (r.dir > 0 ? r.cum[i] : r.len - r.cum[i])
/** unit tangent at vertex i, in the travel direction */
function travelTangent(r: Rail, i: number): [number, number] {
  const n = r.x.length
  const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1)
  const dx = (r.x[b] - r.x[a]) * r.dir, dy = (r.y[b] - r.y[a]) * r.dir
  const L = Math.hypot(dx, dy) || 1
  return [dx / L, dy / L]
}

/**
 * Join rail chains at their junctions so trains run through them. OSM splits
 * track at every switch, and the way chaining (straightest continuation)
 * leaves the branches of a junction as separate chains, many only a few
 * hundred metres long in a terminal throat. A chain whose entry meets another
 * chain (its far end, or partway along it at a switch node) is fed by it;
 * chains nothing feeds are where trains start.
 */
function linkRails(rails: Rail[]): void {
  const C = 2
  const grid = new Map<string, { r: Rail; i: number }[]>()
  const key = (x: number, y: number): string => `${Math.floor(x / C)},${Math.floor(y / C)}`
  for (const r of rails) for (let i = 0; i < r.x.length; i++) {
    const k = key(r.x[i], r.y[i])
    const l = grid.get(k); if (l) l.push({ r, i }); else grid.set(k, [{ r, i }])
  }
  const near = (x: number, y: number, self: Rail): { r: Rail; i: number }[] => {
    const out: { r: Rail; i: number }[] = []
    const gx = Math.floor(x / C), gy = Math.floor(y / C)
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const h of grid.get(`${gx + a},${gy + b}`) ?? []) {
      if (h.r === self || h.r.kind !== self.kind || h.r.passenger !== self.passenger) continue
      if (Math.hypot(h.r.x[h.i] - x, h.r.y[h.i] - y) < 1.0) out.push(h)
    }
    return out
  }
  const minTurn = Math.cos(35 * DEG)
  const seen = new Set<string>()
  const add = (from: Rail, iFrom: number, to: Rail, iTo: number, end: boolean): void => {
    const uFrom = end ? from.len : travelArc(from, iFrom)
    const uTo = travelArc(to, iTo)
    // a branch must leave ahead of the train and lead somewhere
    if (uTo > to.len - 60 || (!end && (uFrom < 30 || uFrom > from.len - 30))) return
    const [ax, ay] = travelTangent(from, iFrom), [bx, by] = travelTangent(to, iTo)
    const w = ax * bx + ay * by
    if (w < minTurn) return
    const k = `${from.id}:${to.id}:${Math.round(uFrom)}`
    if (seen.has(k)) return
    seen.add(k)
    from.links.push({ uFrom, to, uTo, end, w })
    to.source = false
  }
  for (const r of rails) {
    // only main lines run through: metro and light rail chains are long, and their
    // branches all funnel onto one trunk (Chicago's Loop), where merged trains would collide
    if (r.kind !== 'main') continue
    const n = r.x.length
    const iExit = r.dir > 0 ? n - 1 : 0
    // our far end runs on into another chain (its start, or partway along it)
    for (const h of near(r.x[iExit], r.y[iExit], r)) {
      const hn = h.r.x.length
      const hExit = h.r.dir > 0 ? hn - 1 : 0
      if (h.i !== hExit) add(r, iExit, h.r, h.i, true)
    }
    // a chain that starts partway along us is a branch trains can take
    const iEntry = r.dir > 0 ? 0 : n - 1
    for (const h of near(r.x[iEntry], r.y[iEntry], r)) {
      const hn = h.r.x.length
      if (h.i !== 0 && h.i !== hn - 1) add(h.r, h.i, r, iEntry, false)
    }
  }
  for (const r of rails) r.links.sort((a, b) => a.uFrom - b.uFrom)
  // track nothing reaches from a source (a loop with no way in) starts trains itself
  const reached = new Set<Rail>()
  const queue = rails.filter(r => r.source)
  for (const r of queue) reached.add(r)
  while (queue.length > 0) for (const l of queue.pop()!.links) if (!reached.has(l.to)) { reached.add(l.to); queue.push(l.to) }
  for (const r of rails) if (!reached.has(r)) { r.source = true; reached.add(r); const q = [r]; while (q.length > 0) for (const l of q.pop()!.links) if (!reached.has(l.to)) { reached.add(l.to); q.push(l.to) } }
}

/**
 * Make running directions agree across junctions: where a chain meets another
 * and the line carries straight on, trains must travel the same way on both
 * (two chains both running into the junction would be a head-on). Chains
 * without a firm direction are flipped to agree with most of their neighbours.
 */
function harmoniseDirections(rails: Rail[], firm: Set<Rail>): void {
  const C = 2
  const grid = new Map<string, { r: Rail; i: number }[]>()
  for (const r of rails) for (let i = 0; i < r.x.length; i++) {
    const k = `${Math.floor(r.x[i] / C)},${Math.floor(r.y[i] / C)}`
    const l = grid.get(k); if (l) l.push({ r, i }); else grid.set(k, [{ r, i }])
  }
  // straight-through connections at each chain's two ends: [other rail, its vertex, our end vertex]
  const conns = new Map<Rail, [Rail, number, number][]>()
  const minTurn = Math.cos(35 * DEG)
  for (const r of rails) {
    const list: [Rail, number, number][] = []
    for (const e of [0, r.x.length - 1]) {
      const gx = Math.floor(r.x[e] / C), gy = Math.floor(r.y[e] / C)
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const h of grid.get(`${gx + a},${gy + b}`) ?? []) {
        if (h.r === r || h.r.kind !== r.kind || h.r.passenger !== r.passenger) continue
        if (Math.hypot(h.r.x[h.i] - r.x[e], h.r.y[h.i] - r.y[e]) >= 1.0) continue
        const [ax, ay] = travelTangent(r, e), [bx, by] = travelTangent(h.r, h.i)
        if (Math.abs(ax * bx + ay * by) > minTurn) list.push([h.r, h.i, e])
      }
    }
    conns.set(r, list)
  }
  for (let pass = 0; pass < 6; pass++) {
    let flips = 0
    for (const r of rails) {
      if (firm.has(r)) continue
      let agree = 0, clash = 0
      for (const [o, i, e] of conns.get(r)!) {
        const [ax, ay] = travelTangent(r, e), [bx, by] = travelTangent(o, i)
        const w = firm.has(o) ? 2 : 1
        if (ax * bx + ay * by > 0) agree += w; else clash += w
      }
      if (clash > agree) { r.dir = r.dir > 0 ? -1 : 1; flips++ }
    }
    if (flips === 0) break
  }
}

const ROUTE_MAX = 16000
const DIVERGE = 0.3
/** Train k's way from a source chain: at each switch it may take the branch; at a chain's end it carries on, preferring the straightest line. */
function buildRoute(src: Rail, seed: number, k: number): RailRoute {
  const segs: RailRoute['segs'] = []
  let r = src, u = 0, off = 0
  const visits = new Map<Rail, number>()
  for (let step = 0; step < 40; step++) {
    let taken: RailLink | null = null
    const ends: RailLink[] = []
    for (const l of r.links) {
      if (l.uFrom < u + 30) continue
      if (l.end) ends.push(l)
      else if (taken == null && hash(seed, src.id, k, step, l.to.id) < DIVERGE) taken = l
    }
    if (taken == null && ends.length > 0) {
      let sum = 0
      for (const l of ends) sum += l.w ** 8
      let x = hash(seed, src.id, k, step, 13) * sum
      taken = ends[ends.length - 1]
      for (const l of ends) { x -= l.w ** 8; if (x <= 0) { taken = l; break } }
    }
    const u1 = taken != null ? taken.uFrom : r.len
    segs.push({ r, u0: u, u1, off })
    off += u1 - u
    if (taken == null || off > ROUTE_MAX) break
    const v = (visits.get(taken.to) ?? 0) + 1
    if (v > 2) break // round a loop at most twice
    visits.set(taken.to, v)
    r = taken.to; u = taken.uTo
  }
  // station stops along the way (travel-direction arcs on each chain)
  const stops: number[] = []
  for (const g of segs) {
    const along = g.r.stations.map(a => (g.r.dir > 0 ? a : g.r.len - a)).sort((a, b) => a - b)
    for (const a of along) if (a > g.u0 + 1 && a < g.u1 - 1) {
      const sAt = g.off + a - g.u0
      if (stops.length === 0 || sAt - stops[stops.length - 1] > 250) stops.push(sAt)
    }
  }
  return { segs, len: off, stops }
}

/** Point at arc s along a route (see pathPoint); false if the track height there isn't measured yet. */
export function routePoint(route: RailRoute, s: number, lateral: number, out: { x: number; y: number; z: number; sun?: number; sky?: number }): boolean {
  const segs = route.segs
  let g = segs[segs.length - 1]
  for (const h of segs) if (s <= h.off + (h.u1 - h.u0)) { g = h; break }
  const u = g.u0 + (s - g.off)
  return pathPoint(g.r, g.r.dir > 0 ? u : g.r.len - u, g.r.dir, lateral, out)
}

// --- per-frame evaluation ------------------------------------------------------------

/** τ(t) for a lane: whole lane surges and slows (signals / congestion waves). */
export function laneTau(l: Lane, t: number, amp: number): { tau: number; rate: number } {
  const w = l.omega
  return { tau: t + (amp / w) * Math.sin(w * t + l.phase), rate: 1 + amp * Math.cos(w * t + l.phase) }
}

export interface TrainState { rail: Rail; route: RailRoute; k: number; head: number; speed: number; accel: number; consist: Consist }

type TrainRun = { consist: Consist; route: RailRoute; profile: Profile; tExit: number; skip: boolean }
const trainRuns = new WeakMap<Rail, Map<string, TrainRun>>()

/**
 * Trains that started on source chain r and are somewhere along their route
 * at time t (head = arc along the route). Trains from every source run on
 * through the junctions, so chains fed by others carry the trains passing
 * through them and have no schedule of their own.
 */
export function railTrains(net: Network, r: Rail, t: number, transit: number, freight: number, seed: number, out: TrainState[]): void {
  if (!r.source) return
  const passenger = r.passenger
  const d = passenger ? transit : freight
  // freight also runs in the gaps between passenger trains on mixed lines
  const dMixed = passenger && r.mixed && r.kind === 'main' ? freight : 0
  if (d <= 0.001 && dMixed <= 0.001) return
  // a route this short (yard leads, connectors) would make trains pop in and out
  const minLen = passenger ? (r.kind === 'tram' ? 400 : 800) : 1500
  let cache = trainRuns.get(r)
  if (cache == null) { cache = new Map(); trainRuns.set(r, cache) }
  const dwell = r.kind === 'main' ? 45 : r.kind === 'tram' ? 18 : 25
  const routeCap = (route: RailRoute): number => {
    let v = Infinity
    for (const g of route.segs) if (g.u1 - g.u0 > 300 && g.r.vmax != null) v = Math.min(v, Math.max(6, g.r.vmax * 0.95))
    return v
  }
  const mk = (k: number): TrainRun => {
    const key = `${seed}:${k}`
    let e = cache.get(key)
    if (e == null) {
      const route = buildRoute(r, seed, k)
      const c = consist(r, k, net.americas, seed)
      // freight from one source runs at one speed so its trains never catch up
      if (!passenger) c.speed = 12 + hash(seed, r.id, 5) * 10
      c.speed = Math.min(c.speed, routeCap(route))
      const profile = buildProfile(passenger ? route.stops : [], c.speed, dwell)
      const tExit = profileTimeAt(profile, route.len + c.len)
      e = { consist: c, route, profile, tExit, skip: route.len < minLen }
      if (cache.size >= 160) cache.clear()
      cache.set(key, e)
    }
    return e
  }
  /** freight following passenger train k on the same route at the passengers' average speed, so neither catches the other */
  const mkFreight = (k: number): TrainRun => {
    const key = `${seed}:f${k}`
    let e = cache.get(key)
    if (e == null) {
      const p = mk(k)
      const c = consist(r, k + 7919, net.americas, seed, true)
      // one common speed for all of them, so freights merging from two lines don't catch each other up
      c.speed = Math.min(13, (p.route.len + p.consist.len) / Math.max(1, p.tExit))
      const profile = buildProfile([], c.speed, 0)
      e = { consist: c, route: p.route, profile, tExit: profileTimeAt(profile, p.route.len + c.len), skip: p.skip }
      if (cache.size >= 160) cache.clear()
      cache.set(key, e)
    }
    return e
  }
  const c0 = mk(0)
  // headway from the density slider (not a timetable)
  let H: number
  if (passenger) {
    const base = r.kind === 'main' ? [3600, 480] : r.kind === 'tram' ? [1200, 240] : [1200, 150]
    H = base[0] * Math.pow(base[1] / base[0], Math.max(d, 0))
    // never closer than a safe following distance at the stops
    H = Math.max(H, c0.consist.len / c0.consist.speed + (r.kind === 'main' ? 120 : 75))
  } else {
    // freight: d is how often a train is passing through the area
    H = c0.tExit * (1 + 30 * Math.pow(1 - d, 2)) + 30
  }
  const phase = hash(seed, r.id, 3) * H
  // routes differ in length from train to train: look back far enough for the longest
  const window = Math.max(c0.tExit * 1.6, ROUTE_MAX / Math.max(4, c0.consist.speed * 0.5))
  const kMin = Math.ceil((t - phase - window) / H)
  const kMax = Math.floor((t - phase) / H)
  for (let k = kMin; k <= kMax; k++) {
    if (d > 0.001) {
      const e = mk(k)
      const tau = t - phase - k * H
      if (!e.skip && tau >= 0 && tau <= e.tExit) {
        const p = evalProfile(e.profile, tau)
        out.push({ rail: r, route: e.route, k, head: p.s, speed: p.v, accel: p.a, consist: e.consist })
      }
    }
    if (dMixed > 0.001 && hash(seed, r.id, k, 91) < dMixed) {
      const e = mkFreight(k)
      const tau = t - phase - (k + 0.5) * H
      if (!e.skip && tau >= 0 && tau <= e.tExit) {
        const p = evalProfile(e.profile, tau)
        out.push({ rail: r, route: e.route, k, head: p.s, speed: p.v, accel: p.a, consist: e.consist })
      }
    }
  }
}

export function networkKey(lon: number, lat: number): string { return `${lon.toFixed(4)},${lat.toFixed(4)}` }
