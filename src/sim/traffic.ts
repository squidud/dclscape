// Ambient life in the sky: bird flocks and air traffic.
//
// Everything is a pure function of (seed, world cell, time) so scrubbing,
// motion-blur sub-frames and exports are reproducible, and the world is
// "infinite": birds live in 1.5 km cells and aircraft in 60 km cells around
// the camera, each cell seeded from its index.
//
// Species numbers come from field guides / flight studies:
//   wingspan, wingbeat frequency (Pennycuick's allometry ~ m^-1/6 ... measured
//   values used directly), cruise airspeed, and flight style:
//   - flap:      continuous flapping (pigeons, crows, ducks, geese)
//   - flapGlide: bouts of flapping and gliding (gulls, corvids)
//   - bound:     flap bursts with wings folded in between (starlings, finches)
//   - soar:      circling in thermals, almost never flapping (buzzards, kites)

export type FlightStyle = 'flap' | 'flapGlide' | 'bound' | 'soar'

export interface Species {
  id: string
  name: string
  span: number // m
  flapHz: number
  speed: number // m/s
  style: FlightStyle
  flock: [number, number] // min/max birds
  formation: 'loose' | 'vee' | 'cloud' | 'single'
  agl: [number, number] // typical height above ground, m
  albedo: [number, number, number] // upper surface
  belly: [number, number, number]
}

export const SPECIES: Species[] = [
  { id: 'pigeon', name: 'Feral pigeons', span: 0.66, flapHz: 5.5, speed: 17, style: 'flap', flock: [8, 30], formation: 'loose', agl: [8, 60], albedo: [0.16, 0.17, 0.2], belly: [0.22, 0.23, 0.26] },
  { id: 'starling', name: 'Starlings', span: 0.4, flapHz: 12, speed: 18, style: 'bound', flock: [60, 220], formation: 'cloud', agl: [20, 120], albedo: [0.05, 0.05, 0.06], belly: [0.06, 0.06, 0.07] },
  { id: 'gull', name: 'Gulls', span: 1.35, flapHz: 3.0, speed: 11, style: 'flapGlide', flock: [3, 14], formation: 'loose', agl: [10, 120], albedo: [0.45, 0.47, 0.5], belly: [0.72, 0.72, 0.72] },
  { id: 'crow', name: 'Crows', span: 0.95, flapHz: 4.0, speed: 12, style: 'flapGlide', flock: [2, 9], formation: 'loose', agl: [10, 70], albedo: [0.03, 0.03, 0.035], belly: [0.04, 0.04, 0.045] },
  { id: 'goose', name: 'Geese', span: 1.6, flapHz: 3.0, speed: 18, style: 'flap', flock: [7, 25], formation: 'vee', agl: [80, 400], albedo: [0.2, 0.18, 0.15], belly: [0.45, 0.42, 0.38] },
  { id: 'raptor', name: 'Buzzard / kite', span: 1.25, flapHz: 2.8, speed: 9, style: 'soar', flock: [1, 3], formation: 'single', agl: [60, 350], albedo: [0.17, 0.12, 0.08], belly: [0.42, 0.36, 0.28] },
]

export interface BirdPose {
  x: number; y: number; z: number // local ENU, m (relative to cell anchor)
  heading: number // rad, from north clockwise
  pitch: number
  bank: number
  flap: number // wing elevation, rad (+ up)
  fold: number // 0 = spread, 1 = tucked
  span: number
  species: number
}

// --- deterministic noise -------------------------------------------------------
export function hash(...n: number[]): number {
  let h = 2166136261
  for (const v of n) {
    h ^= Math.floor(v * 1000003) | 0
    h = Math.imul(h, 16777619)
    h ^= h >>> 13
  }
  h = Math.imul(h ^ (h >>> 15), 2246822507)
  h = Math.imul(h ^ (h >>> 13), 3266489909)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}
/** smooth 1D value noise, ~unit amplitude */
function vnoise(x: number, s: number): number {
  const i = Math.floor(x), f = x - i
  const u = f * f * (3 - 2 * f)
  return (hash(i, s) * 2 - 1) * (1 - u) + (hash(i + 1, s) * 2 - 1) * u
}

const TAU = Math.PI * 2
export const BIRD_CELL = 700
/** birds are drawn up to this far (m); over the last stretch they shrink to nothing, so no flock appears at once when the camera enters another cell */
export const BIRD_REACH = 1200
const BIRD_FADE = 300
/** the furthest a bird gets from the middle of its flock's loop: the widest loop, and the widest flock */
const FLOCK_REACH = 450
/** how big a bird `d` metres from the camera is drawn, 0-1 */
export const birdSize = (d: number): number => { const x = Math.max(0, Math.min(1, (BIRD_REACH - d) / BIRD_FADE)); return x * x * (3 - 2 * x) }

/**
 * Birds of one cell. `density` 0..1 scales the number of flocks.
 * `species` 'auto' mixes species by cell; otherwise only that species.
 * `camX`, `camY`: the camera from the cell's middle; flocks out of its reach are left out.
 */
export function cellBirds(seed: number, cx: number, cy: number, t: number, density: number, species: string, camX: number, camY: number, out: BirdPose[]): void {
  const maxFlocks = 3
  for (let f = 0; f < maxFlocks; f++) {
    const r0 = hash(seed, cx, cy, f, 1)
    if (r0 > Math.min(0.95, density * 1.4)) continue
    const sp = species === 'auto' ? Math.floor(hash(seed, cx, cy, f, 2) * SPECIES.length) : Math.max(0, SPECIES.findIndex(s => s.id === species))
    const S = SPECIES[sp]
    const n = Math.round(S.flock[0] + (S.flock[1] - S.flock[0]) * hash(seed, cx, cy, f, 3) * (0.4 + density * 0.6))
    // flock centre path: a wandering loop inside the cell
    const ox = (hash(seed, cx, cy, f, 4) - 0.5) * BIRD_CELL * 0.6
    const oy = (hash(seed, cx, cy, f, 5) - 0.5) * BIRD_CELL * 0.6
    if (Math.hypot(ox - camX, oy - camY) > BIRD_REACH + FLOCK_REACH) continue
    const alt = S.agl[0] + (S.agl[1] - S.agl[0]) * hash(seed, cx, cy, f, 6)
    oneFlock(sp, n, ox, oy, alt, hash(seed, cx, cy, f, 7), hash(seed, cx, cy, f, 8), hash(seed, cx, cy, f, 9), seed * 31 + cx * 7 + cy * 13 + f, t, out)
  }
}

/**
 * One flock circling and wandering around (ox, oy) at height `alt` (m above
 * the reference ground), as the species flies. r7–r9: random 0..1 for the
 * loop size, direction and phase; fs: the flock's noise seed.
 */
function oneFlock(sp: number, n: number, ox: number, oy: number, alt: number, r7: number, r8: number, r9: number, fs: number, t: number, out: BirdPose[], rScale = 1): void {
  {
    const S = SPECIES[sp]
    const R = (S.style === 'soar' ? 35 + 40 * r7 : 70 + 180 * r7) * rScale
    const dir = r8 < 0.5 ? 1 : -1
    if (S.style === 'soar') { thermal(sp, n, ox, oy, alt, R, dir, r9 * TAU, fs, t, out); return }
    const w = (S.speed / R) * dir // angular rate around loop
    const ph = r9 * TAU
    // distorted circle (wanders, drifts) → flock centre and its velocity
    const centre = (tt: number): [number, number, number] => {
      const a = ph + w * tt
      const rr = R * (1 + 0.35 * vnoise(tt * 0.03, fs))
      return [ox + Math.sin(a) * rr, oy + Math.cos(a) * rr * 0.6, alt + 12 * vnoise(tt * 0.05, fs + 1)]
    }
    const c0 = centre(t), c1 = centre(t + 0.25)
    const vx = (c1[0] - c0[0]) * 4, vy = (c1[1] - c0[1]) * 4, vz = (c1[2] - c0[2]) * 4
    const hdg = Math.atan2(vx, vy)
    const sp2 = Math.hypot(vx, vy)
    const cm = centre(t - 0.25)
    const turn = (Math.atan2(c1[0] - c0[0], c1[1] - c0[1]) - Math.atan2(c0[0] - cm[0], c0[1] - cm[1]))
    const yawRate = Math.atan2(Math.sin(turn), Math.cos(turn)) * 4
    const flockBank = Math.atan((yawRate * sp2) / 9.81)
    const sinH = Math.sin(hdg), cosH = Math.cos(hdg)

    for (let i = 0; i < n; i++) {
      const bs = fs * 97 + i
      // position inside the flock frame (forward, right, up)
      let fwd = 0, right = 0, up = 0
      const spacing = S.span * (S.formation === 'cloud' ? 2.2 : 3.5)
      if (S.formation === 'vee') {
        const k = Math.ceil(i / 2), side = i % 2 === 0 ? 1 : -1
        fwd = -k * spacing * 0.9; right = side * k * spacing * 0.75; up = k * 0.15
        fwd += vnoise(t * 0.3, bs) * 0.6; right += vnoise(t * 0.25, bs + 3) * 0.5
      } else if (S.formation === 'cloud') {
        // murmuration: a dense cloud whose shape folds with 3D noise
        const u1 = hash(bs, 1) * TAU, u2 = Math.acos(2 * hash(bs, 2) - 1), rr = Math.cbrt(hash(bs, 3)) * spacing * Math.cbrt(n) * 1.6
        fwd = rr * Math.sin(u2) * Math.cos(u1) * 1.8; right = rr * Math.sin(u2) * Math.sin(u1); up = rr * Math.cos(u2) * 0.7
        const wave = vnoise(t * 0.4 + fwd * 0.02, fs + 5) * spacing * 6
        up += wave; right += vnoise(t * 0.35 + up * 0.03, fs + 6) * spacing * 4
      } else {
        fwd = (hash(bs, 1) - 0.5) * spacing * Math.sqrt(n) * 2.2; right = (hash(bs, 2) - 0.5) * spacing * Math.sqrt(n) * 1.8; up = (hash(bs, 3) - 0.5) * spacing * 2
        fwd += vnoise(t * 0.2, bs) * spacing * 2; right += vnoise(t * 0.18, bs + 3) * spacing * 1.5; up += vnoise(t * 0.22, bs + 5) * spacing
      }
      const hd = hdg + vnoise(t * 0.5, bs + 9) * 0.12
      const bk = flockBank + vnoise(t * 0.7, bs + 11) * 0.15
      const x = c0[0] + fwd * sinH + right * cosH
      const y = c0[1] + fwd * cosH - right * sinH
      const z = c0[2] + up

      // wings: each bird has its own phase and frequency jitter
      const fHz = S.flapHz * (0.92 + 0.16 * hash(bs, 5))
      const phase = t * fHz + hash(bs, 6)
      let flap = 0, fold = 0
      const stroke = Math.sin(phase * TAU) // +1 top of upstroke
      const amp = 0.75 // ~±43° typical stroke amplitude
      switch (S.style) {
        case 'flap':
          flap = 0.1 + amp * stroke
          fold = Math.max(0, stroke) * 0.35 // outer wing flexes on the upstroke
          break
        case 'flapGlide': {
          const bout = vnoise(t * 0.25, bs + 13) // >0 flapping
          if (bout > -0.1) { flap = 0.1 + amp * stroke; fold = Math.max(0, stroke) * 0.35 } else flap = 0.06 + 0.04 * vnoise(t, bs)
          break
        }
        case 'bound': {
          const cyc = (t * 1.3 + hash(bs, 7)) % 1 // ~1.3 bounds per second
          if (cyc < 0.55) { flap = 0.1 + amp * stroke; fold = Math.max(0, stroke) * 0.5 } else { flap = -0.1; fold = 0.92 }
          break
        }
      }
      out.push({ x, y, z, heading: hd, pitch: Math.atan2(vz, Math.max(1, sp2)) * 0.6 - (fold > 0.9 ? 0.05 : 0), bank: bk, flap, fold, span: S.span * (0.9 + 0.2 * hash(bs, 8)), species: sp })
    }
  }
}

/**
 * Birds of prey in one thermal: all circle the same way, each on a circle of its own (about R), and
 * rise with the air, then sink back.
 */
function thermal(sp: number, n: number, ox: number, oy: number, alt: number, R: number, dir: number, ph: number, fs: number, t: number, out: BirdPose[]): void {
  const S = SPECIES[sp]
  for (let i = 0; i < n; i++) {
    const bs = fs * 97 + i
    const r = R * (0.75 + 0.5 * hash(bs, 1)), a0 = ph + hash(bs, 4) * TAU, w = (S.speed / r) * dir
    const z0 = alt + (hash(bs, 3) - 0.5) * 40
    const at = (tt: number): [number, number, number] => {
      const a = a0 + w * tt, rr = r * (1 + 0.12 * vnoise(tt * 0.05, bs + 7))
      // the thermal leans with the wind and lets go again (at most 1.2 m/s across, 1.3 m/s up and down)
      return [ox + 90 * Math.sin((TAU * tt) / 470) + Math.sin(a) * rr, oy + Math.cos(a) * rr, z0 + 60 - 60 * Math.cos((TAU * tt) / 300)]
    }
    const p = at(t), a = at(t - 0.1), b = at(t + 0.1)
    const vx = (b[0] - a[0]) * 5, vy = (b[1] - a[1]) * 5, vz = (b[2] - a[2]) * 5, v = Math.hypot(vx, vy)
    let flap = 0.12 + 0.03 * vnoise(t * 2, bs) // dihedral, tips flex in gusts
    if (vnoise(t * 0.1, bs + 2) > 0.75) flap = 0.1 + 0.5 * Math.sin((t * S.flapHz * (0.92 + 0.16 * hash(bs, 5)) + hash(bs, 6)) * TAU)
    out.push({
      x: p[0], y: p[1], z: p[2], heading: Math.atan2(vx, vy), pitch: Math.atan2(vz, Math.max(1, v)) * 0.6,
      bank: dir * Math.atan((v * v) / (9.81 * r)) + vnoise(t * 0.7, bs + 11) * 0.08, flap, fold: 0, span: S.span * (0.9 + 0.2 * hash(bs, 8)), species: sp,
    })
  }
}

// --- placed by hand ---------------------------------------------------------------
/** A bird flock or aircraft the user placed: it then flies as it naturally would. */
export interface PlacedLife {
  id: number
  kind: 'birds' | 'aircraft'
  /** bird species id, or aircraft kind */
  type: string
  lon: number; lat: number
  /** surface height where it was placed (m above the ellipsoid) */
  groundAlt: number
  /** height above that surface (m) */
  height: number
  /** aircraft: track (deg from north); birds: unused */
  heading: number
  /** aircraft: timeline time (s) when it passes the placed point */
  t0: number
  /** birds: flock size (default: the species' typical flock) */
  count?: number
}

/** Typical flock size for a species, and the most a placed flock may have. */
export function flockSizeRange(type: string): { typical: number; max: number } {
  const S = SPECIES.find(s => s.id === type) ?? SPECIES[0]
  return { typical: Math.round((S.flock[0] + S.flock[1]) / 2), max: S.formation === 'cloud' ? 2000 : S.formation === 'single' ? 12 : Math.max(60, S.flock[1] * 4) }
}

/** The loop a placed flock's centre flies (m, east and north half-axes), as oneFlock draws it. */
export function placedFlockLoop(p: PlacedLife): { rx: number; ry: number } {
  const S = SPECIES.find(s => s.id === p.type) ?? SPECIES[0]
  const R = (S.style === 'soar' ? 35 + 40 * hash(p.id, 7) : 70 + 180 * hash(p.id, 7)) * 0.5
  return { rx: R, ry: R * (S.style === 'soar' ? 1 : 0.6) }
}

/** A placed flock, around local (x, y) and height z above the reference ground. */
export function placedFlock(p: PlacedLife, x: number, y: number, z: number, t: number, out: BirdPose[]): void {
  const sp = Math.max(0, SPECIES.findIndex(s => s.id === p.type))
  const S = SPECIES[sp]
  const n = Math.max(1, Math.round(p.count ?? flockSizeRange(S.id).typical))
  oneFlock(sp, n, x, y, z, hash(p.id, 7), hash(p.id, 8), hash(p.id, 9), p.id % 100000, t, out, 0.5)
}

const PLACED_SPEED: Record<AircraftKind, number> = { airliner: 235, approach: 72, light: 55, heli: 50 }

/** A placed aircraft: passes its point at t0 and flies on along its track (lon/lat in x/y, alt absolute). */
export const PLACED_SPAN: Record<AircraftKind, number> = { airliner: 60, approach: 34, light: 11, heli: 11 }

export function placedAircraft(p: PlacedLife, t: number): Aircraft {
  const kind = (['airliner', 'approach', 'light', 'heli'].includes(p.type) ? p.type : 'light') as AircraftKind
  const v = PLACED_SPEED[kind]
  // a placed aircraft holds exactly the track it was given (only a slight roll in the air)
  const heading = p.heading * Math.PI / 180
  const bank = kind === 'light' || kind === 'heli' ? vnoise(t * 0.05, p.id + 1) * 0.03 : 0
  const s = (t - p.t0) * v
  const x = s * Math.sin(heading), y = s * Math.cos(heading)
  const alt = p.groundAlt + p.height - (kind === 'approach' ? s * Math.tan(3 * Math.PI / 180) : 0)
  return {
    kind, x, y, alt, heading, pitch: kind === 'heli' ? -0.06 : kind === 'approach' ? 0.04 : 0, bank, speed: v, id: p.id % 1000000,
    contrail: kind === 'airliner' && alt > 8500, landingLights: kind !== 'airliner' || alt < 3000,
  }
}

// --- aircraft ------------------------------------------------------------------
export type AircraftKind = 'airliner' | 'approach' | 'light' | 'heli'

export interface Aircraft {
  kind: AircraftKind
  x: number; y: number; alt: number // local ENU (m) relative to the cell anchor; alt above ellipsoid offset by ground
  heading: number
  pitch: number
  bank: number
  speed: number
  contrail: boolean
  landingLights: boolean
  id: number
}

export const AIR_CELL = 60000

/** Aircraft of one 60 km cell, each on a long straight (or gently turning) track. */
export function cellAircraft(seed: number, cx: number, cy: number, t: number, density: number, out: Aircraft[]): void {
  const slots = 10
  for (let k = 0; k < slots; k++) {
    if (hash(seed, cx, cy, k, 21) > density) continue
    const r = hash(seed, cx, cy, k, 22)
    const kind: AircraftKind = r < 0.45 ? 'airliner' : r < 0.65 ? 'approach' : r < 0.88 ? 'light' : 'heli'
    const hdg = hash(seed, cx, cy, k, 23) * TAU
    const off = (hash(seed, cx, cy, k, 24) - 0.5) * AIR_CELL * 0.8
    const spec = {
      airliner: { v: 235, alt: 9500 + 2400 * hash(seed, cx, cy, k, 25), L: 160000 },
      approach: { v: 72, alt: 300 + 1200 * hash(seed, cx, cy, k, 25), L: 40000 },
      light: { v: 55, alt: 350 + 900 * hash(seed, cx, cy, k, 25), L: 50000 },
      heli: { v: 50, alt: 150 + 300 * hash(seed, cx, cy, k, 25), L: 40000 },
    }[kind]
    const L = spec.L
    const s = ((t * spec.v + hash(seed, cx, cy, k, 26) * L) % L) - L / 2
    const sinH = Math.sin(hdg), cosH = Math.cos(hdg)
    let x = s * sinH + off * cosH
    let y = s * cosH - off * sinH
    let alt = spec.alt, pitch = 0, bank = 0, heading = hdg
    if (kind === 'approach') { alt = Math.max(120, spec.alt - (s + L / 2) * Math.tan(3 * Math.PI / 180) * 0.25); pitch = 0.04 }
    if (kind === 'light' || kind === 'heli') {
      // gentle meander: it points where it goes, and leans into its turns
      const side = (tt: number): [number, number] => [vnoise(tt * 0.004, seed + k + 2) * 2000, vnoise(tt * 0.004, seed + k + 3) * 2000]
      const a = side(t - 2), b = side(t), c = side(t + 2)
      const to = (p: [number, number], q: [number, number], dt: number): number => Math.atan2(sinH * spec.v + (q[0] - p[0]) / dt, cosH * spec.v + (q[1] - p[1]) / dt)
      const turn = to(b, c, 2) - to(a, b, 2)
      heading = to(a, c, 4)
      bank = Math.atan((Math.atan2(Math.sin(turn), Math.cos(turn)) / 2) * spec.v / 9.81) + vnoise(t * 0.05 + k, seed + k + 1) * 0.03
      x += b[0]; y += b[1]
    }
    if (kind === 'heli') pitch = -0.06 // nose-down in forward flight
    out.push({
      kind, x, y, alt, heading, pitch, bank, speed: spec.v, id: Math.floor(hash(seed, cx, cy, k, 27) * 1e6),
      contrail: kind === 'airliner' && alt > 8500,
      landingLights: kind === 'approach' || (kind !== 'airliner' && alt < 3000 && kind !== 'heli') || kind === 'heli',
    })
  }
}
