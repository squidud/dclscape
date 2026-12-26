// "Operated" camera moves: instead of drawing an ideal geometric curve, these
// fly a simulated aircraft along a route with real speed/acceleration limits
// and let a simulated camera operator follow the action with a human response
// (lag, slight overshoot, small re-framing corrections). The result is baked to
// keyframes so it stays fully editable.
//
// Conventions: positions are ENU metres relative to the subject (x east,
// y north, z up above the subject's altitude). Headings are compass degrees.

import type { Keyframe, Tracks } from './timeline'
import { offsetGeo, wrap180 } from './geo'

export interface Vec3 { x: number; y: number; z: number }

export interface Craft {
  /** cruise speed cap, m/s */
  vmax: number
  /** longitudinal acceleration, m/s² (how hard the pilot / flight controller ramps) */
  accel: number
  /** fraction of the coordinated-turn bank angle that reaches the image horizon (0 gimbal … 1 hard-mounted) */
  horizon: number
  /** camera operator: natural frequency (rad/s) and damping of the pan/tilt response */
  opHz: number
  opDamp: number
  /** size of the operator's small re-framing corrections, degrees */
  reframe: number
  /** fixed camera uptilt relative to the craft (FPV) — pitch follows the craft attitude */
  uptilt?: number
}

export const CRAFT = {
  cineDrone: { vmax: 9, accel: 1.6, horizon: 0, opHz: 2.2, opDamp: 0.75, reframe: 0.6 },
  proDrone: { vmax: 15, accel: 3, horizon: 0, opHz: 2.6, opDamp: 0.7, reframe: 0.9 },
  heli: { vmax: 55, accel: 2.5, horizon: 0.12, opHz: 1.4, opDamp: 0.8, reframe: 0.35 },
  fpv: { vmax: 32, accel: 14, horizon: 1, opHz: 7, opDamp: 0.55, reframe: 0, uptilt: 28 },
} satisfies Record<string, Craft>

/** what the camera looks at, as a function of normalised time u and craft position */
export type Aim = (u: number, pos: Vec3, vel: Vec3) => Vec3 | { heading: number; pitch: number }

export interface MoveSpec {
  route: Vec3[]
  craft: Craft
  aim: Aim
  /** wanted shot length; extended if the craft can't fly the route that fast */
  duration: number
  /** ease in/out the speed (true) or start/end already moving (false, e.g. flybys) */
  rest?: boolean
  seed?: number
  /** keys per second in the baked result */
  rate?: number
  /**
   * If the craft can't fly the route in `duration` at its real speed, shrink the
   * route about the subject (same shape and angles, tighter) down to this
   * fraction before letting the shot run long. 1 = never shrink.
   */
  minScale?: number
}

// --- route: Catmull-Rom through the waypoints, arc-length table --------------------
// Its height never swings past a waypoint's: a dive to 8 m above the ground would dip below it first.
function catmull(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
  const t2 = t * t, t3 = t2 * t
  const f = (a: number, b: number, c: number, d: number): number => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3)
  const slope = (before: number, after: number): number => (before * after <= 0 ? 0 : Math.sign(before) * Math.min(Math.abs(before + after) / 2, 3 * Math.abs(before), 3 * Math.abs(after)))
  const rise = p2.z - p1.z, m1 = slope(p1.z - p0.z, rise), m2 = slope(rise, p3.z - p2.z)
  return { x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y), z: p1.z + m1 * t + (3 * rise - 2 * m1 - m2) * t2 + (m1 + m2 - 2 * rise) * t3 }
}
function buildRoute(pts: Vec3[]): { at: (s: number) => Vec3; length: number } {
  const ext = [pts[0], ...pts, pts[pts.length - 1]]
  const dense: Vec3[] = []
  for (let i = 1; i < ext.length - 2; i++) for (let j = 0; j < 40; j++) dense.push(catmull(ext[i - 1], ext[i], ext[i + 1], ext[i + 2], j / 40))
  dense.push(pts[pts.length - 1])
  const cum = [0]
  for (let i = 1; i < dense.length; i++) cum.push(cum[i - 1] + Math.hypot(dense[i].x - dense[i - 1].x, dense[i].y - dense[i - 1].y, dense[i].z - dense[i - 1].z))
  const length = cum[cum.length - 1]
  const at = (s: number): Vec3 => {
    s = Math.max(0, Math.min(length, s))
    let lo = 0, hi = cum.length - 1
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m }
    const f = (s - cum[lo]) / Math.max(1e-9, cum[hi] - cum[lo])
    const a = dense[lo], b = dense[hi]
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f }
  }
  return { at, length }
}

// --- speed profile: trapezoid with smooth (jerk-limited-ish) corners ----------------
function speedProfile(length: number, duration: number, c: Craft, rest: boolean): { s: (t: number) => number; T: number } {
  if (length < 0.01) return { s: () => 0, T: duration }
  if (!rest) {
    const v = Math.min(c.vmax, length / duration)
    const T = length / v
    return { s: t => v * t, T }
  }
  // find cruise v so that accel + cruise + decel fits the duration
  // length = v*T - v²/a  →  v = (a T - sqrt(a²T² - 4 a L)) / 2
  const a = c.accel
  const disc = a * a * duration * duration - 4 * a * length
  let v = disc >= 0 ? (a * duration - Math.sqrt(disc)) / 2 : c.vmax + 1
  if (v > c.vmax) v = c.vmax
  // too short to reach cruise: triangular profile
  if (v * v / a > length) v = Math.sqrt(a * length)
  const ta = v / a
  const da = 0.5 * v * ta
  const T = 2 * ta + Math.max(0, (length - 2 * da) / v)
  // smoothstep-shaped ramps of the same area as the linear ramp
  const ramp = (t: number): number => { const u = Math.min(1, t / ta); return v * ta * (u * u * u * (1 - u / 2)) }
  return {
    T,
    s: t => {
      if (t <= ta) return ramp(t)
      if (t >= T - ta) return length - ramp(T - t)
      return da + v * (t - ta)
    },
  }
}

// --- seeded noise for the operator --------------------------------------------------
function hash(i: number, s: number): number {
  let h = Math.imul(i | 0, 374761393) ^ Math.imul(s | 0, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return (((h ^ (h >>> 16)) >>> 0) / 4294967296) * 2 - 1
}
/** occasional small re-framing nudges: eased steps every ~2–4 s */
function reframe(t: number, s: number): number {
  const seg = Math.floor(t / 2.7), f = t / 2.7 - seg
  const e = f < 0.35 ? (f / 0.35) * (f / 0.35) * (3 - 2 * (f / 0.35)) : 1
  return hash(seg, s) * (1 - e) + hash(seg + 1, s) * e
}

const DEG = 180 / Math.PI

/**
 * Fly the move and bake it to pose tracks (lon, lat, alt, heading, pitch, roll),
 * aim mode free. Returns the tracks and the shot length actually flown.
 */
export function flyMove(subject: { lon: number; lat: number; alt: number }, spec: MoveSpec): { tracks: Tracks; duration: number } {
  const c = spec.craft
  const rest = spec.rest !== false
  const scaled = (k: number): Vec3[] => spec.route.map(p => ({ x: p.x * k, y: p.y * k, z: p.z * k }))
  let route = buildRoute(spec.route)
  let prof = speedProfile(route.length, spec.duration, c, rest)
  const minScale = spec.minScale ?? 0.22
  if (prof.T > spec.duration * 1.05 && minScale < 1) {
    // binary-search the largest scale that fits the shot length
    let lo = minScale, hi = 1
    for (let i = 0; i < 14; i++) {
      const m = (lo + hi) / 2
      const r = buildRoute(scaled(m))
      if (speedProfile(r.length, spec.duration, c, rest).T <= spec.duration * 1.02) lo = m; else hi = m
    }
    route = buildRoute(scaled(lo))
    prof = speedProfile(route.length, spec.duration, c, rest)
  }
  const T = Math.max(1, prof.T)
  const dt = 1 / 60
  const seed = spec.seed ?? 11
  const rate = spec.rate ?? 4

  // operator state: heading/pitch as a damped 2nd-order follower of the aim
  let hd = 0, pt = 0, hv = 0, pv = 0
  let prevPos = route.at(prof.s(0)), prevVel: Vec3 = { x: 0, y: 0, z: 0 }
  let prevYaw = 0, bank = 0
  const out: { t: number; p: Vec3; h: number; pitch: number; roll: number }[] = []
  const nSteps = Math.ceil(T / dt)
  const nextKeyEvery = Math.max(1, Math.round(1 / (rate * dt)))
  const w = c.opHz, z = c.opDamp

  const aimAngles = (u: number, pos: Vec3, vel: Vec3): { heading: number; pitch: number } => {
    const a = spec.aim(u, pos, vel)
    if ('heading' in a) return a
    const dx = a.x - pos.x, dy = a.y - pos.y, dz = a.z - pos.z
    return { heading: Math.atan2(dx, dy) * DEG, pitch: Math.atan2(dz, Math.hypot(dx, dy)) * DEG }
  }

  for (let i = 0; i <= nSteps; i++) {
    const t = Math.min(T, i * dt)
    const pos = route.at(prof.s(t))
    const vel = i === 0 ? { x: 0, y: 0, z: 0 } : { x: (pos.x - prevPos.x) / dt, y: (pos.y - prevPos.y) / dt, z: (pos.z - prevPos.z) / dt }
    const want = aimAngles(t / T, pos, vel)
    // operator imperfection: small re-framing offsets
    want.heading += reframe(t, seed) * c.reframe
    want.pitch += reframe(t, seed + 7) * c.reframe * 0.6
    if (i === 0) { hd = want.heading; pt = want.pitch }
    else if (c.uptilt != null) {
      // FPV: camera is hard-mounted; it points where the craft points
      hd = want.heading; pt = want.pitch
    } else {
      // damped follow (semi-implicit Euler)
      const eh = wrap180(want.heading - hd), ep = want.pitch - pt
      hv += (w * w * eh - 2 * z * w * hv) * dt; hd += hv * dt
      pv += (w * w * ep - 2 * z * w * pv) * dt; pt += pv * dt
    }
    // coordinated-turn bank: tan φ = v·ω / g
    const sp = Math.hypot(vel.x, vel.y)
    const yaw = Math.atan2(vel.x, vel.y)
    const yawRate = i > 1 && sp > 0.5 ? wrap180((yaw - prevYaw) * DEG) / DEG / dt : 0
    const targetBank = Math.atan((sp * yawRate) / 9.81) * DEG
    bank += (Math.max(-60, Math.min(60, targetBank)) - bank) * Math.min(1, dt * 3)
    prevYaw = yaw
    prevPos = pos; prevVel = vel
    if (i % nextKeyEvery === 0 || i === nSteps) {
      let pitch = pt
      if (c.uptilt != null) {
        // FPV: forward speed pitches the craft nose-down; the camera's uptilt compensates
        const nose = -Math.atan(sp / 18) * DEG * 0.9
        pitch = Math.max(-89, Math.min(60, want.pitch + nose + c.uptilt * Math.min(1, sp / 12) * 0.35))
      }
      // the last step can land a hair after a regular key: replace that key
      // rather than add a second one at almost the same time (two keys
      // milliseconds apart made the smooth curves overshoot wildly)
      const o = { t, p: pos, h: hd, pitch, roll: -bank * c.horizon }
      if (out.length > 0 && t - out[out.length - 1].t < 0.5 / rate) out[out.length - 1] = o
      else out.push(o)
    }
  }
  void prevVel

  const tracks: Tracks = { lon: [], lat: [], alt: [], heading: [], pitch: [], roll: [] }
  let n = 0
  const key = (t: number, v: number): Keyframe => ({ id: `fm${n++}`, t, v, interp: 'smooth' })
  let lastH = out[0]?.h ?? 0
  for (const o of out) {
    const g = offsetGeo(subject.lon, subject.lat, o.p.x, o.p.y)
    let h = o.h
    while (h - lastH > 180) h -= 360
    while (h - lastH < -180) h += 360
    lastH = h
    tracks.lon.push(key(o.t, g.lon)); tracks.lat.push(key(o.t, g.lat)); tracks.alt.push(key(o.t, subject.alt + o.p.z))
    tracks.heading.push(key(o.t, h)); tracks.pitch.push(key(o.t, Math.max(-90, Math.min(90, o.pitch)))); tracks.roll.push(key(o.t, o.roll))
  }
  return { tracks, duration: Math.round(T * 100) / 100 }
}

// --- helpers for building routes ------------------------------------------------------
export const polar = (r: number, bearingDeg: number, z: number): Vec3 => {
  const a = bearingDeg / DEG
  return { x: Math.sin(a) * r, y: Math.cos(a) * r, z }
}
export const lerp3 = (a: Vec3, b: Vec3, f: number): Vec3 => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f })
