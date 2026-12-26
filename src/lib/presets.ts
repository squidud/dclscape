// Quick presets: one-click shots, motions, conditions and looks that are
// generated relative to the current location's subject and camera.

import type { Project, AimMode } from '../state/store'
import type { Interp, Keyframe, Tracks, ParamValues } from './timeline'
import { bearing, distanceMeters, wrap180 } from './geo'
import { clock } from './clock'
import { sunHour } from './sunTime'
import { CRAFT, flyMove, polar, type Aim, type Craft, type MoveSpec, type Vec3 } from './pilotMoves'

export type PresetCategory = 'Establish' | 'Approach & Reveal' | 'Pass & Track' | 'Top-Down' | 'Heli & FPV' | 'Time & Weather' | 'Look'
/** the categories that move the camera */
export const CAMERA_CATEGORIES: PresetCategory[] = ['Establish', 'Approach & Reveal', 'Pass & Track', 'Top-Down', 'Heli & FPV']

export interface PresetContext {
  subject: { lon: number; lat: number; alt: number }
  values: ParamValues
  duration: number
  dayOfYear: number
  /** sensor width of the current body, mm */
  sensorWidth?: number
}

export interface PresetResult {
  tracks?: Tracks // replaces those tracks
  clearPose?: boolean // remove existing pose tracks first
  aimMode?: AimMode
  duration?: number
  values?: Partial<ParamValues>
  project?: Partial<Project>
  /** shown in the status bar after applying, e.g. why the move was shortened */
  note?: string
}

export interface QuickPreset {
  id: string
  name: string
  category: PresetCategory
  description: string
  build: (ctx: PresetContext) => PresetResult
  /** flies toward the subject over the ground: nothing to do from straight above it */
  fromAside?: boolean
}

let n = 0
const k = (t: number, v: number, interp: Interp = 'smooth'): Keyframe => ({ id: `p${n++}`, t, v, interp })

const smooth = (u: number): number => u * u * (3 - 2 * u)
const easeInOut = (u: number): number => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2)

// --- Camera moves --------------------------------------------------------------
// Every move is flown by the same craft model (pilotMoves.flyMove): real top
// speed and acceleration, a gimbal that follows the aim with a little lag, and
// for hand-flown moves an operator who re-frames now and then. Rules, from an
// audit as a real-estate shooter, a documentary DP, a previz artist, a
// tourism marketer and a first-time user:
//   - start exactly where the camera is, looking where it looks (the first
//     ~1.5 s eases into the move's aim) — nothing jumps;
//   - never faster than the craft can fly. A move that can grow or shrink
//     (arc, push, rise) is sized to the shot length; a move with a fixed shape
//     (full orbit, flyover) lengthens the shot, up to a minute, and says so;
//   - heights are relative to the subject, never absolute altitude;
//   - every move says in the status bar when it was shortened or lengthened.
const DEGR = Math.PI / 180
const SUBJECT: Vec3 = { x: 0, y: 0, z: 0 }
/** Programmed flight (waypoints / intelligent flight modes): smooth, no operator wobble. */
const DRONE: Craft = { vmax: 15, accel: 3, horizon: 0, opHz: 5, opDamp: 0.9, reframe: 0 }
/** Vertical moves: drones climb at about 6 m/s. */
const CLIMB: Craft = { ...DRONE, vmax: 6, accel: 1.5 }
/** Hand-flown: a pilot on the sticks and an operator on the gimbal. */
const HAND: Craft = { ...CRAFT.proDrone }
const MAX_SHOT = 60
const DRONE_NOTE = 'move closer or lengthen the shot for a bigger move'

/** The camera's current position in the subject's local frame (x east, y north, z up, m). */
function here(ctx: PresetContext): Vec3 {
  const { subject, values } = ctx
  return polar(distanceMeters(subject.lon, subject.lat, values.lon, values.lat), bearing(subject.lon, subject.lat, values.lon, values.lat), values.alt - subject.alt)
}
/** Level, from the camera toward the subject; from straight above it, the way the camera faces. */
function toward(ctx: PresetContext, s: Vec3): Vec3 {
  const r = Math.hypot(s.x, s.y), h = ctx.values.heading * DEGR
  return r < 1 ? { x: Math.sin(h), y: Math.cos(h), z: 0 } : { x: -s.x / r, y: -s.y / r, z: 0 }
}
const len3 = (v: Vec3): number => Math.hypot(v.x, v.y, v.z)
const add = (a: Vec3, b: Vec3, k = 1): Vec3 => ({ x: a.x + b.x * k, y: a.y + b.y * k, z: a.z + b.z * k })
const unit = (v: Vec3): Vec3 => { const l = len3(v) || 1; return { x: v.x / l, y: v.y / l, z: v.z / l } }
const UP: Vec3 = { x: 0, y: 0, z: 1 }
function pathLen(pts: Vec3[]): number { let L = 0; for (let i = 1; i < pts.length; i++) L += len3(add(pts[i], pts[i - 1], -1)); return L }
const clamp = (x: number, a: number, b: number): number => Math.max(a, Math.min(b, x))

/** Distance a craft covers in t seconds, from rest to rest (or already moving). */
function reach(c: Craft, t: number, rest = true): number {
  if (!rest) return c.vmax * t
  const v = Math.min(c.vmax, (c.accel * t) / 2)
  return v * (t - v / c.accel)
}
/** Time a craft needs for a route of length L. */
function timeFor(c: Craft, L: number, rest = true): number {
  if (!rest) return L / c.vmax
  return L >= (c.vmax * c.vmax) / c.accel ? c.vmax / c.accel + L / c.vmax : 2 * Math.sqrt(L / c.accel)
}

/** A move with a fixed shape: keep the shot if it can, else lengthen it (up to a minute), else fly faster than real and say so. */
function fixedShape(ctx: PresetContext, craft: Craft, L: number, what: string, rest = true): { craft: Craft; duration: number; note?: string } {
  const need = timeFor(craft, L, rest)
  if (need <= ctx.duration * 1.02) return { craft, duration: ctx.duration }
  if (need <= MAX_SHOT) return { craft, duration: Math.ceil(need), note: `shot lengthened to ${Math.ceil(need)} s to fly the ${what} at real speed (${craft.vmax} m/s)` }
  const v = L / (0.8 * MAX_SHOT)
  return {
    craft: { ...craft, vmax: v, accel: Math.max(craft.accel, v / (0.2 * MAX_SHOT)) },
    duration: MAX_SHOT,
    note: `this ${what} needs ${Math.round(v)} m/s for a ${MAX_SHOT} s shot, faster than a real ${craft === CRAFT.heli ? 'helicopter' : 'drone'}; move closer for a real-speed shot`,
  }
}
/** A move that can be any size: as big as wanted, or as far as the craft gets in the shot. */
function sized(ctx: PresetContext, craft: Craft, want: number, rest = true): { ext: number; note?: string } {
  const can = reach(craft, ctx.duration, rest) * 0.9
  if (want <= can) return { ext: want }
  return { ext: can, note: can < want * 0.5 ? `kept to real ${craft === CRAFT.heli ? 'helicopter' : 'drone'} speed (${Math.round(craft.vmax)} m/s): ${DRONE_NOTE}` : undefined }
}

function anglesTo(pos: Vec3, t: Vec3): { heading: number; pitch: number } {
  const dx = t.x - pos.x, dy = t.y - pos.y, dz = t.z - pos.z
  return { heading: Math.atan2(dx, dy) / DEGR, pitch: Math.atan2(dz, Math.hypot(dx, dy)) / DEGR }
}
/** Ease from where the camera looks now into the move's own aim over the first ~1.5 s. */
function fromLook(ctx: PresetContext, duration: number, aim: Aim): Aim {
  const h0 = ctx.values.heading, p0 = ctx.values.pitch
  const frac = Math.min(0.3, 1.5 / Math.max(1, duration))
  return (u, pos, vel) => {
    const a = aim(u, pos, vel)
    const w = 'heading' in a ? a : anglesTo(pos, a)
    const k = smooth(Math.min(1, u / frac))
    if (k >= 1) return w
    return { heading: h0 + wrap180(w.heading - h0) * k, pitch: p0 + (w.pitch - p0) * k }
  }
}
const fly = (ctx: PresetContext, spec: Omit<MoveSpec, 'minScale'>): ReturnType<typeof flyMove> => flyMove(ctx.subject, { ...spec, minScale: 1 })
const move = (res: ReturnType<typeof flyMove>, note?: string, extra: Partial<PresetResult> = {}): PresetResult =>
  ({ aimMode: 'free', clearPose: true, tracks: res.tracks, duration: Math.max(2, Math.round(res.duration * 10) / 10), note, ...extra })
/** Focal length that shows about `field` metres across at distance d on a sensor. */
const frameFocal = (d: number, sensorW: number, field: number, lo: number, hi: number): number => clamp((d * sensorW) / field, lo, hi)
/** Focal keys that keep the subject the same size as the camera moves (f ∝ distance). */
function focalByDistance(ctx: PresetContext, tracks: Tracks, f0: number, lo: number, hi: number, shrink = 1): Keyframe[] {
  const lon = tracks.lon ?? [], lat = tracks.lat ?? [], alt = tracks.alt ?? []
  const d = (i: number): number => Math.hypot(distanceMeters(ctx.subject.lon, ctx.subject.lat, lon[i].v, lat[i].v), alt[i].v - ctx.subject.alt)
  const d0 = Math.max(1, d(0))
  const T = lon[lon.length - 1]?.t || 1
  return lon.map((key, i) => k(key.t, clamp(f0 * (d(i) / d0) * (1 - (1 - shrink) * (key.t / T)), lo, hi)))
}
const HELI_SENSOR = 24.9
/** A helicopter gimbal operator on a long lens tracks tightly (a laggy follow lost the subject at 170+ mm). */
const HELI_TELE: Craft = { ...CRAFT.heli, opHz: 3.5, opDamp: 0.85, reframe: 0.12 }

const CAMERA_PRESETS: QuickPreset[] = [
  // --- Establish ---------------------------------------------------------------
  {
    id: 'orbitSlow', name: 'Slow Arc', category: 'Establish',
    description: 'Arc up to 45° around the subject at your height and distance, keeping it framed. The classic establishing shot. Farther away means a smaller arc at real drone speed.',
    build: ctx => {
      const s = here(ctx), r = Math.max(5, Math.hypot(s.x, s.y)), a0 = Math.atan2(s.x, s.y) / DEGR
      const { ext, note } = sized(ctx, DRONE, r * 45 * DEGR)
      const arc = ext / r / DEGR
      const route = Array.from({ length: 9 }, (_, i) => (i === 0 ? s : polar(r, a0 + (arc * i) / 8, s.z)))
      return move(fly(ctx, { route, craft: DRONE, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 3 }), note ?? `${Math.round(arc)}° arc`)
    },
  },
  {
    id: 'orbit360', name: 'Orbit 360°', category: 'Establish',
    description: 'A full circle around the subject at your height and distance. The shot lengthens if a real drone needs longer to fly it.',
    build: ctx => {
      const s = here(ctx), r = Math.max(5, Math.hypot(s.x, s.y)), a0 = Math.atan2(s.x, s.y) / DEGR
      const fit = fixedShape(ctx, DRONE, 2 * Math.PI * r, 'orbit')
      const route = Array.from({ length: 25 }, (_, i) => (i === 0 ? s : polar(r, a0 + (360 * i) / 24, s.z)))
      return move(fly(ctx, { route, craft: fit.craft, duration: fit.duration, aim: fromLook(ctx, fit.duration, () => SUBJECT), seed: 4 }), fit.note)
    },
  },
  {
    id: 'vertigoTele', name: 'Telephoto Arc', category: 'Establish',
    description: 'Switches to a stabilised long zoom and drifts sideways around the subject: compressed, monumental parallax. Best from far away.',
    build: ctx => {
      const s = here(ctx), r = Math.max(5, Math.hypot(s.x, s.y)), a0 = Math.atan2(s.x, s.y) / DEGR
      const craft: Craft = { ...HELI_TELE, horizon: 0.04, reframe: 0.06, opHz: 5 }
      const { ext } = sized(ctx, craft, r * 15 * DEGR)
      const arc = ext / r / DEGR
      const route = Array.from({ length: 6 }, (_, i) => (i === 0 ? s : polar(r, a0 + (arc * i) / 5, s.z)))
      const focal = frameFocal(len3(s), HELI_SENSOR, 220, 60, 300)
      return move(fly(ctx, { route, craft, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 31 }), `${Math.round(focal)} mm`, {
        project: { lensId: 'fujinon-25-300', bodyId: 'red-komodo', rigId: 'heli-gimbal' }, values: { focal },
      })
    },
  },
  {
    id: 'opHover', name: 'Hover & Pan', category: 'Establish',
    description: 'GPS hover in place while the operator pans slowly across the subject, from one side of the frame to the other. The craft drifts a little.',
    build: ctx => {
      const s = here(ctx)
      const toSubj = anglesTo(s, SUBJECT)
      const hfov = Math.atan((ctx.sensorWidth ?? 24.9) / 2 / Math.max(1, ctx.values.focal)) / DEGR
      const pan = Math.min(40, hfov * 0.6)
      const route = [s, { x: s.x + 1.5, y: s.y - 1, z: s.z + 0.6 }, { x: s.x + 0.5, y: s.y + 1.2, z: s.z - 0.3 }]
      return move(fly(ctx, {
        route, craft: { ...CRAFT.cineDrone, vmax: 0.6, accel: 0.3 }, duration: ctx.duration, seed: 23,
        aim: fromLook(ctx, ctx.duration, u => ({ heading: toSubj.heading - pan + 2 * pan * easeInOut(u), pitch: toSubj.pitch })),
      }))
    },
  },
  {
    id: 'pedestal', name: 'Pedestal Rise', category: 'Establish',
    description: 'Straight up with the framing locked: rise over the foreground into the view. Climbs at a real 6 m/s.',
    build: ctx => {
      const s = here(ctx)
      const { ext, note } = sized(ctx, CLIMB, Math.max(30, 0.5 * Math.max(40, s.z)))
      const look = { heading: ctx.values.heading, pitch: ctx.values.pitch }
      return move(fly(ctx, { route: [s, add(s, UP, ext / 2), add(s, UP, ext)], craft: CLIMB, duration: ctx.duration, aim: () => look, seed: 5 }), note ?? `rises ${Math.round(ext)} m`)
    },
  },
  // --- Approach & Reveal --------------------------------------------------------
  {
    id: 'pushIn', name: 'Push-In', category: 'Approach & Reveal',
    description: 'Fly along your line of sight toward the subject, closing up to 60% of the distance, keeping it centred.',
    build: ctx => {
      const s = here(ctx), d = len3(s)
      const { ext, note } = sized(ctx, DRONE, 0.6 * d)
      const end = add(s, unit(s), -ext)
      return move(fly(ctx, { route: [s, add(s, unit(s), -ext / 2), end], craft: DRONE, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 6 }), note)
    },
  },
  {
    id: 'pullBack', name: 'Pull-Back Reveal', category: 'Approach & Reveal',
    description: 'Back away along your line of sight, keeping the subject centred as the surroundings open up. Start close for the biggest reveal.',
    build: ctx => {
      const s = here(ctx), d = len3(s)
      const { ext, note } = sized(ctx, DRONE, Math.max(60, d))
      return move(fly(ctx, { route: [s, add(s, unit(s), ext / 2), add(s, unit(s), ext)], craft: DRONE, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 7 }), note)
    },
  },
  {
    id: 'dronie', name: 'Dronie', category: 'Approach & Reveal',
    description: 'Fly backwards and up at about 35°, locked on the subject. The social-media classic: start close to a person or landmark.',
    build: ctx => {
      const s = here(ctx), d = len3(s)
      const craft: Craft = { ...DRONE, vmax: 10 }
      const away = unit({ x: s.x, y: s.y, z: 0 })
      const dir = unit(add({ x: away.x * Math.cos(35 * DEGR), y: away.y * Math.cos(35 * DEGR), z: 0 }, UP, Math.sin(35 * DEGR)))
      const { ext, note } = sized(ctx, craft, Math.max(80, 1.5 * d))
      return move(fly(ctx, { route: [s, add(s, dir, ext / 2), add(s, dir, ext)], craft, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 8 }), note)
    },
  },
  {
    id: 'riseOverRidge', name: 'Rise Over Obstacle', category: 'Approach & Reveal',
    description: 'Start low behind trees, a roof or a ridge, looking level. Fly forward and climb; the operator tilts down late to find the subject.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const fwd = toward(ctx, s)
      const want = { f: Math.min(0.4 * rH, 120), c: Math.max(20, 0.12 * rH + 10) }
      const craft: Craft = { ...CRAFT.cineDrone, vmax: 10 }
      const { ext, note } = sized(ctx, craft, Math.hypot(want.f, want.c) * 1.1)
      const sc = ext / (Math.hypot(want.f, want.c) * 1.1)
      const route = [0, 0.25, 0.5, 0.75, 1].map(t => add(add(s, fwd, want.f * sc * t), UP, want.c * sc * smooth(Math.min(1, t * 1.4))))
      const head = Math.atan2(fwd.x, fwd.y) / DEGR
      return move(fly(ctx, {
        route, craft, duration: ctx.duration, seed: 5,
        aim: fromLook(ctx, ctx.duration, (u, pos) => {
          const k = smooth(clamp((u - 0.45) / 0.45, 0, 1))
          const t = anglesTo(pos, SUBJECT)
          return { heading: head + wrap180(t.heading - head) * k, pitch: t.pitch * k }
        }),
      }), note)
    },
  },
  {
    id: 'tiltUpReveal', name: 'Tilt-Up Reveal', category: 'Approach & Reveal', fromAside: true,
    description: 'Starts looking straight down at the ground, flies toward the subject and tilts up to reveal it on the horizon.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const fwd = toward(ctx, s)
      const { ext, note } = sized(ctx, DRONE, Math.min(Math.max(60, 0.3 * rH), rH * 0.8))
      const head = Math.atan2(fwd.x, fwd.y) / DEGR
      return move(fly(ctx, {
        route: [s, add(s, fwd, ext / 2), add(s, fwd, ext)], craft: DRONE, duration: ctx.duration, seed: 9,
        aim: (u, pos) => ({ heading: head, pitch: -80 + (anglesTo(pos, SUBJECT).pitch + 80) * easeInOut(clamp(u * 1.15, 0, 1)) }),
      }), note)
    },
  },
  {
    id: 'craneTilt', name: 'Crane Up, Tilt Down', category: 'Approach & Reveal',
    description: 'Rise straight up while tilting down to keep the subject centred, like a jib arm. Climbs at a real 6 m/s.',
    build: ctx => {
      const s = here(ctx)
      const { ext, note } = sized(ctx, CLIMB, Math.max(40, 0.6 * Math.hypot(s.x, s.y)))
      return move(fly(ctx, { route: [s, add(s, UP, ext / 2), add(s, UP, ext)], craft: CLIMB, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 10 }), note ?? `rises ${Math.round(ext)} m`)
    },
  },
  {
    id: 'dollyZoom', name: 'Dolly Zoom', category: 'Approach & Reveal',
    description: 'Push in while zooming out on a 24–290 mm zoom: the subject holds its size and the background stretches away.',
    build: ctx => {
      const s = here(ctx), d = len3(s)
      const f0 = clamp(ctx.values.focal, 50, 290)
      const { ext, note } = sized(ctx, DRONE, Math.min(0.6, 1 - 24 / f0) * d)
      const res = fly(ctx, { route: [s, add(s, unit(s), -ext / 2), add(s, unit(s), -ext)], craft: DRONE, duration: ctx.duration, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 11 })
      res.tracks.focal = focalByDistance(ctx, res.tracks, f0, 24, 290)
      return move(res, note, { project: { lensId: 'angenieux-24-290' } })
    },
  },
  // --- Pass & Track -------------------------------------------------------------
  {
    id: 'truck', name: 'Lateral Track', category: 'Pass & Track',
    description: 'Slide sideways to the right with the framing locked: strong parallax between foreground and background.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const hd = ctx.values.heading * DEGR
      const right: Vec3 = { x: Math.cos(hd), y: -Math.sin(hd), z: 0 }
      const { ext, note } = sized(ctx, DRONE, Math.max(30, 0.4 * rH))
      const look = { heading: ctx.values.heading, pitch: ctx.values.pitch }
      return move(fly(ctx, { route: [s, add(s, right, ext / 2), add(s, right, ext)], craft: DRONE, duration: ctx.duration, aim: () => look, seed: 12 }), note)
    },
  },
  {
    id: 'opTrack', name: 'Tracking Pass', category: 'Pass & Track',
    description: 'Hand-flown: fly past the subject at a steady speed while the operator pans to hold it. Big parallax, real pan lag.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const toS = toward(ctx, s)
      const perp: Vec3 = { x: toS.y, y: -toS.x, z: 0 }
      const dir = unit(add({ x: perp.x * Math.cos(25 * DEGR), y: perp.y * Math.cos(25 * DEGR), z: 0 }, toS, Math.sin(25 * DEGR)))
      const { ext, note } = sized(ctx, HAND, Math.max(60, 1.2 * rH), false)
      const route = [0, 0.25, 0.5, 0.75, 1].map(t => add(s, dir, ext * t))
      return move(fly(ctx, { route, craft: HAND, duration: ctx.duration, rest: false, aim: fromLook(ctx, ctx.duration, () => SUBJECT), seed: 9 }), note)
    },
  },
  {
    id: 'flyover', name: 'Flyover', category: 'Pass & Track',
    description: 'Fly straight over the subject and beyond, tilting down to follow it, then looking ahead. The shot lengthens if a real drone needs longer.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const a0 = Math.atan2(s.x, s.y) / DEGR
      const z = Math.max(s.z, 40)
      const beyond = Math.max(0.5 * rH, 60)
      const over: Vec3 = { x: 0, y: 0, z }
      const route = [s, { x: s.x * 0.5, y: s.y * 0.5, z: (s.z + z) / 2 }, over, polar(beyond * 0.5, a0 + 180, z), polar(beyond, a0 + 180, z)]
      const fit = fixedShape(ctx, DRONE, pathLen(route), 'flyover')
      const ahead = polar(beyond * 2.5, a0 + 180, 0)
      const fwd = toward(ctx, s)
      return move(fly(ctx, {
        route, craft: fit.craft, duration: fit.duration, seed: 13,
        aim: fromLook(ctx, fit.duration, (_u, pos) => {
          const along = (pos.x - s.x) * fwd.x + (pos.y - s.y) * fwd.y
          const kk = smooth(clamp((along - (rH - 1.2 * z)) / (1.6 * z), 0, 1))
          return { x: ahead.x * kk, y: ahead.y * kk, z: 0 }
        }),
      }), fit.note)
    },
  },
  {
    id: 'opPullUp', name: 'Low Run & Pull-Up', category: 'Pass & Track',
    description: 'Hand-flown: drop low and race toward the subject, then pull up hard and tilt down to hold it as you arrive above.',
    build: ctx => {
      const s = here(ctx), rH = Math.max(40, Math.hypot(s.x, s.y))
      const a0 = Math.atan2(s.x, s.y) / DEGR
      const route = [s, polar(rH * 0.55, a0, 10), polar(rH * 0.2, a0, Math.min(rH * 0.15, 40) + 15), polar(rH * 0.05, a0, Math.min(rH * 0.35, 90) + 30)]
      const fit = fixedShape(ctx, HAND, pathLen(route), 'run')
      return move(fly(ctx, { route, craft: fit.craft, duration: fit.duration, seed: 21, aim: fromLook(ctx, fit.duration, () => SUBJECT) }), fit.note)
    },
  },
  // --- Top-Down -------------------------------------------------------------------
  {
    id: 'topDownRise', name: "God's-Eye Rise", category: 'Top-Down',
    description: 'Look straight down from where you are and rise with a slow rotation. Put the camera over the subject first.',
    build: ctx => {
      const s = here(ctx)
      const { ext, note } = sized(ctx, CLIMB, Math.max(60, 1.5 * Math.max(30, s.z)))
      const h0 = ctx.values.heading, spin = Math.min(45, 3 * ctx.duration)
      return move(fly(ctx, { route: [s, add(s, UP, ext / 2), add(s, UP, ext)], craft: CLIMB, duration: ctx.duration, seed: 14, aim: u => ({ heading: h0 + spin * u, pitch: -90 }) }), note ?? `rises ${Math.round(ext)} m`)
    },
  },
  {
    id: 'topDownTrack', name: 'Top-Down Track', category: 'Top-Down',
    description: 'Look straight down and glide forward at a steady speed, like a moving map.',
    build: ctx => {
      const s = here(ctx)
      const hd = ctx.values.heading * DEGR
      const fwd: Vec3 = { x: Math.sin(hd), y: Math.cos(hd), z: 0 }
      const { ext, note } = sized(ctx, DRONE, Math.max(100, 1.5 * Math.max(40, s.z)), false)
      const h0 = ctx.values.heading
      return move(fly(ctx, { route: [s, add(s, fwd, ext / 2), add(s, fwd, ext)], craft: DRONE, duration: ctx.duration, rest: false, seed: 15, aim: () => ({ heading: h0, pitch: -90 }) }), note)
    },
  },
  // --- Heli & FPV -----------------------------------------------------------------
  {
    id: 'opHeli', name: 'Helicopter Pass', category: 'Heli & FPV',
    description: 'A helicopter on a long lens banks around the subject at speed; gyro-stabilised mount with a hint of bank in the horizon.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const R = Math.max(rH, 150), a0 = Math.atan2(s.x, s.y) / DEGR
      const z = Math.max(s.z, 60)
      const sweep = Math.min(120, (CRAFT.heli.vmax * ctx.duration * 0.85) / R / DEGR)
      const dip = 0.15 * Math.min(1, sweep / 120) // swing in toward the subject, less on a short pass
      const route = Array.from({ length: 8 }, (_, i) => { const t = i / 7; return i === 0 ? s : polar(R * (1 - dip * Math.sin(Math.PI * t)), a0 + sweep * t, z) })
      const focal = frameFocal(Math.hypot(R, z), HELI_SENSOR, 300, 25, 300)
      return move(fly(ctx, { route, craft: HELI_TELE, duration: ctx.duration, rest: false, seed: 13, rate: 3, aim: fromLook(ctx, ctx.duration, () => SUBJECT) }), `${Math.round(sweep)}° pass at ${Math.round(focal)} mm`, {
        project: { bodyId: 'red-komodo', lensId: 'fujinon-25-300', rigId: 'heli-gimbal' }, values: { focal },
      })
    },
  },
  {
    id: 'heliApproach', name: 'Helicopter Approach', category: 'Heli & FPV',
    description: 'A helicopter runs in toward the subject on a long zoom, zooming out as it closes so the subject grows slowly.',
    build: ctx => {
      const s = here(ctx), d = len3(s)
      const { ext, note } = sized(ctx, CRAFT.heli, 0.6 * d, false)
      const f0 = frameFocal(d, HELI_SENSOR, 300, 40, 300)
      const res = fly(ctx, { route: [s, add(s, unit(s), -ext / 2), add(s, unit(s), -ext)], craft: HELI_TELE, duration: ctx.duration, rest: false, seed: 17, rate: 3, aim: fromLook(ctx, ctx.duration, () => SUBJECT) })
      res.tracks.focal = focalByDistance(ctx, res.tracks, f0, 25, 300, 1.25)
      return move(res, note, { project: { bodyId: 'red-komodo', lensId: 'fujinon-25-300', rigId: 'heli-gimbal' } })
    },
  },
  {
    id: 'fpvDive', name: 'FPV Dive', category: 'Heli & FPV',
    description: 'Freestyle FPV: race toward the subject, pop up over it, plunge down the far side and pull out low and banking. Hard-mounted fisheye, horizon banks with the quad.',
    build: ctx => {
      const s = here(ctx), rH = Math.hypot(s.x, s.y)
      const D = clamp(ctx.duration, 5, 12)
      const L = reach(CRAFT.fpv, D) * 0.85
      const fwd = toward(ctx, s)
      const side: Vec3 = { x: fwd.y, y: -fwd.x, z: 0 }
      const c = clamp(rH, 0.12 * L, 0.45 * L) // from close above, a short run-up
      const at = (f: number, sd: number, z: number): Vec3 => ({ ...add(add({ x: s.x, y: s.y, z: 0 }, fwd, f), side, sd), z })
      const route = [s, at(c, 0, s.z + 8), at(c + 0.15 * L, 0, Math.max(12, s.z * 0.25)), at(c + 0.3 * L, 0.08 * L, 8), at(c + 0.45 * L, 0.2 * L, 6)]
      let way = { heading: Math.atan2(fwd.x, fwd.y) / DEGR, pitch: anglesTo(s, route[1]).pitch }
      return move(fly(ctx, {
        route, craft: CRAFT.fpv, duration: D, seed: 17, rate: 8,
        // the camera points where the quad flies: along the first leg until it moves, and on as it last flew when it stops
        aim: fromLook(ctx, D, (_u, _pos, vel) => {
          const over = Math.hypot(vel.x, vel.y)
          if (Math.hypot(over, vel.z) >= 0.5) way = { heading: over >= Math.max(1, 0.08 * Math.abs(vel.z)) ? Math.atan2(vel.x, vel.y) / DEGR : way.heading, pitch: Math.atan2(vel.z, over + 1e-3) / DEGR }
          return way
        }),
      }), rH > c + 1 ? 'dives at the point it can reach, short of the subject' : undefined, { project: { bodyId: 'gopro-hero11', lensId: 'gopro-hero11-wide', rigId: 'fpv-freestyle' }, values: { focal: 2.7 } })
    },
  },
]

/** What the preset does in this view, or why it can do nothing there. */
export function buildPreset(p: QuickPreset, ctx: PresetContext): PresetResult | string {
  if (CAMERA_CATEGORIES.includes(p.category)) {
    const s = here(ctx)
    if (len3(s) < 2) return 'the camera is right at its subject. Fly back a little first'
    if (p.fromAside === true && Math.hypot(s.x, s.y) < 5) return 'the camera is straight above its subject. Fly to one side first'
  }
  return p.build(ctx)
}

// --- Conditions ------------------------------------------------------------------
// Low sun goes by the sun's height: half past six is a warm evening in Chicago in June and deep night in Sydney.
type Half = 'morning' | 'evening'
/** the hour the sun is this high, with a word when it never is on that date */
function low(ctx: PresetContext, elevation: number, half: Half): { hour: number; note: string } {
  const { hour, never } = sunHour(elevation, half, ctx.values.lat, ctx.dayOfYear)
  return { hour, note: never == null ? clock(hour) : `the sun gets no ${never} here on this date` }
}
/** the sun moving between two heights over the shot */
function sweep(ctx: PresetContext, from: number, to: number, half: Half): { keys: Keyframe[]; note?: string } {
  const a = low(ctx, from, half), b = low(ctx, to, half)
  if (Math.abs(b.hour - a.hour) > 0.25) return { keys: [k(0, a.hour, 'linear'), k(ctx.duration, b.hour, 'linear')], note: `${clock(a.hour)} to ${clock(b.hour)}` }
  // a day without a sunset (or without a sun): the hours around where it is lowest (or highest)
  const mid = Math.min(22.5, Math.max(1.5, a.hour))
  return { keys: [k(0, mid - 1.5, 'linear'), k(ctx.duration, mid + 1.5, 'linear')], note: a.note }
}
const DRY = { fog: 0, rain: 0, snow: 0, lightning: 0 }

export const QUICK_PRESETS: QuickPreset[] = [
  ...CAMERA_PRESETS,
  // --- Time & weather ------------------------------------------------------
  { id: 'goldenHour', name: 'Golden Hour', category: 'Time & Weather', description: 'Low warm sun about an hour before sunset.', build: ctx => { const { hour, note } = low(ctx, 8, 'evening'); return { values: { ...DRY, timeOfDay: hour, coverage: 0.25, haze: 0.25 }, note } } },
  { id: 'blueHour', name: 'Blue Hour', category: 'Time & Weather', description: 'Just after sunset: deep blue ambient light.', build: ctx => { const { hour, note } = low(ctx, -6, 'evening'); return { values: { ...DRY, timeOfDay: hour, coverage: 0.15, haze: 0.2 }, note } } },
  { id: 'harshNoon', name: 'Midday Sun', category: 'Time & Weather', description: 'High contrast overhead sun with fair-weather cumulus.', build: () => ({ project: { cloudType: 'cumulus' }, values: { ...DRY, timeOfDay: 12.8, coverage: 0.3, haze: 0.1 } }) },
  {
    id: 'sunsetLapse', name: 'Sunset Timelapse', category: 'Time & Weather',
    description: 'Sun sets over the shot duration — pair with any motion for a hyperlapse.',
    build: ctx => { const { keys, note } = sweep(ctx, 13, -9, 'evening'); return { tracks: { timeOfDay: keys }, values: { ...DRY, coverage: 0.3 }, note } },
  },
  {
    id: 'sunriseLapse', name: 'Sunrise Timelapse', category: 'Time & Weather',
    description: 'From pre-dawn blue to morning light with fog burning off.',
    build: ctx => { const { keys, note } = sweep(ctx, -8, 18, 'morning'); return { tracks: { timeOfDay: keys, fog: [k(0, 0.7, 'ease'), k(ctx.duration, 0.05, 'ease')] }, values: { rain: 0, snow: 0, lightning: 0 }, note } },
  },
  {
    id: 'stormRoll', name: 'Storm Rolls In', category: 'Time & Weather',
    description: 'Clouds build to overcast with towering cells; rain arrives at the end.',
    build: ctx => ({
      project: { cloudType: 'cumulonimbus' },
      tracks: { coverage: [k(0, 0.25, 'ease'), k(ctx.duration, 0.85, 'ease')], rain: [k(0, 0, 'ease'), k(ctx.duration * 0.6, 0, 'ease'), k(ctx.duration, 0.7, 'ease')], wind: [k(0, 0.3), k(ctx.duration, 0.9)] },
    }),
  },
  { id: 'overcast', name: 'Overcast', category: 'Time & Weather', description: 'Flat, soft light under a low stratus deck.', build: () => ({ project: { cloudType: 'stratus' }, values: { coverage: 0.85, haze: 0.35, rain: 0, snow: 0 } }) },
  { id: 'morningFog', name: 'Morning Fog', category: 'Time & Weather', description: 'Low sun and ground fog hugging the terrain.', build: ctx => { const { hour, note } = low(ctx, 12, 'morning'); return { values: { ...DRY, timeOfDay: hour, fog: 0.75, haze: 0.5, coverage: 0.15 }, note } } },
  { id: 'snowfall', name: 'Snowfall', category: 'Time & Weather', description: 'Grey sky with steady falling snow.', build: () => ({ project: { cloudType: 'stratus' }, values: { coverage: 0.9, snow: 0.7, rain: 0, haze: 0.45, kelvin: 6200 } }) },
  { id: 'rainy', name: 'Rain', category: 'Time & Weather', description: 'Overcast with steady rain streaks and wet haze.', build: () => ({ project: { cloudType: 'stratus' }, values: { coverage: 0.95, rain: 0.6, snow: 0, haze: 0.5, wind: 0.5 } }) },
  { id: 'cirrus', name: 'High Cirrus', category: 'Time & Weather', description: 'Clear lower sky with wispy high-altitude cloud.', build: () => ({ project: { cloudType: 'cirrus' }, values: { coverage: 0.5, haze: 0.1 } }) },
  // --- Looks ----------------------------------------------------------------
  { id: 'lookFilmNews', name: '1960s B&W News Helicopter', category: 'Look', description: '16 mm monochrome film, an open-door mount, and a 4:3 frame.', build: () => ({ project: { bodyId: 'film-16-bw', lensId: 'angenieux-12-120', rigId: 'heli-door', fps: 24, resolutionId: 'sd43', displayTransform: 'filmic-soft', grain: 1.4, bloom: 0.35 }, values: { focal: 25, iso: 160, shake: 1, tstop: 5.6 } }) },
  { id: 'lookTape', name: '1980s Composite Tape Camcorder', category: 'Look', description: 'Soft luma, delayed color, tape noise, and a 4:3 frame.', build: () => ({ project: { bodyId: 'tape-composite', lensId: 'camcorder-zoom', rigId: 'heli-door', fps: 29.97, resolutionId: 'sd43', displayTransform: 'filmic-soft', grain: 0.25, bloom: 0.25 }, values: { focal: 6, iso: 100, shake: 0.85 } }) },
  { id: 'lookEng', name: '2009 HD News Helicopter', category: 'Look', description: '1080i broadcast video from a 2/3" 3-CCD news camera on a stabilized helicopter mount: crisp, edge-enhanced, combing on motion, CCD smear from the sun.', build: () => ({ project: { bodyId: 'eng-interlaced', lensId: 'canon-j14', rigId: 'heli-gimbal', fps: 29.97, resolutionId: 'hd', displayTransform: 'filmic-soft', grain: 0.3, bloom: 0.25 }, values: { focal: 30, iso: 320, shake: 0.75 } }) },
  { id: 'lookSdHeli', name: '2000s SD Broadcast Helicopter', category: 'Look', description: 'Gyro-stabilized ball on a news helicopter: long 2/3" servo zoom, interlaced SD, warm broadcast color.', build: () => ({ project: { bodyId: 'eng-interlaced', lensId: 'canon-j14', rigId: 'heli-gimbal', fps: 29.97, resolutionId: 'sd43', displayTransform: 'aces', grain: 0.2, bloom: 0.3 }, values: { focal: 90, iso: 320, shake: 0.5, kelvin: 5200 } }) },
  { id: 'lookBlockbuster', name: 'Blockbuster Anamorphic', category: 'Look', description: '2x anamorphic, blue streak flares, 2.39 scope, ARRI ALEXA 35.', build: () => ({ project: { bodyId: 'arri-alexa35', lensId: 'panavision-c40', resolutionId: 'scope4k', rigId: 'cine-octo', grain: 0.4, bloom: 0.6 }, values: { focal: 40 } }) },
  { id: 'lookDoc', name: 'Documentary Drone', category: 'Look', description: 'DJI Mavic 3 Pro with its own colour, UHD.', build: () => ({ project: { bodyId: 'dji-mavic3-pro', lensId: 'dji-mavic3-24', resolutionId: 'uhd', rigId: 'gimbal-pro', displayTransform: 'camera', grain: 0.3, bloom: 0.4 }, values: { focal: 12.3 } }) },
  { id: 'lookVintage', name: '70s Vintage', category: 'Look', description: 'Low-contrast glass, warm flares, heavy grain, heli door shake.', build: () => ({ project: { bodyId: 'red-komodo', lensId: 'zeiss-super-speed-25', rigId: 'heli-door', displayTransform: 'filmic-soft', grain: 1.2, bloom: 0.9 }, values: { focal: 25, kelvin: 4800 } }) },
  { id: 'lookNatGeo', name: 'Wildlife Heli Tele', category: 'Look', description: 'Long zoom on a stabilised heli gimbal, compressed and calm.', build: () => ({ project: { bodyId: 'arri-mini-lf', lensId: 'angenieux-24-290', rigId: 'heli-gimbal', grain: 0.3 }, values: { focal: 200 } }) },
  { id: 'lookFPV', name: 'Raw FPV', category: 'Look', description: 'GoPro fisheye, unstabilised freestyle shake, punchy.', build: () => ({ project: { bodyId: 'gopro-hero11', lensId: 'gopro-hero11-wide', rigId: 'fpv-freestyle', displayTransform: 'camera', grain: 0.6 }, values: { focal: 2.7 } }) },
  { id: 'lookAmber', name: 'Amber Anamorphic', category: 'Look', description: '1.8x anamorphic with amber streaks and golden halation.', build: () => ({ project: { bodyId: 'dji-inspire3', lensId: 'ana-orion-1-8', resolutionId: 'scope4k', rigId: 'cine-octo' }, values: { focal: 32 } }) },
]

export const PRESET_CATEGORIES: PresetCategory[] = [...CAMERA_CATEGORIES, 'Time & Weather', 'Look']
