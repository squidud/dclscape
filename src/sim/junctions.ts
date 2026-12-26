/**
 * Junction control for road traffic: traffic signals where major roads cross,
 * stop / give-way where a minor road meets a bigger one, and queues behind the
 * stop line with smooth braking and pull-away.
 *
 * Everything is a closed-form function of the timeline time (no state carried
 * between frames), so preview, export and the engine's traffic records agree.
 *
 * Junctions are where two roads share an OSM node. A road over or under another
 * shares none with it, so they never stop each other's traffic; roads that split,
 * merge or cross up on a bridge or a viaduct do. On motorways nothing crosses:
 * there roads only part and come together.
 *
 * Motion is Newell's car-following model: a car's path is the lower envelope
 * of its free run and the car ahead's path shifted back by (TAU s, one car
 * length + gap). A red light (or a stop sign until there is a gap) is a
 * stopped car at the line. Paths are piecewise linear (speed 0 or v); what is
 * drawn is the path averaged over a short window, which gives smooth braking
 * and pull-away and, being linear, keeps the no-overlap guarantee.
 * Yielding lanes wait for a gap in the passing times recorded by the roads
 * they give way to, which are always evaluated first (higher priority).
 *
 * Turning cars. Lanes are simulated in a fixed order (bigger roads first), and
 * a lane never depends on a later one, so there are two ways to change roads:
 *  - onto a later lane: the car is put into that lane's flow there, and the
 *    lane's own cars follow it (insertTurners). The road it left goes on as if
 *    it had driven straight, which keeps the order.
 *  - onto an earlier lane, whose flow is already settled: the car waits for
 *    one of that lane's cars that has not shown itself yet (it starts at the
 *    junction, or was kept out of sight for this) and carries on as that car.
 * Nobody turns when there is no room; then the car goes straight on.
 */
import { VEHICLES, pathPoint, type Lane, type Network, type Road, type RoadClass } from './ground'
import { hash } from './traffic'

const RANK: Record<RoadClass, number> = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, link: 1, residential: 1 }
const SIGNAL_CLASSES = new Set<RoadClass>(['trunk', 'primary', 'secondary', 'tertiary'])

/** car-following: start-wave delay per car (s) and the gap kept at standstill (m) */
const TAU = 1.2
const QUEUE_GAP = 2.4
const REACT = 1.0
const YELLOW = 3, ALL_RED = 2
/** a yielding car needs this clear time either side of its crossing (s) */
const GAP_BEFORE = 2.5, GAP_AFTER = 3.5, LET_IN = 40
/** Where cars wait before a crossing: this far (m) from its outermost lane to their bumper, at lights (behind the crosswalk) and at a stop sign. */
const LINE_SIGNAL = 5, LINE_YIELD = 1.8
/** half a car, and half a car's lane (m) */
const CAR_HALF = 2.35, LANE_HALF = 1.7
/** how a standing car pulls away, as it is drawn (m/s²) */
const PULL = 1.8
/** a stop sign: the shortest halt (s) */
const STOP_SIGN = 1.2
/** turning: how fast through the curve (m/s), and how far from the crossing the curve starts and ends (m) */
const TURN_V = { near: 6.5, far: 7.5, on: 99 }, TURN_R = { near: 7, far: 10, on: 8 }
/** how many cars turn at a crossing, of those in the lane they turn from */
const TURN_P = { near: 0.34, far: 0.28 }
/** share of a lane's capacity that may be used */
const SERVED = 0.75
/** longer vehicles only go straight on */
const TURN_MAX = 7
/** pulling away and slowing down for a turn (m/s²) */
const TURN_ACC = 2.4, TURN_DEC = 1.8
/** share of a lane's cars kept out of sight until a car from a side road takes their place, and how long one waits for that (s) */
const HIDDEN = 0.12, PATIENCE = 7
/** the same where the road simply goes on: there, cars roll up to the end one behind the other */
const PATIENCE_ON = 3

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
  /** the lanes with priority here (yielding cars make sure these are simulated far enough) */
  prio: { c: LaneControl; st: StopLine }[]
}

export interface StopLine {
  /** lane coordinate of the stop line (m from the lane's start) */
  s: number
  /** the last crossing it covers (roads less than 30 m apart are crossed in one go) */
  to: number
  /** how far past the line a car is clear of the crossing lanes (m) */
  box: number
  j: Junction
  /** 'yield': the crossings it gives way at, and the clear time it needs before and after a passing car (s) */
  give: { j: Junction; before: number; after: number }[]
  /** 'signal' (phase A or B) or 'yield' (gives way to higher priority) or 'priority' (records passes only) */
  kind: 'signalA' | 'signalB' | 'yield' | 'priority'
  /** when the simulated cars cross the line, in order; and, of a priority road, when they pass for those who wait */
  times: number[]; passes: number[]
}

/** A way from one lane to another through a junction. */
export interface Turn {
  from: LaneControl; to: LaneControl
  /** 'near' towards the kerb (right where traffic drives right), 'far' across the oncoming lanes, 'on' where one road ends and another goes on */
  kind: 'near' | 'far' | 'on'
  /** leaves `from` at sL and is on `to` from sJ on (m along each lane) */
  sL: number; sJ: number
  /** the curve in between */
  px: Float64Array; py: Float64Array; cum: Float64Array; len: number
  /** the line on `from` where the car waits, and on `to` where that lane's own cars wait for it */
  stop: StopLine | null; sHold: number
  /** chance that a car takes it, given that it took none before; and of all the lane's cars */
  p: number; share: number
  /** `from` ends here */
  atEnd: boolean
  /** lines of the oncoming lanes it cuts across */
  cross: { c: LaneControl; st: StopLine }[]
  /** cars that would like to take it, in order, and how many of them were dealt with (turns onto later lanes) */
  queue: Wish[]; next: number
  /** cars of `to` whose place can be taken, in order, and the first still worth a look (turns onto earlier lanes) */
  slots: CarPath[]; slot: number
}

interface Wish { car: CarPath; run: TurnRun; /** about when it gets there */ q: number }

/** One car's way through a turn, as distance along the curve over time (negative: still before it). */
export interface TurnRun {
  turn: Turn
  /** slows down from tB (distance sigB, speed uB) to reach the curve at tL with speed uL */
  tB: number; sigB: number; uB: number
  tL: number; uL: number
  /** in step with the other lane's flow from tJ (distance sigJ, speed uJ) */
  tJ: number; sigJ: number; uJ: number
}

/** a junction where cars from earlier lanes come in; `sHold`: where the lane's own cars wait for them */
interface FeedPoint { turns: Turn[]; sHold: number; /** the last car past it */ last: CarPath | null; /** cars past it lately beyond what the lights ahead can serve, as of time `at` */ load: number; at: number }
type LaneEvent = { s: number; stop: StopLine } | { s: number; feed: FeedPoint } | { s: number; join: Turn }

export interface LaneControl {
  lane: Lane
  road: Road
  /** place in the order of simulation */
  rank: number
  stops: StopLine[]
  /** turns out of this lane, by sL */
  exits: Turn[]
  /** turns into it from later lanes */
  joins: Turn[]
  /** stop lines and places where cars from earlier lanes come in, by s */
  events: LaneEvent[]
  capacity: number
  /** Where the road begins or ends in a crossing: cars that come from nowhere show from here on, and those that go nowhere up to here (m). */
  from: number; till: number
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
  /** cars before this time were dropped (long timelapses) */
  dropped: number
  /** when old cars are next cleared away */
  tidy: number
  /** how far the lanes are worked out */
  to: number
}


function bearing(r: Road, i: number): number {
  const a = Math.max(0, i - 1), b = Math.min(r.x.length - 1, i + 1)
  return Math.atan2(r.y[b] - r.y[a], r.x[b] - r.x[a])
}

/** Junctions and per-lane stop lines for a network (built once, cached). */
export function junctionsOf(net: Network, seed: number): Junctions {
  // shared vertices
  const at = new Map<number, { r: Road; i: number }[]>()
  for (const r of net.roads) {
    for (let i = 0; i < r.x.length; i++) {
      const k = r.node[i]
      if (k === 0) continue
      let l = at.get(k)
      if (l == null) at.set(k, l = [])
      if (!l.some(e => e.r === r)) l.push({ r, i })
    }
  }
  const list: Junction[] = []
  const raw: { j: Junction; legs: { r: Road; i: number }[]; joint: boolean }[] = []
  const isEnd = (l: { r: Road; i: number }): boolean => l.i === 0 || l.i === l.r.x.length - 1
  for (const legs of at.values()) {
    if (legs.length < 2) continue
    const x = legs[0].r.x[legs[0].i], y = legs[0].r.y[legs[0].i]
    // the main axis: the highest-ranked road through here
    const main = legs.reduce((a, b) => (RANK[b.r.cls] > RANK[a.r.cls] || (RANK[b.r.cls] === RANK[a.r.cls] && b.r.len > a.r.len) ? b : a))
    const axis = ((bearing(main.r, main.i) % Math.PI) + Math.PI) % Math.PI
    const majors = legs.filter(l => SIGNAL_CLASSES.has(l.r.cls)).length
    // one road simply going on under another class, or splitting in two carriageways, crosses nothing
    const motorway = legs.some(l => l.r.cls === 'motorway' && !isEnd(l))
    const joint = (motorway || legs.every(l => { let d = Math.abs(((bearing(l.r, l.i) % Math.PI) + Math.PI) % Math.PI - axis); d = Math.min(d, Math.PI - d); return d < 0.6 }))
      && legs.filter(l => !isEnd(l)).length < 2
    if (motorway && !joint) continue
    const signal = majors >= 2 && !joint
    const id = list.length
    const h = (k: number): number => hash(seed, Math.round(x), Math.round(y), 77, k)
    const cycle = 70 + 30 * h(1)
    // progression: offsets follow distance along the main axis at ~12 m/s
    const along = x * Math.cos(axis) + y * Math.sin(axis)
    const offset = ((along / 12) % cycle + cycle) % cycle
    const j: Junction = { id, x, y, signal, cycle, greenA: cycle * (0.5 + 0.12 * (h(2) - 0.3)) - YELLOW - ALL_RED, offset, axis, prio: [] }
    list.push(j)
    raw.push({ j, legs, joint })
  }
  // lights less than 30 m apart along a road work as one (a divided road is crossed in two halves)
  const near = new Map<Road, { u: number; k: number }[]>()
  raw.forEach(({ j, legs, joint }, k) => {
    if (joint || !j.signal) return
    for (const l of legs) { const u = l.r.cum[l.i], arr = near.get(l.r); if (arr == null) near.set(l.r, [{ u, k }]); else arr.push({ u, k }) }
  })
  const up = raw.map((_, k) => k)
  const rootOf = (k: number): number => { while (up[k] !== k) k = up[k] = up[up[k]]; return k }
  for (const arr of near.values()) {
    arr.sort((a, b) => a.u - b.u)
    for (let q = 1; q < arr.length; q++) if (arr[q].u - arr[q - 1].u < 30) { const a = rootOf(arr[q - 1].k), b = rootOf(arr[q].k); up[Math.max(a, b)] = Math.min(a, b) }
  }
  raw.forEach(({ j }, k) => { const o = raw[rootOf(k)].j; if (o !== j) { j.cycle = o.cycle; j.greenA = o.greenA; j.offset = o.offset; j.axis = o.axis } })
  // stop lines per lane; legs of a junction closer than 30 m along a road merge
  interface Leg { u: number; j: Junction; phaseA: boolean; yields: boolean; /** how far the crossing lanes reach, towards the road's start and its end */ lo: number; hi: number }
  const perRoad = new Map<Road, Leg[]>()
  // branches: from where on their cars show, at the road's start and before its end
  const branch = new Map<Road, [number, number]>()
  for (const { j, legs, joint } of raw) {
    if (joint) {
      const through = legs.find(l => !isEnd(l))
      if (through != null) for (const l of legs) if (l !== through) {
        const b = branch.get(l.r) ?? [0, 0]
        b[l.i === 0 ? 0 : 1] = clearOf(l.r, l.i, through.r, through.i)
        branch.set(l.r, b)
      }
      continue
    }
    const top = Math.max(...legs.map(l => RANK[l.r.cls]))
    const topRoads = legs.filter(l => RANK[l.r.cls] === top)
    // among equals the longest road has priority
    const prio = topRoads.reduce((a, b) => (b.r.len > a.r.len ? b : a)).r
    for (const l of legs) {
      const u = l.r.cum[l.i], h = bearing(l.r, l.i)
      const b = ((h % Math.PI) + Math.PI) % Math.PI
      let d = Math.abs(b - j.axis); d = Math.min(d, Math.PI - d)
      // (roads that cross at a slant must not get green together)
      const phaseA = d < 0.5
      const yields = !j.signal && l.r !== prio && (RANK[l.r.cls] < top || topRoads.length > 1)
      let lo = 0, hi = 0
      for (const x of legs) {
        const sin = Math.sin(bearing(x.r, x.i) - h)
        if (x.r === l.r || Math.abs(sin) < 0.5) continue
        // the crossing road's lanes, along this road
        for (const q of x.r.lanes) { const at = q.dir * q.offset / sin, w = LANE_HALF / Math.abs(sin); lo = Math.max(lo, w - at); hi = Math.max(hi, w + at) }
      }
      let arr = perRoad.get(l.r)
      if (arr == null) perRoad.set(l.r, arr = [])
      arr.push({ u, j, phaseA, yields, lo, hi })
    }
  }
  // priority roads first, so yielding roads see their passing times
  const order = [...net.roads].sort((a, b) => RANK[b.cls] - RANK[a.cls] || b.len - a.len)
  const lanes = new Map<Lane, LaneControl>()
  const met = new Set<Road>()
  for (const { legs } of raw) for (const l of legs) met.add(l.r)
  for (const r of order) {
    if (!met.has(r)) continue
    const merged: { u: number; lead: Leg; all: Leg[] }[] = []
    for (const e of (perRoad.get(r) ?? []).sort((a, b) => a.u - b.u)) {
      const last = merged[merged.length - 1]
      if (last != null && e.u - last.u < 30) {
        // the stronger control counts (signal over yield over priority)
        last.all.push(e)
        if ((e.j.signal && !last.lead.j.signal) || (e.yields && !last.lead.yields && !last.lead.j.signal)) { last.lead = e; last.u = e.u }
        continue
      }
      merged.push({ u: e.u, lead: e, all: [e] })
    }
    for (const lane of r.lanes) {
      const stops: StopLine[] = [], fwd = lane.dir > 0
      const at = (e: Leg): number => fwd ? e.u : r.len - e.u
      const br = branch.get(r)
      let from = br?.[fwd ? 0 : 1] ?? 0, till = br != null && br[fwd ? 1 : 0] > 0 ? r.len - br[fwd ? 1 : 0] : Infinity
      for (const e of perRoad.get(r) ?? []) {
        if (at(e) < 1) from = Math.max(from, fwd ? e.hi : e.lo)
        if (at(e) > r.len - 1) till = Math.min(till, r.len - (fwd ? e.lo : e.hi))
      }
      for (const { lead, all } of merged) {
        const first = (l: Leg[]): Leg => l.reduce((a, b) => at(b) < at(a) ? b : a)
        const to = Math.max(...all.map(at))
        // who only passes: the line just notes when
        for (const e of all) if (!e.j.signal && !e.yields && at(e) - 6 >= 15) stops.push({ s: at(e) - 6, to: e === first(all) || !(lead.j.signal || lead.yields) ? to : at(e), box: 20, j: e.j, give: [], kind: 'priority', times: [], passes: [] })
        if (!lead.j.signal && !lead.yields) continue
        // waits before the first of them, clear of its lanes, and passes them all
        const here = all.filter(e => lead.j.signal ? e.j.signal : e.yields), e = first(here), old = e.j.signal ? 9 : 6
        if (at(e) - old < 15) {
          // too close to the road's start to stop there
          from = Math.max(from, ...here.map(q => at(q) + (fwd ? q.hi : q.lo)))
          continue
        }
        const line = (q: Leg): number => at(q) - Math.min(24, Math.max(old, (fwd ? q.lo : q.hi) + (q.j.signal ? LINE_SIGNAL : LINE_YIELD) + CAR_HALF))
        const s = Math.max(12, Math.min(...here.map(line)))
        const box = Math.max(...here.map(q => at(q) + Math.max(11, (fwd ? q.hi : q.lo) + CAR_HALF + 2))) - s
        const give = lead.j.signal ? [] : here.map(q => {
          const sees = (d: number): number => Math.sqrt(2 * Math.max(0, d) / PULL) - 1
          return { j: q.j, before: Math.max(GAP_BEFORE, sees(at(q) + (fwd ? q.hi : q.lo) + CAR_HALF - s) + 0.6), after: GAP_AFTER - (sees(at(q) - s) - sees(at(e) - s)) }
        })
        stops.push({ s, to, box, j: e.j, give, kind: e.j.signal ? (e.phaseA ? 'signalA' : 'signalB') : 'yield', times: [], passes: [] })
      }
      stops.sort((a, b) => a.s - b.s)
      // service rate (cars/s) of the tightest control, for thinning the flow
      let cap = Infinity
      for (const st of stops) {
        if (st.kind === 'priority') continue
        if (st.kind === 'yield') { cap = Math.min(cap, 0.12); continue }
        const green = st.kind === 'signalA' ? st.j.greenA + YELLOW / 2 : st.j.cycle - st.j.greenA - 2 * (YELLOW + ALL_RED) + YELLOW / 2
        // a queue crosses the line one car per TAU + spacing / v
        const n = Math.max(1, (green - REACT - smoothWindow(lane.speed) / 2) / (TAU + 7.5 / lane.speed))
        // with the next light close by, what fits in between counts too
        const next = stops.find(q => q.s > st.s && q.kind !== 'priority')
        const room = next == null ? Infinity : 1.5 * (next.s - st.s - st.box) / 7.5
        cap = Math.min(cap, Math.max(0.6 * n, Math.min(n, room)) / st.j.cycle)
      }
      const ctl: LaneControl = { lane, road: r, rank: 0, stops, exits: [], joins: [], events: stops.map(st => ({ s: st.s, stop: st })), capacity: cap, from, till, sim: null }
      for (const st of stops) if (st.kind === 'priority') st.j.prio.push({ c: ctl, st })
      lanes.set(lane, ctl)
    }
  }
  const out: Junctions = { list, lanes, order, key: '', dropped: -Infinity, tidy: -Infinity, to: -Infinity }
  const ways: Way[] = []
  for (const { legs } of raw) for (const a of legs) for (const b of legs) if (a.r !== b.r) findWays(out, net, a, b, ways)
  rankLanes(out, ways)
  for (const w of ways) addTurn(out, w)
  for (const c of lanes.values()) {
    c.exits.sort((a, b) => a.sL - b.sL)
    // where the road ends somebody has to go somewhere: the chances there add up to 1
    const last = c.exits.filter(e => e.atEnd)
    let sum = last.reduce((x, e) => x + e.p, 0)
    for (const e of last) { const p = e.p; e.p = sum > 1e-6 ? Math.min(1, p / sum) : 1; sum -= p }
    let left = 1
    for (const e of c.exits) { e.share = left * e.p; left *= 1 - e.p }
    c.events.sort((a, b) => a.s - b.s)
  }
  return out
}

const _p = { x: 0, y: 0, z: 0 }
/** Where one road branches off another at a slant: how far along it, from vertex i on, a car is clear of the other's lanes (m). */
function clearOf(r: Road, i: number, o: Road, k: number): number {
  const u0 = r.cum[i], fwd = i === 0, wide = Math.max(...o.lanes.map(l => Math.abs(l.offset))) + LANE_HALF + 1
  for (let d = 0; d < 80 && d < r.len; d += 2) {
    pathPoint(r, fwd ? u0 + d : u0 - d, 1, 0, _p)
    let near = Infinity
    for (let q = Math.max(0, k - 12); q < Math.min(o.x.length - 1, k + 12); q++) {
      const ax = o.x[q], ay = o.y[q], bx = o.x[q + 1] - ax, by = o.y[q + 1] - ay
      const f = Math.max(0, Math.min(1, ((_p.x - ax) * bx + (_p.y - ay) * by) / Math.max(1e-6, bx * bx + by * by)))
      near = Math.min(near, Math.hypot(_p.x - ax - f * bx, _p.y - ay - f * by))
    }
    if (near > wide) return d
  }
  return 80
}

function lanePoint(c: LaneControl, s: number, out: { x: number; y: number; z: number; sun?: number; sky?: number }): boolean {
  return pathPoint(c.road, c.lane.dir > 0 ? s : c.road.len - s, c.lane.dir, c.lane.offset, out)
}

interface Way { from: LaneControl; to: LaneControl; kind: Turn['kind']; right: number; sA: number; sB: number; uA: number; uB: number; p: number; atEnd: boolean; /** where a road parts from another or joins it at a slant: how far from the node its middle reaches the other's lane (m; before the node: below 0) */ off: number }

/** The order of simulation: bigger roads first, and where a road goes on under another name or joins another at a slant the part cars come from first. */
function rankLanes(J: Junctions, ways: Way[]): void {
  const before = new Map<LaneControl, LaneControl[]>()
  for (const w of ways) {
    if (w.kind !== 'on') continue
    const list = before.get(w.to)
    if (list == null) before.set(w.to, [w.from]); else list.push(w.from)
  }
  // and those with the right of way before those who wait for them
  for (const c of J.lanes.values()) for (const st of c.stops) for (const g of st.give) for (const q of g.j.prio) {
    if (RANK[q.c.road.cls] !== RANK[c.road.cls] || q.c.road === c.road) continue
    const list = before.get(c)
    if (list == null) before.set(c, [q.c]); else list.push(q.c)
  }
  const state = new Map<LaneControl, number>()
  let rank = 0
  for (const first of J.lanes.values()) {
    const stack = [first]
    while (stack.length > 0) {
      const c = stack[stack.length - 1]
      if (state.get(c) === 2) { stack.pop(); continue }
      if (state.get(c) == null) {
        state.set(c, 1)
        let more = false
        for (const b of before.get(c) ?? []) if (state.get(b) == null) { stack.push(b); more = true }
        if (more) continue
      }
      state.set(c, 2)
      c.rank = rank++
      stack.pop()
    }
  }
}

/** The ways from road a to road b where they meet. */
function findWays(J: Junctions, net: Network, a: { r: Road; i: number }, b: { r: Road; i: number }, out: Way[]): void {
  const side = net.leftHand ? -1 : 1
  /** a road's lanes one way, from the middle of the road outwards */
  const group = (r: Road, dir: number): LaneControl[] => r.lanes.filter(l => l.dir === dir).sort((p, q) => side * (p.offset - q.offset)).map(l => J.lanes.get(l)!)
  const heading = (c: LaneControl, s0: number, s1: number): number => {
    lanePoint(c, s0, _p); const x = _p.x, y = _p.y
    lanePoint(c, s1, _p)
    return Math.atan2(_p.y - y, _p.x - x)
  }
  for (const da of [1, -1]) {
    const A = group(a.r, da)
    const uA = a.r.cum[a.i], sA = da > 0 ? uA : a.r.len - uA
    if (A.length === 0 || sA < 14) continue
    const atEnd = a.r.len - sA < 2
    for (const db of [1, -1]) {
      const B = group(b.r, db)
      const uB = b.r.cum[b.i], sB = db > 0 ? uB : b.r.len - uB
      if (B.length === 0 || b.r.len - sB < 40) continue
      let turn = heading(B[0], sB + 1, sB + 13) - heading(A[0], sA - 13, sA - 1)
      turn = Math.atan2(Math.sin(turn), Math.cos(turn))
      const abs = Math.abs(turn)
      // on the map a slip road starts and ends in the middle of the road it leaves or joins
      const parts = !atEnd && sB < 2 && abs < 0.8, merges = atEnd && sB > 2 && abs < 0.8
      if (parts || merges) { const w = slip(A, B, sA, sB, side, parts); if (w != null) out.push({ ...w, right: turn < 0 ? 1 : -1, sA, sB, uA, uB, atEnd }); continue }
      if (abs > 2.6 || (abs < 0.52 && !atEnd)) continue
      const right = turn < 0 ? 1 : -1
      const kind: Turn['kind'] = abs < 0.52 ? 'on' : right * side > 0 ? 'near' : 'far'
      const pairs: [LaneControl, LaneControl, number][] = []
      if (kind === 'near') pairs.push([A[A.length - 1], B[B.length - 1], 1])
      else if (kind === 'far') pairs.push([A[0], B[0], 1])
      else for (let i = 0; i < A.length; i++) {
        const lo = Math.floor(i * B.length / A.length), hi = Math.max(lo + 1, Math.floor((i + 1) * B.length / A.length))
        for (let k = lo; k < hi; k++) pairs.push([A[i], B[k], 1 / (hi - lo)])
      }
      for (const [from, to, part] of pairs) {
        const p = kind === 'on' ? 3 * part : TURN_P[kind] * (b.r.cls === 'residential' && a.r.cls !== 'residential' ? 0.4 : 1)
        out.push({ from, to, kind, right, sA, sB, uA, uB, p, atEnd, off: 0 })
      }
    }
  }
}

/** The way from a road into one that parts from it, or from one that joins it: by the lane on that side. */
function slip(A: LaneControl[], B: LaneControl[], sA: number, sB: number, side: number, parts: boolean): Pick<Way, 'from' | 'to' | 'kind' | 'p' | 'off'> | null {
  const big = parts ? A : B, small = parts ? B : A, s0 = parts ? sA : sB, step = parts ? 1 : -1, far = parts ? small[0].road.len - 45 : sA - 20
  /** how far to the right of the big road's middle the small one is, d metres from the node */
  const beside = (d: number): number => {
    const r = big[0].road, dir = big[0].lane.dir, s = s0 + step * d
    pathPoint(r, dir > 0 ? s : r.len - s, dir, 0, _p); const x = _p.x, y = _p.y
    pathPoint(r, dir > 0 ? s + 1 : r.len - s - 1, dir, 0, _p); const tx = _p.x - x, ty = _p.y - y, l = Math.hypot(tx, ty) || 1
    const q = small[0].road, sq = parts ? sB + d : sA - d
    pathPoint(q, small[0].lane.dir > 0 ? sq : q.len - sq, 1, 0, _p)
    return ((_p.x - x) * ty - (_p.y - y) * tx) / l
  }
  const reach = Math.min(90, far)
  if (reach < 5) return null
  const kerb = beside(reach) * side > 0, lane = big[kerb ? big.length - 1 : 0]
  let off = 0
  while (off < reach && Math.abs(beside(off)) < Math.abs(lane.lane.offset) - 1) off += 2
  if (parts ? s0 + off + 20 > big[0].road.len : s0 - off < 14) return null
  const other = small[kerb ? 0 : small.length - 1]
  return parts ? { from: lane, to: other, kind: 'on', p: big[0].road.cls === small[0].road.cls ? 0.45 : 0.3, off } : { from: other, to: lane, kind: 'on', p: 3, off: -off }
}

function addTurn(J: Junctions, { from, to, kind, right, sA, sB, uA, uB, p, atEnd, off }: Way): void {
  const later = from.rank < to.rank
  const near = (c: LaneControl, s: number): StopLine | null => c.stops.findLast(st => st.s < s - 3 && s < st.to + 1) ?? null
  const stop = near(from, sA), hold = near(to, sB)
  const R = TURN_R[kind]
  const start = kind === 'on' ? sA - R : sA - right * to.lane.offset - R
  // onto an earlier lane the car sets off from its stop line
  const sL = off !== 0 ? Math.max(5, sA + off - R) : stop == null ? Math.max(5, Math.min(sA - 3, start)) : later ? Math.max(stop.s, Math.min(sA - 3, start)) : stop.s
  const sJ = sB + off + Math.max(4, kind === 'on' ? R : right * from.lane.offset + R)
  const t: Turn = {
    from, to, kind, sL, sJ, ...curve(from, sL, to, sJ), stop, sHold: off !== 0 ? Math.max(0.5, sJ - 2 * R - 4) : hold?.s ?? Math.max(0.5, sB < 15 ? 0.5 : sB - 8), p, share: 0, atEnd,
    cross: [], queue: [], next: 0, slots: [], slot: 0,
  }
  // a far turn crosses the oncoming lanes of the bigger road
  if (kind === 'far') {
    const big = later ? from : to
    for (const l of big.road.lanes) if (l.dir !== big.lane.dir) {
      const c = J.lanes.get(l)!, s = l.dir > 0 ? (later ? uA : uB) : big.road.len - (later ? uA : uB)
      const st = near(c, s)
      if (st != null && c.rank < Math.max(from.rank, to.rank)) t.cross.push({ c, st })
    }
  }
  from.exits.push(t)
  if (later) {
    const at = to.events.find(e => 'feed' in e && Math.abs(e.s - sJ) < 25)
    if (at != null && 'feed' in at) { at.feed.turns.push(t); at.feed.sHold = Math.min(at.feed.sHold, t.sHold); at.s = Math.min(at.s, sJ) } else to.events.push({ s: sJ, feed: { turns: [t], sHold: t.sHold, last: null, load: 0, at: 0 } })
  }
  else {
    to.joins.push(t)
    if (stop == null) from.events.push({ s: sL, join: t })
  }
}

/** A smooth curve from one lane into another. */
function curve(from: LaneControl, sL: number, to: LaneControl, sJ: number): { px: Float64Array; py: Float64Array; cum: Float64Array; len: number } {
  const at = (c: LaneControl, s: number): [number, number] => { lanePoint(c, s, _p); return [_p.x, _p.y] }
  const dir = (c: LaneControl, s: number): [number, number] => {
    const [x0, y0] = at(c, s - 1), [x1, y1] = at(c, s + 1), l = Math.hypot(x1 - x0, y1 - y0) || 1
    return [(x1 - x0) / l, (y1 - y0) / l]
  }
  const a = at(from, sL), b = at(to, sJ), ta = dir(from, sL), tb = dir(to, sJ)
  const k = 0.38 * Math.hypot(b[0] - a[0], b[1] - a[1])
  const N = 16
  const px = new Float64Array(N + 1), py = new Float64Array(N + 1), cum = new Float64Array(N + 1)
  for (let i = 0; i <= N; i++) {
    const t = i / N, u = 1 - t, c0 = u * u * u, c1 = 3 * u * u * t, c2 = 3 * u * t * t, c3 = t * t * t
    px[i] = c0 * a[0] + c1 * (a[0] + k * ta[0]) + c2 * (b[0] - k * tb[0]) + c3 * b[0]
    py[i] = c0 * a[1] + c1 * (a[1] + k * ta[1]) + c2 * (b[1] - k * tb[1]) + c3 * b[1]
    if (i > 0) cum[i] = cum[i - 1] + Math.hypot(px[i] - px[i - 1], py[i] - py[i - 1])
  }
  return { px, py, cum, len: cum[N] }
}

const _q = { x: 0, y: 0, z: 0, sun: 1, sky: 1 }
/** A point on a car's way through a turn: `sig` metres from the start of the curve. Height, sun and sky come from the two roads. */
export function turnPoint(turn: Turn, sig: number, out: { x: number; y: number; z: number; sun?: number; sky?: number }): boolean {
  if (sig <= 0) return lanePoint(turn.from, turn.sL + sig, out)
  if (sig >= turn.len) return lanePoint(turn.to, turn.sJ + sig - turn.len, out)
  const a = lanePoint(turn.from, turn.sL, out), b = lanePoint(turn.to, turn.sJ, _q)
  const f = sig / turn.len
  out.z += (_q.z - out.z) * f
  out.sun = (out.sun ?? 1) + (_q.sun - (out.sun ?? 1)) * f
  out.sky = (out.sky ?? 1) + (_q.sky - (out.sky ?? 1)) * f
  let i = Math.min(turn.cum.length - 2, Math.floor(f * (turn.cum.length - 1)))
  while (i > 0 && turn.cum[i] > sig) i--
  while (i < turn.cum.length - 2 && turn.cum[i + 1] < sig) i++
  const g = (sig - turn.cum[i]) / Math.max(1e-6, turn.cum[i + 1] - turn.cum[i])
  out.x = turn.px[i] + (turn.px[i + 1] - turn.px[i]) * g
  out.y = turn.py[i] + (turn.py[i + 1] - turn.py[i]) * g
  return a && b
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

/** The first moment from t0 on with a gap in the traffic that lane c gives way to at this line (in endless traffic somebody lets it in after a while). */
function nextGap(c: LaneControl, line: StopLine, t0: number): number {
  let t = t0
  for (let again = true; again;) {
    again = false
    if (t > t0 + LET_IN) return t0 + LET_IN
    for (const { j, before, after } of line.give) for (const { c: pc, st } of j.prio) {
      if (pc.rank >= c.rank) continue
      ensureLane(pc, t + before + 1)
      const P = st.passes
      // compared the way t is set below: with P[m] <= t - after, rounding kept the car that had just passed in the way
      // when t crossed a power of two (4095.2 + 3.5 s), and this went on for ever
      let lo = 0, hi = P.length
      while (lo < hi) { const m = (lo + hi) >> 1; if (P[m] + after <= t) lo = m + 1; else hi = m }
      for (; lo < P.length && P[lo] < t + before; lo++) { t = P[lo] + after; again = true }
    }
  }
  return t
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
interface CarPath {
  te: number; type: number; col: number; len: number; T: ArrayLike<number>; X: ArrayLike<number>; n: number; out: number
  /** where it came onto this lane */
  s0: number
  /** its neighbours in the lane's order */
  lead: CarPath | null; next: CarPath | null
  /** a car from this turn may take its place; `hidden`: it isn't drawn unless one does */
  slot: Turn | null; hidden: boolean
  /** the car it goes on as (its paint and type) */
  skin: CarPath | null
  /** the turns it came by and leaves by, and where it wants to turn */
  inRun: TurnRun | null; outRun: TurnRun | null; wish: Turn | null
}

/** a lane's cars for one density, from a fixed start time on (so every frame, the export and the engine agree) */
export interface LaneSim {
  v: number; pres: number; len: number
  cars: CarPath[]
  /** the last of the lane's own cars */
  last: CarPath | null
  /** enumeration cursor: conveyor lap and index of the next car */
  m: number; k: number
  /** cars entering from here on are simulated */
  t0: number
  /** simulated up to here */
  done: number
  /** share of the cars starting at a junction that are seen even when none from another road takes their place */
  own: number
}

/** the simulations start this long before the traffic clock's start (3600 s), with no car ahead of the first */
const WARMUP = 900

/** a car's turn is settled at most this long before it starts to slow down for it (s) */
const AHEAD = 16
/** a render only goes forward: cars gone for this long are dropped (s) */
const KEEP = 300
/** the preview can go back: past this many cars (about 0.6 kB each) it drops the older half */
const MAX_CARS = 1e6
/** a jump ahead by more than this is worked out over several frames in the preview (s) */
const JUMP = 300

type Flow = (c: LaneControl) => { v: number; pres: number }

/** Every lane's cars up to time t, at once. `flow` gives a lane's speed and presence threshold for this `key` (the density). */
export function beginFrame(J: Junctions, key: string, t: number, flow: Flow): void {
  for (let at = J.key !== key || t - 20 <= J.dropped ? restart(J, key, t, flow) : J.to + 30; at < t + AHEAD; at += 30) advance(J, at, true)
  advance(J, t + AHEAD, true)
}

/** All lanes up to a time (all of them before any is drawn: a car is taken off one lane when the other has let it in). */
function advance(J: Junctions, to: number, forward = false): void {
  J.to = Math.max(J.to, to)
  for (const c of J.lanes.values()) ensureLane(c, to)
  // cars long gone are dropped: those from before the clock's start at once, others in renders and on long timelapses (going back before them starts all lanes anew)
  if (to < J.tidy) return
  J.tidy = to + 20
  let old = Math.min(3540, to - 120), n = 0
  if (forward) old = Math.max(old, to - KEEP)
  else {
    for (const c of J.lanes.values()) n += c.sim!.cars.length
    if (n > MAX_CARS) old = Math.max(old, Math.min(to - 120, (Math.max(3540, J.dropped) + to) / 2))
  }
  for (const c of J.lanes.values()) {
    for (const x of c.exits) {
      if (x.next > 0) { x.queue.splice(0, x.next); x.next = 0 }
      let n = 0
      while (n < x.slots.length && x.slots[n].out < old) n++
      if (n > 0) { x.slots.splice(0, n); x.slot = Math.max(0, x.slot - n) }
    }
    const cars = c.sim!.cars
    let drop = cars.length > 6000 ? cars.length - 3000 : 0
    if (cars.length > 16 && cars[15].out < old) { drop = Math.max(drop, 16); while (drop < cars.length && cars[drop].out < old) drop++ }
    if (drop === 0) continue
    J.dropped = Math.max(J.dropped, cars[drop - 1].out)
    for (let i = 0; i < drop; i++) { cars[i].lead = null; cars[i].next = null }
    cars.splice(0, drop)
    if (cars.length > 0) cars[0].lead = null
  }
}

interface Traffic { shown: Junctions | null; spare: Junctions | null; job: { J: Junctions; at: number } | null; behind: boolean }
const traffic = new WeakMap<Network, Traffic>()

/**
 * Per frame, before laneCars: the junctions with every lane's cars up to time t, or null while the first ones are being worked out.
 * With a `budget` (ms) a new density is worked out over several frames, while the cars of the old one stay.
 */
export function trafficAt(net: Network, seed: number, key: string, t: number, flow: Flow, budget: number): Junctions | null {
  let T = traffic.get(net)
  if (T == null) traffic.set(net, T = { shown: null, spare: null, job: null, behind: false })
  if (budget === Infinity) {
    const J = T.shown ?? T.job?.J ?? T.spare ?? junctionsOf(net, seed)
    if (T.job?.J === J) { T.job = null; J.key = '' }
    T.shown = J
    beginFrame(J, key, t, flow)
    return J
  }
  if (T.job == null && (T.shown == null || T.shown.key !== key || t - 20 <= T.shown.dropped)) {
    const J = T.spare ?? junctionsOf(net, seed)
    T.spare = null
    T.job = { J, at: restart(J, key, t, flow) }
  }
  if (T.job != null) {
    const { J } = T.job, end = performance.now() + budget
    while (T.job.at < t + AHEAD && performance.now() < end) {
      T.job.at += 4
      advance(J, Math.min(T.job.at, t + AHEAD))
    }
    if (T.job.at >= t + AHEAD) {
      // the old one's cars are not needed again
      if (T.shown != null) { for (const c of T.shown.lanes.values()) if (c.sim != null) c.sim.cars = []; T.shown.key = '' }
      T.spare = T.shown; T.shown = J; T.job = null
    }
  }
  T.behind = false
  if (T.shown != null) {
    // far ahead on a fast timelapse: no cars for a moment rather than a frozen window
    if (t + AHEAD - T.shown.to > JUMP) for (const end = performance.now() + 4 * budget; t + AHEAD - T.shown.to > 20 && performance.now() < end;) advance(T.shown, T.shown.to + 20)
    if (t + AHEAD - T.shown.to > JUMP) { T.behind = true; return null }
    advance(T.shown, t + AHEAD)
  }
  return T.shown
}
/** cars are still being worked out: a new density, or a time far ahead */
export const trafficPending = (net: Network): boolean => { const T = traffic.get(net); return T != null && (T.job != null || T.behind) }

/** Empties all lanes; returns the time their cars start at. */
function restart(J: Junctions, key: string, t: number, flow: Flow): number {
  J.key = key
  J.dropped = J.tidy = J.to = -Infinity
  let start = Infinity
  for (const c of J.lanes.values()) {
    const { v, pres } = flow(c), len = c.road.len
    // long enough for the first cars to have crossed the whole lane, lights and all
    let warm = len / v + 120
    for (const st of c.stops) { if (st.kind !== 'priority') warm += 0.7 * st.j.cycle; st.times.length = 0; st.passes.length = 0 }
    for (const e of c.events) if ('feed' in e) { e.feed.last = null; e.feed.load = 0; e.feed.at = -1e6 }
    for (const x of c.exits) { x.queue.length = 0; x.next = 0; x.slots.length = 0; x.slot = 0 }
    const t0 = Math.min(3600, t) - Math.max(WARMUP, warm)
    start = Math.min(start, t0)
    c.sim = { v, pres, len, cars: [], last: null, m: Math.floor((t0 * v) / c.lane.loop) - 1, k: 0, t0, done: -Infinity, own: 1 }
  }
  // a lane that is fed where it starts needs fewer cars out of nowhere
  const rate = (c: LaneControl, pres: number): number => (pres * c.lane.off.length * c.sim!.v) / c.lane.loop
  for (const c of J.lanes.values()) {
    const own = rate(c, c.sim!.pres)
    let fed = 0
    for (const e of c.events) if ('feed' in e && e.s < 20) for (const x of e.feed.turns) fed += rate(x.from, flow(x.from).pres) * x.share * (x.kind === 'on' ? 0.95 : 0.4)
    if (fed > 0 && own > 0) c.sim!.pres *= 1 - Math.min(0.96, fed / own)
    let joining = 0
    for (const x of c.joins) if (x.sJ < 20) joining += rate(x.from, flow(x.from).pres) * x.share * (x.kind === 'on' ? 0.4 : 0.15)
    if (joining > 0 && own > 0) c.sim!.own = 1 - Math.min(0.9, joining / own)
  }
  return start
}

/** Simulate the lane's cars entering up to tMax, its own and those turning in. */
function ensureLane(c: LaneControl, tMax: number): void {
  const sim = c.sim!
  if (tMax <= sim.done) return
  const L = c.lane, N = L.off.length
  for (let guard = 0; N > 0 && guard < 100000; guard++) {
    const k = sim.k > 0 ? sim.k - 1 : N - 1
    const m = sim.k > 0 ? sim.m : sim.m + 1
    const te = (m * L.loop - L.off[k]) / sim.v
    if (te > tMax) break
    sim.k = k; sim.m = m
    if (te < sim.t0 || L.pres[k] > sim.pres) continue
    enter(c, sim, te, k)
  }
  for (let i = 0; i < c.events.length; i++) { const e = c.events[i]; if ('feed' in e) insertTurners(c, sim, i, e.feed, null, tMax) }
  sim.done = Math.max(sim.done, tMax)
}

/** a car being simulated */
interface Vehicle { car: CarPath; T: number[]; X: number[]; n: number }

const newCar = (te: number, type: number, col: number, s0: number): CarPath => ({
  te, type, col, len: VEHICLES[type].len, T: [], X: [], n: 0, out: 0, s0, lead: null, next: null, slot: null, hidden: false, skin: null, inRun: null, outRun: null, wish: null,
})

const spacing = (a: CarPath, b: CarPath): number => (a.len + b.len) / 2 + QUEUE_GAP

/** One of the lane's own cars. */
function enter(c: LaneControl, sim: LaneSim, te: number, k: number): void {
  const v = sim.v
  const car = newCar(te, c.lane.type[k], c.lane.col[k], 0)
  const h = (salt: number): number => hash(c.rank, k, Math.round(te * 4), salt)
  if (c.joins.length > 0) {
    // cars that start at a junction can be taken over by one from another road; further on only hidden ones
    const x = h(31)
    const starts = c.joins.filter(j => j.sJ < 20), later = c.joins.filter(j => j.sJ >= 20)
    if (later.length > 0 && x < HIDDEN) { car.slot = later[Math.floor(x / HIDDEN * later.length)]; car.hidden = true }
    else if (starts.length > 0) { car.slot = starts[Math.floor(h(32) * starts.length)]; car.hidden = h(33) >= sim.own }
  }
  if (car.slot == null || car.slot.sJ < 20) choose(c, car, h)
  const V: Vehicle = { car, T: [te], X: [0], n: 1 }
  // the free run, then the car ahead's path shifted back
  if (sim.last != null) {
    const d = spacing(sim.last, car)
    const x = pathAt(sim.last.T, sim.last.X, sim.last.n, v, te - TAU) - d
    if (x < -40) return // the queue reaches back past the start of the lane: nobody joins it
    if (x < 0) V.X[0] = x
    limit(V, v, sim.last, d, te)
  }
  car.lead = sim.last
  sim.last = car
  drive(c, sim, V, 0)
  if (car.slot != null) car.slot.slots.push(car)
}

/** Which turn it would like to take. */
function choose(c: LaneControl, car: CarPath, h: (salt: number) => number): void {
  for (let i = 0; i < c.exits.length; i++) {
    const x = c.exits[i]
    if (x.sL < car.s0 + 25 || (x.kind !== 'on' && car.len > TURN_MAX)) continue
    if (h(50 + i) < x.p) { car.wish = x; return }
  }
}

const LT: number[] = [], LX: number[] = []
/** From time h on, never closer than d to where `m` was TAU seconds before. */
function limit(V: Vehicle, v: number, m: CarPath, d: number, h: number): void {
  const T = V.T, X = V.X, n = V.n, MT = m.T, MX = m.X, mn = m.n
  // walks both paths together; i and j: the next knot of each
  let i = 0, j = 0, k = 0
  while (i < n && T[i] < h) { LT[k] = T[i]; LX[k] = X[i]; k++; i++ }
  while (i < n && T[i] <= h) i++
  while (j < mn && MT[j] + TAU <= h) j++
  let t0 = h, a0 = pathAt(T, X, n, v, h), b0 = pathAt(MT, MX, mn, v, h - TAU) - d
  const base = k
  let t = h, x = Math.min(a0, b0)
  for (;;) {
    // add (t, x); three in a line: the middle one is not needed
    if (k > 0 && t <= LT[k - 1] + 1e-9) LX[k - 1] = Math.min(LX[k - 1], x)
    else {
      if (k > base && k > 1) {
        const q = (LX[k - 1] - LX[k - 2]) / (LT[k - 1] - LT[k - 2]) - (x - LX[k - 1]) / (t - LT[k - 1])
        if (q < 1e-7 && q > -1e-7) k--
      }
      LT[k] = t; LX[k] = x; k++
    }
    if (i >= n && j >= mn) break
    const ti = i < n ? T[i] : Infinity, tj = j < mn ? MT[j] + TAU : Infinity
    const t1 = Math.min(ti, tj)
    const a = ti === t1 ? X[i] : i >= n ? X[n - 1] + v * (t1 - T[n - 1]) : i > 0 ? X[i - 1] + (X[i] - X[i - 1]) * (t1 - T[i - 1]) / (ti - T[i - 1]) : X[0] + v * (t1 - T[0])
    const b = (tj === t1 ? MX[j] : j >= mn ? MX[mn - 1] + v * (t1 - TAU - MT[mn - 1]) : j > 0 ? MX[j - 1] + (MX[j] - MX[j - 1]) * (t1 - TAU - MT[j - 1]) / (MT[j] - MT[j - 1]) : MX[0] + v * (t1 - TAU - MT[0])) - d
    if ((a0 - b0) * (a - b) < 0) {
      // they cross in between: a knot there first, then this one again
      const f = (a0 - b0) / ((a0 - b0) - (a - b))
      t = t0 + (t1 - t0) * f; x = a0 + (a - a0) * f
      t0 = t; a0 = x; b0 = x
      continue
    }
    while (i < n && T[i] <= t1) i++
    while (j < mn && MT[j] + TAU <= t1) j++
    t = t1; x = Math.min(a, b); t0 = t1; a0 = a; b0 = b
  }
  V.T = LT.slice(0, k); V.X = LX.slice(0, k); V.n = k
}

/** Hold it at s from time a until h; then on at v until it meets its old path. */
function hold(V: Vehicle, v: number, s: number, a: number, h: number): void {
  const T = V.T, X = V.X
  let n = V.n
  let tm = Infinity
  {
    let j = 0
    while (j < n && T[j] <= h) j++
    let ta = h
    for (; j < n; j++) {
      const tb = T[j]
      const fb = s + v * (tb - h) - pathAt(T, X, n, v, tb)
      if (fb >= 0) {
        const fa = s + v * (ta - h) - pathAt(T, X, n, v, ta)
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
  if (n === 0 || a > T[n - 1] + 1e-9) { T[n] = a; X[n] = s; n++ } else X[n - 1] = s
  T[n] = h; X[n] = s; n++
  if (tm < Infinity) {
    if (tm > h + 1e-9) { T[n] = tm; X[n] = s + v * (tm - h); n++ }
    for (let i = 0; i < tail.length; i++) { T[n] = tail[i]; X[n] = tailX[i]; n++ }
  }
  T.length = n; X.length = n
  V.n = n
}

/** Take a car along the rest of its lane, from event i on: stop lines, and cars turning in ahead of it. */
function drive(c: LaneControl, sim: LaneSim, V: Vehicle, i: number): void {
  const v = sim.v, car = V.car
  for (; i < c.events.length; i++) {
    const e = c.events[i]
    if ('feed' in e) {
      const f = e.feed
      if (car.outRun != null) continue // it has turned off
      insertTurners(c, sim, i, f, V, 0)
      if (f.last != null && f.last !== car.lead) {
        // it follows the one that turned in: waits before the junction until there is room, then keeps its distance
        const m = f.last, d = spacing(m, car), sH = f.sHold
        const h = Math.max(m.T[0] + TAU, pathReach(m.T, m.X, m.n, v, sH + d) + TAU), a = pathReach(V.T, V.X, V.n, v, sH)
        if (a < h) hold(V, v, sH, a, h)
        limit(V, v, m, d, h)
        car.lead = m
      }
      f.last = car
      count(c, f, pathReach(V.T, V.X, V.n, v, f.sHold))
    } else if (car.outRun != null) { if ('stop' in e) e.stop.times.push(pathReach(V.T, V.X, V.n, v, e.s)) } // it has turned off: only its place goes on
    else if ('stop' in e) stopAt(c, sim, V, e.stop)
    else if (car.wish === e.join) {
      const a = pathReach(V.T, V.X, V.n, v, e.s), go = takePlace(V, sim, e.join, a, -Infinity, null)
      if (go != null && go > a) hold(V, v, e.s, a, go + smoothWindow(v) / 2)
    }
  }
  car.T = V.T; car.X = V.X; car.n = V.n
  const prev = sim.cars[sim.cars.length - 1]
  // (never before those ahead of it in the list: laneCars searches by this)
  car.out = Math.max(prev?.out ?? -Infinity, pathReach(V.T, V.X, V.n, v, sim.len + 30))
  if (prev != null) prev.next = car
  sim.cars.push(car)
  const run = car.inRun
  if (run != null) {
    run.tJ = drawnReach(car, v, smoothWindow(v), run.turn.sJ)
    run.uJ = drawnSpeed(car, v, smoothWindow(v), run.tJ)
  }
  if (car.wish != null && car.wish.from.rank < car.wish.to.rank) ask(sim, car, car.wish)
}

/** A stop line: a red light or a stop sign holds the car there. */
function stopAt(c: LaneControl, sim: LaneSim, V: Vehicle, st: StopLine): void {
  const v = sim.v, W = smoothWindow(v), car = V.car, lead = car.lead
  const a = pathReach(V.T, V.X, V.n, v, st.s)
  const joins = car.wish != null && car.wish.stop === st && car.wish.from.rank > car.wish.to.rank ? car.wish : null
  if (st.kind === 'priority') {
    const go = joins != null ? takePlace(V, sim, joins, a, a, st) : null
    if (go != null && go > a) hold(V, v, st.s, a, go + W / 2)
    if (go == null) st.passes.push(a + 0.6)
    st.times.push(a)
    return
  }
  // don't block the box: following a moving car it clears the box in
  // (box + len/2) / v; only a stalled queue beyond the junction holds it
  let wait = -Infinity
  if (lead != null) {
    const d = spacing(lead, car)
    const clear = pathReach(lead.T, lead.X, lead.n, v, st.s + st.box + car.len / 2 + d) + TAU
    const room = clear - (st.box + car.len / 2) / v
    if (room > a + 0.3) wait = room
  }
  if (st.kind === 'signalA' || st.kind === 'signalB') {
    const A = st.kind === 'signalA'
    const go = Math.max(a, wait)
    if (!phaseOpen(st.j, A, go)) wait = nextGreen(st.j, A, go) + REACT
  } else {
    const ready = Math.max(a + STOP_SIGN, wait) + 1
    wait = nextGap(c, st, ready) - 1
  }
  if (joins != null) { const go = takePlace(V, sim, joins, a, wait, st); if (go != null) wait = go }
  if (wait > a) {
    // a truck's bumper stands where a car's does
    const back = Math.max(0, Math.min(car.len / 2 - CAR_HALF, st.s - V.X[0] - 1)), s = st.s - back
    hold(V, v, s, pathReach(V.T, V.X, V.n, v, s), wait + W / 2 - back / v)
  }
  st.times.push(pathReach(V.T, V.X, V.n, v, st.s + 0.01))
}

// --- turning ------------------------------------------------------------------

/** where a car is drawn: its path averaged over the window */
const drawnAt = (p: { T: ArrayLike<number>; X: ArrayLike<number>; n: number }, v: number, W: number, t: number): number => pathIntegral(p.T, p.X, p.n, v, t - W / 2, t + W / 2) / W
const drawnSpeed = (p: { T: ArrayLike<number>; X: ArrayLike<number>; n: number }, v: number, W: number, t: number): number => (pathAt(p.T, p.X, p.n, v, t + W / 2) - pathAt(p.T, p.X, p.n, v, t - W / 2)) / W
/** when it is drawn at s */
function drawnReach(p: { T: ArrayLike<number>; X: ArrayLike<number>; n: number }, v: number, W: number, s: number): number {
  const at = pathReach(p.T, p.X, p.n, v, s)
  let lo = at - W / 2 - 1, hi = at + W / 2 + 1
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (drawnAt(p, v, W, m) < s) lo = m; else hi = m }
  return hi
}

/** no oncoming car crosses between t0 and t1 */
function crossClear(turn: Turn, t0: number, t1: number): boolean {
  for (const { c, st } of turn.cross) {
    ensureLane(c, t1 + 2)
    const P = st.times
    let lo = 0, hi = P.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (P[m] < t0 - 2) lo = m + 1; else hi = m }
    if (lo < P.length && P[lo] < t1 + 0.5) return false
  }
  return true
}

/** A car that wants to turn onto a later lane: when it would be there. That lane decides (insertTurners). */
function ask(sim: LaneSim, car: CarPath, turn: Turn): void {
  const v = sim.v, W = smoothWindow(v)
  const cap = TURN_V[turn.kind]
  let tL = drawnReach(car, v, W, turn.sL + 0.02), uL = drawnSpeed(car, v, W, tL)
  let tB = tL, sigB = 0, uB = uL
  if (uL > cap) {
    // slows down for the bend
    const D = Math.min(turn.sL - car.s0 - 5, (uL * uL - cap * cap) / (2 * TURN_DEC))
    tB = drawnReach(car, v, W, turn.sL - D); uB = drawnSpeed(car, v, W, tB); sigB = -D
    tL = tB + 2 * D / (uB + cap); uL = cap
  }
  // still busy with the last one
  if (car.inRun != null && tB < car.inRun.tJ) return
  const vT = turn.to.sim!.v
  const q = turn.kind === 'on' ? pathReach(car.T, car.X, car.n, v, turn.sL + 0.02) + 2 * turn.len / (v + vT) : tL + 2 * turn.len / (uL + vT / 2)
  turn.queue.push({ car, q, run: { turn, tB, sigB, uB, tL, uL, tJ: 0, sigJ: turn.len, uJ: 0 } })
}

/** Cars from an earlier lane that come in at this point before V does (or, without V, up to tMax). */
function insertTurners(c: LaneControl, sim: LaneSim, i: number, f: FeedPoint, V: Vehicle | null, tMax: number): void {
  for (;;) {
    const lim = V != null ? pathReach(V.T, V.X, V.n, sim.v, f.sHold + 0.5) : tMax
    let first: Turn | null = null, q = lim
    for (const x of f.turns) {
      ensureLane(x.from, lim)
      const w = x.queue[x.next]
      if (w != null && w.q <= q) { first = x; q = w.q }
    }
    if (first == null) return
    const w = first.queue[first.next]
    first.next++
    turnIn(c, sim, i, f, w)
  }
}

function turnIn(c: LaneControl, sim: LaneSim, i: number, f: FeedPoint, w: Wish): void {
  const { run, car: old } = w, { turn } = run, A = turn.from, v = sim.v, W = smoothWindow(v), lead = f.last
  const car = newCar(run.tL, old.type, old.col, turn.sJ)
  // room behind the last car here, or soon?
  let q = w.q
  if (c.capacity < Infinity && f.load - Math.max(0, q - f.at) * SERVED * c.capacity > 10) { gone(w); return }
  if (lead != null) {
    const free = pathReach(lead.T, lead.X, lead.n, v, turn.sJ + spacing(lead, car) + (turn.kind === 'on' ? 0 : 2)) + TAU
    if (free > q + (turn.kind === 'on' ? 3 : 1)) { gone(w); return }
    q = Math.max(q, free)
  }
  // nobody close behind on the road it slows down on (unless that one turns too)
  ensureLane(A, run.tL + 3)
  let n = turn.kind === 'on' && turn.atEnd ? null : old.next
  while (n != null && n.s0 > turn.sL) n = n.next
  if (n != null && n.wish !== turn && pathReach(n.T, n.X, n.n, A.sim!.v, turn.sL) < run.tL + 2.2) { gone(w); return }
  if (!crossClear(turn, run.tL, q - 0.5)) { gone(w); return }
  // rolls on, or pulls away from the junction: at rest until q, which the averaging turns into an even start
  const V: Vehicle = turn.kind === 'on' ? { car, T: [q], X: [turn.sJ], n: 1 } : { car, T: [q - W, q], X: [turn.sJ - v * W / 8, turn.sJ - v * W / 8], n: 2 }
  if (lead != null) limit(V, v, lead, spacing(lead, car), q)
  car.lead = lead
  car.skin = old
  car.inRun = run
  choose(c, car, salt => hash(c.rank, turn.from.rank, Math.round(q * 4), salt))
  drive(c, sim, V, i + 1)
  f.last = car
  count(c, f, q)
  old.outRun = run
}

/** One more car past a junction where others join: too many of them would only queue at the next lights. */
function count(c: LaneControl, f: FeedPoint, t: number): void {
  f.load = c.capacity < Infinity ? Math.max(0, f.load - Math.max(0, t - f.at) * SERVED * c.capacity) + 1 : 0
  f.at = Math.max(f.at, t)
}

/** It found no way on where its road ends: it leaves the picture before the junction, not in the middle of it. */
function gone(w: Wish): void {
  if (w.run.turn.atEnd) w.car.outRun = { ...w.run, tB: w.run.tL }
}

/**
 * Turn onto an earlier lane by going on as one of its cars. `a`: when V gets to its line; `wait`: when it may go.
 * Returns when it sets off (-Infinity: it needn't stop), or null when it found no place.
 */
function takePlace(V: Vehicle, sim: LaneSim, turn: Turn, a: number, wait: number, st: StopLine | null): number | null {
  const B = turn.to, b = B.sim!, vB = b.v, WB = smoothWindow(vB), v = sim.v, W = smoothWindow(v), L = turn.len
  const red = st != null && (st.kind === 'signalA' || st.kind === 'signalB')
  const open = (t: number): boolean => !red || phaseOpen(st!.j, st!.kind === 'signalA', t)
  const rolls = wait <= a + 0.05
  let tR = 0, uR = 0
  if (rolls) { tR = drawnReach(V, v, W, turn.sL); uR = drawnSpeed(V, v, W, tR); if (uR > TURN_V[turn.kind] + 1.5) uR = -1 }
  const from = Math.max(wait, a + W / 2) + 0.3, until = from + (turn.kind === 'on' ? PATIENCE_ON : PATIENCE)
  ensureLane(B, until)
  for (; turn.slot < turn.slots.length; turn.slot++) { const g = turn.slots[turn.slot]; if (pathReach(g.T, g.X, g.n, vB, turn.sJ) > a) break }
  for (let k = turn.slot; k < turn.slots.length; k++) {
    const g = turn.slots[k]
    if (g.skin != null || V.car.len > g.len + 0.8) continue
    const x = g.wish, room = x == null ? Infinity : x.sL - turn.sJ - (x.kind === 'on' ? 5 : Math.max(5, vB * vB / (2 * TURN_DEC)))
    if (pathReach(g.T, g.X, g.n, vB, turn.sJ) > until) break
    for (const roll of [true, false]) {
      if (roll && (!rolls || uR < 0)) continue
      const uL = roll ? uR : 0
      const sig = Math.max(L, Math.abs(vB * vB - uL * uL) / (2 * TURN_ACC))
      if (sig - L > room) continue
      const tJ = drawnReach(g, vB, WB, turn.sJ + sig - L), uJ = drawnSpeed(g, vB, WB, tJ)
      if (uJ < 2) continue
      const T = 2 * sig / (uL + uJ)
      let tL = tJ - T
      if (roll) { if (Math.abs(tL - tR) > 0.25 * T) continue; tL = tR } else if (tL < from || !open(tL)) continue
      const run: TurnRun = { turn, tB: tL, sigB: 0, uB: uL, tL, uL, tJ, sigJ: sig, uJ }
      // it is ahead of the place it takes until tJ: room behind the car in front there?
      let clear = true
      if (g.lead != null) for (let q = 0; q <= 4 && clear; q++) {
        const t = tL + (tJ - tL) * (0.4 + 0.15 * q)
        clear = drawnAt(g.lead, vB, WB, t) - (turn.sJ + runAt(run, t) - L) > (g.lead.len + V.car.len) / 2 + 1.5
      }
      if (!clear || !crossClear(turn, tL, tL + 0.7 * T)) continue
      g.skin = V.car
      g.hidden = false
      g.inRun = run
      V.car.outRun = run
      return roll ? -Infinity : tL
    }
  }
  return null
}

function hermite(t: number, t0: number, x0: number, u0: number, t1: number, x1: number, u1: number): number {
  const h = Math.max(1e-6, t1 - t0), q = (t - t0) / h, top = 3 * (x1 - x0) / h
  const a = Math.min(u0, top) * h, b = Math.min(u1, top) * h
  return x0 + q * q * (3 - 2 * q) * (x1 - x0) + q * (1 - q) * (1 - q) * a - q * q * (1 - q) * b
}
/** how far along the curve a turning car is */
function runAt(r: TurnRun, t: number): number {
  return t < r.tL ? hermite(t, r.tB, r.sigB, r.uB, r.tL, 0, r.uL) : hermite(t, r.tL, 0, r.uL, r.tJ, r.sigJ, r.uJ)
}

export interface CarMotion {
  /** along the lane (m) */
  s: number; braking: boolean; type: number; col: number
  /** the same object for as long as the car exists, whichever roads it takes */
  id: object
  /** in or next to a turn: its position is `sig` along that (turnPoint), not on the lane alone */
  turn: Turn | null; sig: number
}

/** Visit the lane's cars that are on the lane at time t (front first). */
export function laneCars(c: LaneControl, t: number, visit: (m: CarMotion) => void, out: CarMotion): void {
  const sim = c.sim!, v = sim.v
  const W = smoothWindow(v)
  const cars = sim.cars
  // cars leave in the order they came: first car still on the lane
  let lo = 0, hi = cars.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (cars[m].out < t - W / 2) lo = m + 1; else hi = m }
  for (let i = lo; i < cars.length; i++) {
    const p = cars[i], r = p.inRun, o = p.outRun
    if (p.s0 === 0 && p.te > t + W / 2) break
    let q = p
    while (q.skin != null) q = q.skin
    if (q.hidden || (r != null && t < r.tL) || (o != null && t >= o.tL)) continue
    out.turn = null
    let s: number
    if (r != null && t < r.tJ) {
      out.turn = r.turn; out.sig = runAt(r, t)
      s = r.turn.sJ + out.sig - r.turn.len
    } else if (o != null && t > o.tB) {
      out.turn = o.turn; out.sig = runAt(o, t)
      s = o.turn.sL + out.sig
    } else {
      s = drawnAt(p, v, W, t)
      // one end of it still, or already, on the curve
      if (r != null && s < r.turn.sJ + p.len) { out.turn = r.turn; out.sig = s - r.turn.sJ + r.turn.len }
      else if (o != null && t > o.tL - 3 && s > o.turn.sL - p.len) { out.turn = o.turn; out.sig = s - o.turn.sL }
    }
    if (s > sim.len || s < -20) continue
    if ((r == null && s - p.len / 2 < c.from) || (o == null && s + p.len / 2 > c.till)) continue
    const accel = pathSlope(p.T, p.X, p.n, v, t + W / 2 - 1e-6) - pathSlope(p.T, p.X, p.n, v, t - W / 2)
    out.s = s; out.type = q.type; out.col = q.col; out.id = q
    out.braking = r != null && t < r.tJ ? false : accel < -0.1 || drawnSpeed(p, v, W, t) < 0.3 || (o != null && t > o.tB && o.uB > o.uL)
    visit(out)
  }
}
