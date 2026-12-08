// Quick presets: one-click shots, motions, conditions and looks that are
// generated relative to the current location's subject and camera.

import type { Project, AimMode } from '../state/store'
import type { Interp, Keyframe, Tracks, ParamValues } from './timeline'
import { bearing, distanceMeters, offsetGeo } from './geo'
import { CRAFT, flyMove, polar, type Vec3 } from './pilotMoves'

export type PresetCategory = 'Pilot' | 'Motion' | 'Reveal' | 'Aerial Classic' | 'Time & Weather' | 'Look'

export interface PresetContext {
  subject: { lon: number; lat: number; alt: number }
  values: ParamValues
  duration: number
}

export interface PresetResult {
  tracks?: Tracks // replaces those tracks
  clearPose?: boolean // remove existing pose tracks first
  aimMode?: AimMode
  duration?: number
  values?: Partial<ParamValues>
  project?: Partial<Project>
}

export interface QuickPreset {
  id: string
  name: string
  category: PresetCategory
  description: string
  build: (ctx: PresetContext) => PresetResult
}

let n = 0
const k = (t: number, v: number, interp: Interp = 'smooth'): Keyframe => ({ id: `p${n++}`, t, v, interp })

// Sample a parametric path into keyframes on every track.
function sampleTracks(
  duration: number,
  steps: number,
  fn: (u: number) => Record<string, number>,
  interp: Interp = 'smooth',
): Tracks {
  const tracks: Tracks = {}
  for (let i = 0; i <= steps; i++) {
    const u = i / steps
    const vals = fn(u)
    for (const [id, v] of Object.entries(vals)) {
      ;(tracks[id] ??= []).push(k(u * duration, v, interp))
    }
  }
  // unwrap headings so the curves don't spin the long way round
  for (const id of ['heading', 'roll']) {
    const t = tracks[id]
    if (t == null) continue
    for (let i = 1; i < t.length; i++) {
      while (t[i].v - t[i - 1].v > 180) t[i].v -= 360
      while (t[i].v - t[i - 1].v < -180) t[i].v += 360
    }
  }
  return tracks
}

const easeInOut = (u: number): number => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2)
const smooth = (u: number): number => u * u * (3 - 2 * u)

function orbitCtx(ctx: PresetContext): { r: number; a0: number; h: number } {
  const { subject, values } = ctx
  const r = Math.max(20, distanceMeters(subject.lon, subject.lat, values.lon, values.lat))
  const a0 = bearing(subject.lon, subject.lat, values.lon, values.lat)
  return { r, a0, h: values.alt - subject.alt }
}

function orbitPoint(s: PresetContext['subject'], r: number, angleDeg: number): { lon: number; lat: number } {
  const a = (angleDeg * Math.PI) / 180
  return offsetGeo(s.lon, s.lat, Math.sin(a) * r, Math.cos(a) * r)
}

const targetTracks = (ctx: PresetContext, d: number): Tracks => ({
  tLon: [k(0, ctx.subject.lon, 'linear'), k(d, ctx.subject.lon, 'linear')],
  tLat: [k(0, ctx.subject.lat, 'linear'), k(d, ctx.subject.lat, 'linear')],
  tAlt: [k(0, ctx.subject.alt, 'linear'), k(d, ctx.subject.alt, 'linear')],
})


// --- Pilot: simulated flights with a human operator ---------------------------
// Each of these flies a real route with the platform's speed/acceleration
// limits and has an operator follow the subject with human lag, a touch of
// overshoot and small re-framing corrections, then bakes the result to keys.
const DEGR = Math.PI / 180
const SUBJECT: Vec3 = { x: 0, y: 0, z: 0 }
/** The camera's current position in the subject's local frame (x east, y north, z up, m). */
function here(ctx: PresetContext): Vec3 {
  const { subject, values } = ctx
  return polar(distanceMeters(subject.lon, subject.lat, values.lon, values.lat), bearing(subject.lon, subject.lat, values.lon, values.lat), values.alt - subject.alt)
}
/** Pilot routes start where the camera is now, not at a designed spot (the user asked: no snapping). */
const fromHere = (ctx: PresetContext, route: Vec3[]): Vec3[] => [here(ctx), ...route.slice(1)]
const pilot = (res: ReturnType<typeof flyMove>, extra: Partial<PresetResult> = {}): PresetResult =>
  ({ aimMode: 'free', clearPose: true, tracks: res.tracks, duration: Math.max(2, Math.round(res.duration * 10) / 10), ...extra })

const PILOT_PRESETS: QuickPreset[] = [
  {
    id: 'opOrbit', name: 'Operated Orbit', category: 'Pilot',
    description: 'A real pilot’s POI arc: the drone eases into a 70° orbit and settles out, the operator keeps the subject framed by hand.',
    build: ctx => {
      const { r, a0, h } = orbitCtx(ctx)
      // a far orbit is slow at real speeds: sweep what the drone can fly in the shot
      const arc = Math.max(15, Math.min(70, (12 * ctx.duration * 0.8) / r / DEGR))
      const route = Array.from({ length: 8 }, (_, i) => polar(r, a0 + (i / 7) * arc, h))
      return pilot(flyMove(ctx.subject, { route: fromHere(ctx, route), craft: { ...CRAFT.cineDrone, vmax: 12 }, duration: ctx.duration, aim: () => SUBJECT, seed: 3, minScale: 0.6 }))
    },
  },
  {
    id: 'opReveal', name: 'Reveal Over Obstacle', category: 'Pilot',
    description: 'Low, level approach looking ahead; climbs over the foreground and the operator tilts down late to find the subject.',
    build: ctx => {
      const { r, a0 } = orbitCtx(ctx)
      const lo = 12, hi = Math.max(60, r * 0.35)
      const route = [polar(r * 1.15, a0, lo), polar(r * 0.85, a0, lo + 2), polar(r * 0.6, a0, hi * 0.6), polar(r * 0.4, a0, hi), polar(r * 0.3, a0, hi)]
      const head = a0 + 180
      return pilot(flyMove(ctx.subject, {
        route: fromHere(ctx, route), craft: CRAFT.cineDrone, duration: Math.max(ctx.duration, 10), seed: 5,
        aim: (u, pos) => {
          const toSubj = Math.atan2(-pos.z, Math.hypot(pos.x, pos.y)) / DEGR
          const k = smooth(Math.max(0, Math.min(1, (u - 0.45) / 0.4)))
          return { heading: head, pitch: 1 * (1 - k) + toSubj * k }
        },
      }))
    },
  },
  {
    id: 'opTrack', name: 'Tracking Pass', category: 'Pilot',
    description: 'Fly a straight line past the subject at speed; the operator pans to hold it as you go by — big parallax, real pan lag.',
    build: ctx => {
      const { r, a0, h } = orbitCtx(ctx)
      const off = Math.max(40, r * 0.5)
      const side = polar(off, a0, Math.max(20, h * 0.6))
      const dir = (a0 + 90) * DEGR
      const L = Math.max(120, r * 1.4)
      const route = [-1, -0.5, 0, 0.5, 1].map(f => ({ x: side.x + Math.sin(dir) * L * f, y: side.y + Math.cos(dir) * L * f, z: side.z }))
      return pilot(flyMove(ctx.subject, { route: fromHere(ctx, route), craft: CRAFT.proDrone, duration: ctx.duration, rest: false, aim: () => SUBJECT, seed: 9 }))
    },
  },
  {
    id: 'opHeli', name: 'Heli Banking Pass', category: 'Pilot',
    description: 'Helicopter runs in fast on a long lens, banks around the subject and exits; gyro-stabilised mount with a hint of bank in the horizon.',
    build: ctx => {
      const { r, a0 } = orbitCtx(ctx)
      const R = Math.max(250, r * 1.2), z = Math.max(120, R * 0.35)
      const route = [polar(R * 2.2, a0 - 25, z), polar(R * 1.5, a0 - 15, z), polar(R, a0 + 10, z), polar(R, a0 + 60, z * 0.95), polar(R, a0 + 110, z * 0.9), polar(R * 1.5, a0 + 150, z), polar(R * 2.1, a0 + 165, z * 1.05)]
      return pilot(flyMove(ctx.subject, { route: fromHere(ctx, route), craft: CRAFT.heli, duration: Math.max(ctx.duration, 16), minScale: 0.15, rest: false, aim: () => SUBJECT, seed: 13, rate: 3 }), {
        project: { bodyId: 'heli-s35', lensId: 'heli-zoom', rigId: 'heli-gimbal' }, values: { focal: 120 },
      })
    },
  },
  {
    id: 'opFpvDive', name: 'FPV Building Dive', category: 'Pilot',
    description: 'Freestyle line: climb at the subject, crest it, dive down the far side and pull out low and fast. Camera is hard-mounted — horizon banks with the quad.',
    build: ctx => {
      const { r, a0 } = orbitCtx(ctx)
      const R = Math.max(90, r * 0.7), top = Math.max(60, R * 0.5)
      const route = [polar(R * 1.4, a0, top * 0.35), polar(R * 0.6, a0, top * 0.8), polar(R * 0.1, a0, top * 1.1), polar(R * 0.3, a0 + 180, top * 0.7), polar(R * 0.6, a0 + 190, 10), polar(R * 1.3, a0 + 215, 6), polar(R * 2, a0 + 240, 8)]
      return pilot(flyMove(ctx.subject, {
        route: fromHere(ctx, route), craft: CRAFT.fpv, duration: Math.min(Math.max(ctx.duration, 6), 10), seed: 17, rate: 8,
        aim: (_u, _pos, vel) => ({ heading: Math.atan2(vel.x, vel.y) / DEGR, pitch: Math.atan2(vel.z, Math.hypot(vel.x, vel.y) + 1e-3) / DEGR }),
      }), { project: { bodyId: 'fpv-action', lensId: 'fpv-wide', rigId: 'fpv-freestyle' }, values: { focal: 2.7 } })
    },
  },
  {
    id: 'opPullUp', name: 'Low Run & Pull-Up', category: 'Pilot',
    description: 'Skim in low and fast toward the subject, pull up hard and tilt the gimbal down to hold it as you arrive overhead.',
    build: ctx => {
      const { r, a0 } = orbitCtx(ctx)
      const R = Math.max(150, r)
      const route = [polar(R * 1.3, a0, 6), polar(R * 0.7, a0, 7), polar(R * 0.3, a0, R * 0.18), polar(R * 0.08, a0, R * 0.38)]
      return pilot(flyMove(ctx.subject, { route: fromHere(ctx, route), craft: CRAFT.proDrone, duration: ctx.duration, seed: 21, aim: () => SUBJECT }))
    },
  },
  {
    id: 'opHover', name: 'Hover & Pan', category: 'Pilot',
    description: 'GPS hover with a slow operator pan across the subject: the craft drifts a little, the pan eases in and out.',
    build: ctx => {
      const { r, a0, h } = orbitCtx(ctx)
      const c = polar(r, a0, h)
      const route = [c, { x: c.x + 1.5, y: c.y - 1, z: c.z + 0.6 }, { x: c.x + 0.5, y: c.y + 1.2, z: c.z - 0.3 }]
      const toSubj = Math.atan2(-h, r) / DEGR
      return pilot(flyMove(ctx.subject, {
        route: fromHere(ctx, route), craft: { ...CRAFT.cineDrone, vmax: 0.6, accel: 0.3 }, duration: ctx.duration, seed: 23,
        aim: u => ({ heading: a0 + 180 - 22 + 44 * easeInOut(u), pitch: toSubj }),
      }))
    },
  },
]

export const QUICK_PRESETS: QuickPreset[] = [
  ...PILOT_PRESETS,
  // --- Motion ---------------------------------------------------------------
  {
    id: 'orbit360', name: 'Orbit 360°', category: 'Motion',
    description: 'Full circle around the subject at constant height and distance.',
    build: ctx => {
      const d = Math.max(ctx.duration, 16)
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', duration: d, clearPose: true,
        tracks: { ...sampleTracks(d, 16, u => ({ ...orbitPoint(ctx.subject, r, a0 + u * 360), alt: ctx.subject.alt + h }), 'smooth'), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'orbitSlow', name: 'Slow Arc', category: 'Motion',
    description: 'A gentle 45° parallax arc — the classic establishing move.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: { ...sampleTracks(d, 6, u => ({ ...orbitPoint(ctx.subject, r, a0 + easeInOut(u) * 45), alt: ctx.subject.alt + h })), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'pushIn', name: 'Push-In', category: 'Motion',
    description: 'Fly straight toward the subject, closing 60% of the distance.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: { ...sampleTracks(d, 4, u => ({ ...orbitPoint(ctx.subject, r * (1 - 0.6 * easeInOut(u)), a0), alt: ctx.subject.alt + h * (1 - 0.45 * easeInOut(u)) })), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'truck', name: 'Lateral Track', category: 'Motion',
    description: 'Slide sideways past the subject with locked heading — strong parallax.',
    build: ctx => {
      const d = ctx.duration
      const { values } = ctx
      const h = values.heading
      const len = Math.max(150, orbitCtx(ctx).r * 0.8)
      const right = ((h + 90) * Math.PI) / 180
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 3, u => {
          const off = (easeInOut(u) - 0.5) * len
          return { ...offsetGeo(values.lon, values.lat, Math.sin(right) * off, Math.cos(right) * off), alt: values.alt, heading: h, pitch: values.pitch, roll: 0 }
        }),
      }
    },
  },
  {
    id: 'pedestal', name: 'Pedestal Rise', category: 'Motion',
    description: 'Vertical climb with locked framing: rise over the foreground into the skyline.',
    build: ctx => {
      const d = ctx.duration
      const { values } = ctx
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 3, u => ({ lon: values.lon, lat: values.lat, alt: values.alt + easeInOut(u) * Math.max(80, values.alt * 0.6), heading: values.heading, pitch: values.pitch, roll: 0 })),
      }
    },
  },
  {
    id: 'craneTilt', name: 'Crane Up, Tilt Down', category: 'Motion',
    description: 'Rise while tilting down to keep the subject centred.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: { ...sampleTracks(d, 4, u => ({ ...orbitPoint(ctx.subject, r * (1 - 0.25 * u), a0), alt: ctx.subject.alt + h + easeInOut(u) * Math.max(150, r * 0.8) })), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'dollyZoom', name: 'Dolly Zoom', category: 'Motion',
    description: 'Push in while zooming out so the subject holds size and the world warps.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      const f0 = ctx.values.focal
      return {
        aimMode: 'target', clearPose: true,
        project: { lensId: 'optimo-24-290' },
        tracks: {
          ...sampleTracks(d, 6, u => {
            const rr = r * (1 - 0.7 * easeInOut(u))
            return { ...orbitPoint(ctx.subject, rr, a0), alt: ctx.subject.alt + h * (rr / r), focal: Math.max(24, Math.min(290, Math.max(f0, 80) * (rr / r))) }
          }),
          ...targetTracks(ctx, d),
        },
      }
    },
  },
  // --- Reveal ---------------------------------------------------------------
  {
    id: 'pullBack', name: 'Pull-Back Reveal', category: 'Reveal',
    description: 'Start tight and low on the subject, pull back and up to reveal the landscape.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0 } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: { ...sampleTracks(d, 5, u => ({ ...orbitPoint(ctx.subject, r * (0.25 + 1.4 * easeInOut(u)), a0), alt: ctx.subject.alt + 30 + easeInOut(u) * r * 0.7 })), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'dronie', name: 'Dronie', category: 'Reveal',
    description: 'Fly backwards and up and away while locked on the subject.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: { ...sampleTracks(d, 4, u => ({ ...orbitPoint(ctx.subject, r * (0.3 + 2.2 * smooth(u)), a0), alt: ctx.subject.alt + Math.max(15, h * 0.3) + smooth(u) * r * 1.4 })), ...targetTracks(ctx, d) },
      }
    },
  },
  {
    id: 'tiltUpReveal', name: 'Tilt-Up Reveal', category: 'Reveal',
    description: 'Start looking at the ground, fly forward and tilt up to reveal the horizon.',
    build: ctx => {
      const d = ctx.duration
      const { values } = ctx
      const hd = values.heading * Math.PI / 180
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 4, u => ({ ...offsetGeo(values.lon, values.lat, Math.sin(hd) * u * 250, Math.cos(hd) * u * 250), alt: values.alt, heading: values.heading, pitch: -80 + easeInOut(u) * 75, roll: 0 })),
      }
    },
  },
  {
    id: 'riseOverRidge', name: 'Rise Over Ridge', category: 'Reveal',
    description: 'Low approach that climbs to clear the foreground and reveal what lies beyond.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0 } = orbitCtx(ctx)
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 5, u => {
          const p = orbitPoint(ctx.subject, r * (1.2 - 0.5 * u), a0)
          return { ...p, alt: ctx.subject.alt - 20 + smooth(u) * r * 0.35, heading: a0 + 180, pitch: -2 - smooth(u) * 10, roll: 0 }
        }),
      }
    },
  },
  // --- Aerial classics -----------------------------------------------------
  {
    id: 'topDownRise', name: "God's-Eye Rise", category: 'Aerial Classic',
    description: 'Straight-down shot ascending above the subject with a slow rotation.',
    build: ctx => {
      const d = ctx.duration
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 6, u => ({ lon: ctx.subject.lon, lat: ctx.subject.lat, alt: ctx.subject.alt + 80 + easeInOut(u) * 500, heading: ctx.values.heading + u * 60, pitch: -90, roll: 0 })),
      }
    },
  },
  {
    id: 'topDownTrack', name: 'Top-Down Track', category: 'Aerial Classic',
    description: 'Nadir view gliding across the landscape like a map.',
    build: ctx => {
      const d = ctx.duration
      const h = ctx.values.heading * Math.PI / 180
      const len = 400
      return {
        aimMode: 'free', clearPose: true,
        tracks: sampleTracks(d, 3, u => ({ ...offsetGeo(ctx.subject.lon, ctx.subject.lat, Math.sin(h) * (u - 0.5) * len, Math.cos(h) * (u - 0.5) * len), alt: ctx.subject.alt + 260, heading: ctx.values.heading, pitch: -90, roll: 0 }), 'linear'),
      }
    },
  },
  {
    id: 'flyover', name: 'Flyover', category: 'Aerial Classic',
    description: 'Pass directly over the subject, tilting down to follow it as you go.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0, h } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        tracks: {
          ...sampleTracks(d, 8, u => ({ ...orbitPoint(ctx.subject, r * (1 - 2 * u), a0), alt: ctx.subject.alt + Math.max(120, h) })),
          ...targetTracks(ctx, d),
          tLon: [k(0, ctx.subject.lon), k(d, orbitPoint(ctx.subject, r * 0.6, a0 + 180).lon)],
          tLat: [k(0, ctx.subject.lat), k(d, orbitPoint(ctx.subject, r * 0.6, a0 + 180).lat)],
        },
      }
    },
  },
  {
    id: 'heliApproach', name: 'Helicopter Approach', category: 'Aerial Classic',
    description: 'Long-lens approach from far out with a stabilised heli gimbal.',
    build: ctx => {
      const d = Math.max(ctx.duration, 12)
      const { r, a0 } = orbitCtx(ctx)
      return {
        aimMode: 'target', duration: d, clearPose: true,
        project: { bodyId: 'heli-s35', lensId: 'heli-zoom', rigId: 'heli-gimbal' },
        tracks: {
          ...sampleTracks(d, 4, u => ({ ...orbitPoint(ctx.subject, r * (5 - 2.5 * u), a0 + u * 10), alt: ctx.subject.alt + r * 0.6, focal: 180 - u * 60 }), 'linear'),
          ...targetTracks(ctx, d),
        },
      }
    },
  },
  {
    id: 'fpvDive', name: 'FPV Dive', category: 'Aerial Classic',
    description: 'Freestyle FPV plunge: steep dive, bank and pull-out at the base.',
    build: ctx => {
      const d = Math.min(ctx.duration, 8)
      const { r, a0 } = orbitCtx(ctx)
      const top = ctx.subject.alt + Math.max(150, r * 0.7)
      return {
        aimMode: 'free', duration: d, clearPose: true,
        project: { bodyId: 'fpv-action', lensId: 'fpv-wide', rigId: 'fpv-freestyle' },
        tracks: sampleTracks(d, 8, u => {
          const p = orbitPoint(ctx.subject, r * (0.6 - 0.45 * u), a0 + u * 40)
          const dive = Math.sin(Math.min(1, u * 1.2) * Math.PI / 2)
          return { ...p, alt: top - (top - ctx.subject.alt - 25) * dive, heading: a0 + 180 + u * 40, pitch: -70 * Math.sin(Math.PI * Math.min(1, u * 1.3)) - 5, roll: Math.sin(u * Math.PI * 2) * 25 }
        }),
      }
    },
  },
  {
    id: 'vertigoTele', name: 'Telephoto Parallax', category: 'Aerial Classic',
    description: 'Long lens from far away, small arc: compressed, monumental parallax.',
    build: ctx => {
      const d = ctx.duration
      const { r, a0 } = orbitCtx(ctx)
      return {
        aimMode: 'target', clearPose: true,
        project: { lensId: 'heli-zoom', bodyId: 'heli-s35', rigId: 'heli-gimbal' },
        tracks: {
          ...sampleTracks(d, 4, u => ({ ...orbitPoint(ctx.subject, r * 4, a0 + easeInOut(u) * 12), alt: ctx.subject.alt + r * 0.5, focal: 260 })),
          ...targetTracks(ctx, d),
        },
      }
    },
  },
  // --- Time & weather ------------------------------------------------------
  { id: 'goldenHour', name: 'Golden Hour', category: 'Time & Weather', description: 'Low warm sun about an hour before sunset.', build: () => ({ values: { timeOfDay: 18.6, coverage: 0.25, haze: 0.25, fog: 0, rain: 0, snow: 0 } }) },
  { id: 'blueHour', name: 'Blue Hour', category: 'Time & Weather', description: 'Just after sunset: deep blue ambient light.', build: () => ({ values: { timeOfDay: 20.4, coverage: 0.15, haze: 0.2, rain: 0, snow: 0 } }) },
  { id: 'harshNoon', name: 'Midday Sun', category: 'Time & Weather', description: 'High contrast overhead sun with fair-weather cumulus.', build: () => ({ values: { timeOfDay: 12.8, coverage: 0.3, haze: 0.1, fog: 0, rain: 0, snow: 0 } }) },
  {
    id: 'sunsetLapse', name: 'Sunset Timelapse', category: 'Time & Weather',
    description: 'Sun sets over the shot duration — pair with any motion for a hyperlapse.',
    build: ctx => ({ tracks: { timeOfDay: [k(0, 18.2, 'linear'), k(ctx.duration, 20.6, 'linear')] }, values: { coverage: 0.3 } }),
  },
  {
    id: 'sunriseLapse', name: 'Sunrise Timelapse', category: 'Time & Weather',
    description: 'From pre-dawn blue to morning light with fog burning off.',
    build: ctx => ({ tracks: { timeOfDay: [k(0, 4.9, 'linear'), k(ctx.duration, 7.4, 'linear')], fog: [k(0, 0.7, 'ease'), k(ctx.duration, 0.05, 'ease')] } }),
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
  { id: 'morningFog', name: 'Morning Fog', category: 'Time & Weather', description: 'Low sun and ground fog hugging the terrain.', build: () => ({ values: { timeOfDay: 7.2, fog: 0.75, haze: 0.5, coverage: 0.15, rain: 0 } }) },
  { id: 'snowfall', name: 'Snowfall', category: 'Time & Weather', description: 'Grey sky with steady falling snow.', build: () => ({ project: { cloudType: 'stratus' }, values: { coverage: 0.9, snow: 0.7, rain: 0, haze: 0.45, kelvin: 6200 } }) },
  { id: 'rainy', name: 'Rain', category: 'Time & Weather', description: 'Overcast with steady rain streaks and wet haze.', build: () => ({ project: { cloudType: 'stratus' }, values: { coverage: 0.95, rain: 0.6, snow: 0, haze: 0.5, wind: 0.5 } }) },
  { id: 'cirrus', name: 'High Cirrus', category: 'Time & Weather', description: 'Clear lower sky with wispy high-altitude cloud.', build: () => ({ project: { cloudType: 'cirrus' }, values: { coverage: 0.5, haze: 0.1 } }) },
  // --- Looks ----------------------------------------------------------------
  { id: 'lookFilmNews', name: '1960s B&W News Helicopter', category: 'Look', description: '16 mm monochrome film, an open-door mount, and a 4:3 frame.', build: () => ({ project: { bodyId: 'film-16-bw', lensId: 'vintage-16-zoom', rigId: 'heli-door', fps: 24, resolutionId: 'sd43', displayTransform: 'filmic-soft', grain: 1.4, bloom: 0.35 }, values: { focal: 25, iso: 160, shake: 1, tstop: 5.6 } }) },
  { id: 'lookTape', name: '1980s Composite Tape Camcorder', category: 'Look', description: 'Soft luma, delayed color, tape noise, and a 4:3 frame.', build: () => ({ project: { bodyId: 'tape-composite', lensId: 'camcorder-zoom', rigId: 'heli-door', fps: 29.97, resolutionId: 'sd43', displayTransform: 'filmic-soft', grain: 0.25, bloom: 0.25 }, values: { focal: 6, iso: 100, shake: 0.85 } }) },
  { id: 'lookEng', name: '2009 HD News Helicopter', category: 'Look', description: '1080i broadcast video from a 2/3" 3-CCD news camera on a stabilized helicopter mount: crisp, edge-enhanced, combing on motion, CCD smear from the sun.', build: () => ({ project: { bodyId: 'eng-interlaced', lensId: 'eng-servo-zoom', rigId: 'heli-gimbal', fps: 29.97, resolutionId: 'hd', displayTransform: 'filmic-soft', grain: 0.3, bloom: 0.25 }, values: { focal: 30, iso: 320, shake: 0.75 } }) },
  { id: 'lookSdHeli', name: '2000s SD Broadcast Helicopter', category: 'Look', description: 'Gyro-stabilized ball on a news helicopter: long 2/3" servo zoom, interlaced SD, warm broadcast color.', build: () => ({ project: { bodyId: 'eng-interlaced', lensId: 'eng-servo-zoom', rigId: 'heli-gimbal', fps: 29.97, resolutionId: 'sd43', displayTransform: 'aces', grain: 0.2, bloom: 0.3 }, values: { focal: 90, iso: 320, shake: 0.5, kelvin: 5200 } }) },
  { id: 'lookBlockbuster', name: 'Blockbuster Anamorphic', category: 'Look', description: '2x anamorphic, blue streak flares, 2.39 scope, cine drone.', build: () => ({ project: { bodyId: 'cinema-s35-43', lensId: 'ana-c40', resolutionId: 'scope4k', rigId: 'cine-octo', grain: 0.4, bloom: 0.6 }, values: { focal: 40 } }) },
  { id: 'lookDoc', name: 'Documentary Drone', category: 'Look', description: 'Pro drone 4/3, clean and natural, UHD.', build: () => ({ project: { bodyId: 'pro-drone', lensId: 'drone-43-24', resolutionId: 'uhd', rigId: 'gimbal-pro', displayTransform: 'agx', grain: 0.3, bloom: 0.4 }, values: { focal: 12.3 } }) },
  { id: 'lookVintage', name: '70s Vintage', category: 'Look', description: 'Low-contrast glass, warm flares, heavy grain, heli door shake.', build: () => ({ project: { bodyId: 'heli-s35', lensId: 'super-speed-25', rigId: 'heli-door', displayTransform: 'filmic-soft', grain: 1.2, bloom: 0.9 }, values: { focal: 25, kelvin: 4800 } }) },
  { id: 'lookNatGeo', name: 'Wildlife Heli Tele', category: 'Look', description: 'Long zoom on a stabilised heli gimbal, compressed and calm.', build: () => ({ project: { bodyId: 'heli-ff', lensId: 'optimo-24-290', rigId: 'heli-gimbal', grain: 0.3 }, values: { focal: 200 } }) },
  { id: 'lookFPV', name: 'Raw FPV', category: 'Look', description: 'Action-cam fisheye, unstabilised freestyle shake, punchy.', build: () => ({ project: { bodyId: 'fpv-action', lensId: 'fpv-wide', rigId: 'fpv-freestyle', displayTransform: 'aces', grain: 0.6 }, values: { focal: 2.7 } }) },
  { id: 'lookToy', name: 'Toy Drone', category: 'Look', description: '100 g toy quad: tiny sensor, fixed-focus plastic lens, starved H.264, wobbly unstabilised camera.', build: () => ({ project: { bodyId: 'toy-drone', lensId: 'toy-fixed', rigId: 'toy-quad', resolutionId: 'hd', exposureMode: 'auto', wbAuto: true, displayTransform: 'aces', grain: 1, sharpen: 0.2 }, values: { focal: 2.1, shake: 1 } }) },
  { id: 'lookBudget', name: 'Budget Consumer Drone', category: 'Look', description: 'Entry-level GPS drone: 2-axis gimbal, small sensor, punchy auto colour, 25 Mbps compression.', build: () => ({ project: { bodyId: 'budget-drone', lensId: 'budget-wide', rigId: 'budget-quad', resolutionId: 'hd', exposureMode: 'auto', wbAuto: true, displayTransform: 'aces', grain: 0.8 }, values: { focal: 3.4, shake: 1 } }) },
  { id: 'lookAmber', name: 'Amber Anamorphic', category: 'Look', description: '1.8x anamorphic with amber streaks and golden halation.', build: () => ({ project: { bodyId: 'cine-drone', lensId: 'ana-orion-1-8', resolutionId: 'scope4k', rigId: 'cine-octo' }, values: { focal: 32 } }) },
]

export const PRESET_CATEGORIES: PresetCategory[] = ['Pilot', 'Motion', 'Reveal', 'Aerial Classic', 'Time & Weather', 'Look']
