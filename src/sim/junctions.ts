/**
 * Junction control for road traffic: traffic signals where major roads cross,
 * stop / give-way where a minor road meets a bigger one, and queues behind the
 * stop line with smooth braking and pull-away.
 *
 * Everything is a closed-form function of the timeline time (no state carried
 * between frames), so preview, export and the engine's traffic records agree.
 *
 * Junctions are where two roads share an OSM node (identical vertices after
 * projection); bridges and tunnels share no nodes, so they never stop traffic.
 *
 * Motion is Newell's car-following model: a car's path is the lower envelope
 * of its free run and the car ahead's path shifted back by (TAU s, one car
 * length + gap). A red light (or a stop sign until there is a gap) is a
 * stopped car at the line. Paths are piecewise linear (speed 0 or v); what is
 * drawn is the path averaged over a short window, which gives smooth braking
 * and pull-away and, being linear, keeps the no-overlap guarantee.
 * Yielding lanes wait for a gap in the passing times recorded by the roads
 * they give way to, which are always evaluated first (higher priority).
 */
import { VEHICLES, type Lane, type Network, type Road, type RoadClass } from './ground'
import { hash } from './traffic'

const RANK: Record<RoadClass, number> = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, link: 1, residential: 1 }
const SIGNAL_CLASSES = new Set<RoadClass>(['trunk', 'primary', 'secondary', 'tertiary'])

/** car-following: start-wave delay per car (s) and the gap kept at standstill (m) */
const TAU = 1.2
const QUEUE_GAP = 2.4
const REACT = 1.0
const YELLOW = 3, ALL_RED = 2
/** a yielding car needs this clear time either side of its crossing (s) */
const GAP_BEFORE = 2.5, GAP_AFTER = 3.5
/** a stop sign: the shortest halt (s) */
const STOP_SIGN = 1.2

export interface Junction {
  id: number
  x: number; y: number
  signal: boolean
  cycle: number
  /** green length for phase A (the main axis); phase B gets the rest */
  greenA: number
  offset: number
  /** main-axis bearing (rad, mod π) */
  axis: number
  /** passing times (sorted) of the cars on the roads that have priority here */
  passes: number[]
  /** the lanes with priority here (yielding cars make sure these are simulated far enough) */
  prio: LaneControl[]
}

export interface StopLine {
  /** lane coordinate of the stop line (m from the lane's start) */
  s: number
  j: Junction
  /** 'signal' (phase A or B) or 'yield' (gives way to higher priority) or 'priority' (records passes only) */
  kind: 'signalA' | 'signalB' | 'yield' | 'priority'
}

export interface LaneControl {
  lane: Lane
  stops: StopLine[]
  capacity: number
  /** the simulated cars, for the current density (see laneSim) */
  sim: LaneSim | null
}

export interface Junctions {
  list: Junction[]
  lanes: Map<Lane, LaneControl>
  /** roads in evaluation order: priority first */
  order: Road[]
  /** the density the lane simulations were made for */
  key: string
}

const cache = new WeakMap<Network, Junctions>()

function bearing(r: Road, i: number): number {
  const a = Math.max(0, i - 1), b = Math.min(r.x.length - 1, i + 1)
  return Math.atan2(r.y[b] - r.y[a], r.x[b] - r.x[a])
}

/** Junctions and per-lane stop lines for a network (built once, cached). */
export function junctionsOf(net: Network, seed: number): Junctions {
  const hit = cache.get(net)
  if (hit != null) return hit
  // shared vertices: identical projected coordinates on two or more roads
  const at = new Map<string, { r: Road; i: number }[]>()
  for (const r of net.roads) {
    if (r.cls === 'motorway' || r.cls === 'link') continue
    for (let i = 0; i < r.x.length; i++) {
      if (r.elev[i]) continue
      const k = `${Math.round(r.x[i] * 10)},${Math.round(r.y[i] * 10)}`
      let l = at.get(k)
      if (l == null) at.set(k, l = [])
      if (!l.some(e => e.r === r)) l.push({ r, i })
    }
  }
  const list: Junction[] = []
  const raw: { j: Junction; legs: { r: Road; i: number }[] }[] = []
  for (const legs of at.values()) {
    if (legs.length < 2) continue
    const x = legs[0].r.x[legs[0].i], y = legs[0].r.y[legs[0].i]
    // the main axis: the highest-ranked road through here
    const main = legs.reduce((a, b) => (RANK[b.r.cls] > RANK[a.r.cls] || (RANK[b.r.cls] === RANK[a.r.cls] && b.r.len > a.r.len) ? b : a))
    const axis = ((bearing(main.r, main.i) % Math.PI) + Math.PI) % Math.PI
    const majors = legs.filter(l => SIGNAL_CLASSES.has(l.r.cls)).length
    const signal = majors >= 2
    const id = list.length
    const h = (k: number): number => hash(seed, Math.round(x), Math.round(y), 77, k)
    const cycle = 70 + 30 * h(1)
    // progression: offsets follow distance along the main axis at ~12 m/s
    const along = x * Math.cos(axis) + y * Math.sin(axis)
    const offset = ((along / 12) % cycle + cycle) % cycle
    const j: Junction = { id, x, y, signal, cycle, greenA: cycle * (0.5 + 0.12 * (h(2) - 0.3)) - YELLOW - ALL_RED, offset, axis, passes: [], prio: [] }
    list.push(j)
    raw.push({ j, legs })
  }
  // stop lines per lane; legs of a junction closer than 30 m along a road merge
  // (a divided road crossed in two halves is one junction)
  const perRoad = new Map<Road, { u: number; j: Junction; phaseA: boolean; yields: boolean }[]>()
  for (const { j, legs } of raw) {
    const top = Math.max(...legs.map(l => RANK[l.r.cls]))
    const topRoads = legs.filter(l => RANK[l.r.cls] === top)
    // among equals the longest road has priority
    const prio = topRoads.reduce((a, b) => (b.r.len > a.r.len ? b : a)).r
    for (const l of legs) {
      const u = l.r.cum[l.i]
      const b = ((bearing(l.r, l.i) % Math.PI) + Math.PI) % Math.PI
      let d = Math.abs(b - j.axis); d = Math.min(d, Math.PI - d)
      const phaseA = d < Math.PI / 4
      const yields = !j.signal && l.r !== prio && (RANK[l.r.cls] < top || topRoads.length > 1)
      let arr = perRoad.get(l.r)
      if (arr == null) perRoad.set(l.r, arr = [])
      arr.push({ u, j, phaseA, yields })
    }
  }
  const lanes = new Map<Lane, LaneControl>()
  for (const [r, arr] of perRoad) {
    arr.sort((a, b) => a.u - b.u)
    const merged: typeof arr = []
    for (const e of arr) {
      const last = merged[merged.length - 1]
      if (last != null && e.u - last.u < 30) {
        // keep the stronger control (signal over yield over priority)
        if (e.j.signal && !last.j.signal) merged[merged.length - 1] = e
        else if (e.yields && !last.yields && !last.j.signal) merged[merged.length - 1] = e
        continue
      }
      merged.push(e)
    }
    for (const lane of r.lanes) {
      const stops: StopLine[] = []
      for (const e of merged) {
        // stop line: a little before the junction centre, in the lane's travel coordinate
        const setback = e.j.signal ? 9 : 6
        const sj = lane.dir > 0 ? e.u : r.len - e.u
        const s = sj - setback
        if (s < 15 || sj > r.len - 2) continue
        const kind: StopLine['kind'] = e.j.signal ? (e.phaseA ? 'signalA' : 'signalB') : e.yields ? 'yield' : 'priority'
        stops.push({ s, j: e.j, kind })
      }
      stops.sort((a, b) => a.s - b.s)
      if (stops.length === 0) continue
      // service rate (cars/s) of the tightest control, for thinning the flow
      let cap = Infinity
      for (const st of stops) {
        if (st.kind === 'priority') continue
        if (st.kind === 'yield') { cap = Math.min(cap, 0.12); continue }
        const green = st.kind === 'signalA' ? st.j.greenA + YELLOW / 2 : st.j.cycle - st.j.greenA - 2 * (YELLOW + ALL_RED) + YELLOW / 2
        // a queue crosses the line one car per TAU + spacing / v
        const n = Math.max(1, (green - REACT - smoothWindow(lane.speed) / 2) / (TAU + 7.5 / lane.speed))
        cap = Math.min(cap, n / st.j.cycle)
      }
      const ctl: LaneControl = { lane, stops, capacity: cap, sim: null }
      for (const st of stops) if (st.kind === 'priority') st.j.prio.push(ctl)
      lanes.set(lane, ctl)
    }
  }
  // priority roads first, so yielding roads see their passing times
  const order = [...net.roads].sort((a, b) => RANK[b.cls] - RANK[a.cls] || b.len - a.len)
  const out: Junctions = { list, lanes, order, key: '' }
  cache.set(net, out)
  return out
}

/** Is phase A (or B) allowed to go at time t? Yellow counts as go for its first half. */
function phaseOpen(j: Junction, a: boolean, t: number): boolean {
  const c = (((t - j.offset) % j.cycle) + j.cycle) % j.cycle
  const gA = j.greenA, endA = gA + YELLOW / 2
  const bStart = gA + YELLOW + ALL_RED, bEnd = j.cycle - ALL_RED - YELLOW / 2
  return a ? c < endA : c >= bStart && c < bEnd
}

/** next green start for a phase at or after t */
function nextGreen(j: Junction, a: boolean, t: number): number {
  const c = (((t - j.offset) % j.cycle) + j.cycle) % j.cycle
  const start = a ? 0 : j.greenA + YELLOW + ALL_RED
  let d = start - c
  if (d < 0) d += j.cycle
  return t + d
}

/** first time ≥ t0 with no priority pass within [t - GAP_BEFORE, t + GAP_AFTER] */
function nextGap(j: Junction, t0: number): number {
  const P = j.passes
  let t = t0
  // passes are sorted: start at the first that could matter
  let lo = 0, hi = P.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (P[m] <= t - GAP_AFTER) lo = m + 1; else hi = m }
  for (let i = lo; i < P.length; i++) {
    const p = P[i]
    if (p >= t + GAP_BEFORE) break
    if (p > t - GAP_AFTER) t = p + GAP_AFTER
  }
  return t
}

function addPass(j: Junction, t: number): void {
  const P = j.passes
  let i = P.length
  while (i > 0 && P[i - 1] > t) i--
  P.splice(i, 0, t)
}

/** averaging window (s): pull-away and braking at about v / W ≈ 1.8 m/s² */
export function smoothWindow(v: number): number {
  return Math.min(9, Math.max(3, v / 1.8))
}

// --- piecewise-linear paths ---------------------------------------------------
// A path is knots (T[i], X[i]), non-decreasing in both; before the first knot
// and after the last it runs on at speed v.

function pathAt(T: ArrayLike<number>, X: ArrayLike<number>, n: number, v: number, t: number): number {
  if (t <= T[0]) return X[0] + v * (t - T[0])
  if (t >= T[n - 1]) return X[n - 1] + v * (t - T[n - 1])
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m }
  const d = T[hi] - T[lo]
  return d > 1e-9 ? X[lo] + (X[hi] - X[lo]) * (t - T[lo]) / d : X[hi]
}

/** ∫ path dt over [a, b] */
function pathIntegral(T: ArrayLike<number>, X: ArrayLike<number>, n: number, v: number, a: number, b: number): number {
  let sum = 0
  let t0 = a
  let x0 = pathAt(T, X, n, v, a)
  let lo = 0, hi = n
  while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] <= a) lo = m + 1; else hi = m }
  for (let i = lo; i < n && T[i] < b; i++) {
    sum += (T[i] - t0) * (x0 + X[i]) / 2
    t0 = T[i]; x0 = X[i]
  }
  sum += (b - t0) * (x0 + pathAt(T, X, n, v, b)) / 2
  return sum
}

/** slope of the path just after t */
function pathSlope(T: ArrayLike<number>, X: ArrayLike<number>, n: number, v: number, t: number): number {
  if (t < T[0] || t >= T[n - 1]) return v
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m }
  const d = T[hi] - T[lo]
  return d > 1e-9 ? (X[hi] - X[lo]) / d : 0
}

/** first time the path reaches x */
function pathReach(T: ArrayLike<number>, X: ArrayLike<number>, n: number, v: number, x: number): number {
  if (x <= X[0]) return T[0] - (X[0] - x) / v
  if (x > X[n - 1]) return T[n - 1] + (x - X[n - 1]) / v
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (X[m] < x) lo = m; else hi = m }
  const d = X[hi] - X[lo]
  return d > 1e-9 ? T[lo] + (T[hi] - T[lo]) * (x - X[lo]) / d : T[hi]
}

/** one simulated car: its whole path through the lane */
interface CarPath { te: number; k: number; len: number; T: Float64Array; X: Float64Array; n: number; out: number }

/** a lane's cars for one density, from a fixed start time on (so every frame, the export and the engine agree) */
export interface LaneSim {
  v: number; pres: number; len: number
  cars: CarPath[]
  /** enumeration cursor: conveyor lap and index of the next car */
  m: number; k: number
  /** cars entering from here on are simulated */
  t0: number
}

/** junction box: from the stop line to where a car is clear of the crossing road (m) */
const BOX = 20

/** the simulations start this long before the traffic clock's start (3600 s), with no car ahead of the first */
const WARMUP = 900

/** Per-frame: drop the lane simulations when the density changed. */
export function beginFrame(J: Junctions, key: string): void {
  if (J.key === key) return
  J.key = key
  for (const c of J.lanes.values()) c.sim = null
  for (const j of J.list) j.passes.length = 0
}

/** The lane's simulation for this speed and presence threshold (made on first use). */
export function laneSim(c: LaneControl, v: number, pres: number, len: number, tStart: number): LaneSim {
  let sim = c.sim
  if (sim == null || sim.v !== v || sim.pres !== pres || tStart < sim.t0) {
    // long enough for the first cars to have crossed the whole lane, lights and all
    let warm = len / v + 120
    for (const st of c.stops) if (st.kind !== 'priority') warm += 0.7 * st.j.cycle
    const t0 = Math.min(3600, tStart) - Math.max(WARMUP, warm)
    const L = c.lane
    sim = { v, pres, len, cars: [], m: Math.floor((t0 * v) / L.loop) - 1, k: 0, t0 }
    c.sim = sim
  }
  return sim
}

/** Simulate the lane's cars entering up to teMax. */
export function ensureLane(c: LaneControl, sim: LaneSim, teMax: number): void {
  const L = c.lane, N = L.off.length
  if (N === 0) return
  for (let guard = 0; guard < 100000; guard++) {
    const k = sim.k > 0 ? sim.k - 1 : N - 1
    const m = sim.k > 0 ? sim.m : sim.m + 1
    const te = (m * L.loop - L.off[k]) / sim.v
    if (te > teMax) return
    sim.k = k; sim.m = m
    if (te < sim.t0 || L.pres[k] > sim.pres) continue
    simulateCar(c, sim, te, k)
  }
}

function simulateCar(c: LaneControl, sim: LaneSim, te: number, k: number): void {
  const v = sim.v
  const W = smoothWindow(v)
  const carLen = VEHICLES[c.lane.type[k]].len
  // (fresh arrays: a give-way line may simulate another lane mid-way)
  const T: number[] = [], X: number[] = []
  let n = 0
  T[n] = te; X[n] = 0; n++
  // 1. free run, then the car ahead's path shifted back (once caught, it
  //    follows: the shifted path never runs faster than v)
  const lead = sim.cars.length > 0 ? sim.cars[sim.cars.length - 1] : null
  if (lead != null) {
    const d = (lead.len + carLen) / 2 + QUEUE_GAP
    const PT = lead.T, PX = lead.X, pn = lead.n
    const Lf = (tt: number): number => pathAt(PT, PX, pn, v, tt - TAU) - d
    // first time the free run reaches the shifted path (f − L never decreases)
    let tc = Infinity
    if (Lf(te) <= 0) tc = te
    else {
      let ta = te
      for (let i = 0; i < pn; i++) {
        const tb = PT[i] + TAU
        if (tb <= ta) continue
        if (v * (tb - te) >= Lf(tb)) {
          const fa = v * (ta - te) - Lf(ta), fb = v * (tb - te) - Lf(tb)
          tc = fb - fa > 1e-9 ? ta + (tb - ta) * (-fa) / (fb - fa) : tb
          break
        }
        ta = tb
      }
      // beyond the leader's last knot both run at v: no crossing
    }
    if (tc < Infinity) {
      if (tc > te) { T[n] = tc; X[n] = v * (tc - te); n++ } else X[0] = Lf(te)
      for (let i = 0; i < pn; i++) {
        const tk = PT[i] + TAU
        if (tk <= T[n - 1]) continue
        T[n] = tk; X[n] = PX[i] - d; n++
      }
    }
  }
  // 2. stop lines in order: a red light / stop sign holds the car at the line
  for (const st of c.stops) {
    const a = pathReach(T, X, n, v, st.s)
    if (st.kind === 'priority') { addPass(st.j, a + 0.6); continue }
    // don't block the box: following a moving car it clears the box in
    // (BOX + len/2) / v; only a stalled queue beyond the junction holds it
    let hold = -Infinity
    if (lead != null) {
      const d = (lead.len + carLen) / 2 + QUEUE_GAP
      const clear = pathReach(lead.T, lead.X, lead.n, v, st.s + BOX + carLen / 2 + d) + TAU
      const room = clear - (BOX + carLen / 2) / v
      if (room > a + 0.3) hold = room
    }
    if (st.kind === 'signalA' || st.kind === 'signalB') {
      const A = st.kind === 'signalA'
      const go = Math.max(a, hold)
      if (!phaseOpen(st.j, A, go)) hold = nextGreen(st.j, A, go) + REACT
    } else if (st.kind === 'yield') {
      const ready = Math.max(a + STOP_SIGN, hold) + 1
      // the priority traffic up to then must be known
      for (const pc of st.j.prio) if (pc.sim != null) ensureLane(pc, pc.sim, ready + 30)
      hold = nextGap(st.j, ready) - 1
    }
    if (!(hold > a)) continue
    // the held path: st.s from a until h, then on at v until it meets the old path
    const h = hold + W / 2
    let tm = Infinity
    {
      let j = 0
      while (j < n && T[j] <= h) j++
      let ta = h
      for (; j < n; j++) {
        const tb = T[j]
        const fb = st.s + v * (tb - h) - pathAt(T, X, n, v, tb)
        if (fb >= 0) {
          const fa = st.s + v * (ta - h) - pathAt(T, X, n, v, ta)
          tm = fb - fa > 1e-9 ? ta + (tb - ta) * (-fa) / (fb - fa) : tb
          break
        }
        ta = tb
      }
    }
    // splice: knots before a, (a, s), (h, s), (tm, V(tm)), the old knots after tm
    let kA = 0
    while (kA < n && T[kA] < a) kA++
    const tail: number[] = [], tailX: number[] = []
    if (tm < Infinity) for (let i = 0; i < n; i++) if (T[i] > tm) { tail.push(T[i]); tailX.push(X[i]) }
    n = kA
    if (n === 0 || a > T[n - 1] + 1e-9) { T[n] = a; X[n] = st.s; n++ } else X[n - 1] = st.s
    T[n] = h; X[n] = st.s; n++
    if (tm < Infinity) {
      if (tm > h + 1e-9) { T[n] = tm; X[n] = st.s + v * (tm - h); n++ }
      for (let i = 0; i < tail.length; i++) { T[n] = tail[i]; X[n] = tailX[i]; n++ }
    }
  }
  const out = pathReach(T, X, n, v, sim.len + 30)
  sim.cars.push({ te, k, len: carLen, T: Float64Array.from(T.slice(0, n)), X: Float64Array.from(X.slice(0, n)), n, out })
  // keep memory bounded on very long timelapses: cars long gone are dropped
  // (scrubbing back before them rebuilds the lane from its start)
  if (sim.cars.length > 6000) {
    const drop = sim.cars.length - 3000
    sim.t0 = sim.cars[drop].te
    sim.cars.splice(0, drop)
  }
}

export interface CarMotion { s: number; braking: boolean; k: number; /** entry time: identifies the car */ te: number }

/** Visit the lane's cars that are on the lane at time t (front first). */
export function laneCars(c: LaneControl, sim: LaneSim, t: number, visit: (m: CarMotion) => void, out: CarMotion): void {
  const v = sim.v
  const W = smoothWindow(v)
  ensureLane(c, sim, t)
  const cars = sim.cars
  // cars leave in the order they came: first car still on the lane
  let lo = 0, hi = cars.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (cars[m].out < t - W / 2) lo = m + 1; else hi = m }
  for (let i = lo; i < cars.length; i++) {
    const p = cars[i]
    if (p.te > t + W / 2) break
    const s = pathIntegral(p.T, p.X, p.n, v, t - W / 2, t + W / 2) / W
    if (s > sim.len || s < -20) continue
    const accel = pathSlope(p.T, p.X, p.n, v, t + W / 2 - 1e-6) - pathSlope(p.T, p.X, p.n, v, t - W / 2)
    const speed = (pathAt(p.T, p.X, p.n, v, t + W / 2) - pathAt(p.T, p.X, p.n, v, t - W / 2)) / W
    out.s = s; out.k = p.k; out.te = p.te
    out.braking = accel < -0.1 || speed < 0.3
    visit(out)
  }
}
