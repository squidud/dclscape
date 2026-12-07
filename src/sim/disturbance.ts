// Camera shake: classic layered-noise shake with a hand-tuned pattern per rig.
//
// Each rig has three layers, each a smooth fractal noise per axis:
//   drift    – slow float: GPS/position-hold wander, wind sway, breathing
//   wobble   – mid-frequency: gimbal/stabiliser corrections, prop wash, hands
//   buzz     – vibration: broadband prop buzz, or tonal rotor vibration
// Amplitudes are RMS degrees (rotation) and metres (position), tuned against
// real footage of each platform. Everything is a pure function of time, so
// scrubbing, motion-blur sub-frames and exports are identical. Shake is never
// coupled to the keyframed path.

import type { RigSpec } from './rigs'

export interface ShakeMix { drift: number; sway: number; buzz: number }

/** Kept for the flight model's chase-view attitude (not used by the shake). */
export interface PathKinematics {
  speed: number
  aForward: number
  aLateral: number
  aUp: number
  tiltRate: number
  bankRate: number
}
export const STILL: PathKinematics = { speed: 0, aForward: 0, aLateral: 0, aUp: 0, tiltRate: 0, bankRate: 0 }

export interface MotionSample {
  yaw: number; pitch: number; roll: number // degrees
  x: number; y: number; z: number // metres, camera-local (right, up, back)
}
const ZERO: MotionSample = { yaw: 0, pitch: 0, roll: 0, x: 0, y: 0, z: 0 }

/** rot: [yaw, pitch, roll] RMS degrees; pos: [x, y, z] RMS metres; hz: centre frequency */
interface Layer { hz: number; rot: [number, number, number]; pos?: [number, number, number]; tonal?: boolean }
interface ShakeProfile { drift: Layer; wobble: Layer; buzz: Layer; windGain: number }

const P = (drift: Layer, wobble: Layer, buzz: Layer, windGain = 1): ShakeProfile => ({ drift, wobble, buzz, windGain })

export const SHAKE_PROFILES: Record<string, ShakeProfile> = {
  // fixed camera on a 100 g quad: everything shows, horizon rolls
  'toy-quad': P(
    { hz: 0.18, rot: [0.7, 0.9, 1.3], pos: [0.5, 0.35, 0.5] },
    { hz: 1.6, rot: [0.25, 0.45, 0.6] },
    { hz: 24, rot: [0.03, 0.12, 0.08] }, 1.6),
  // 2-axis gimbal + electronic yaw: pitch/roll held, yaw twitches
  'budget-quad': P(
    { hz: 0.14, rot: [0.3, 0.08, 0.12], pos: [0.35, 0.2, 0.3] },
    { hz: 2.2, rot: [0.12, 0.03, 0.05] },
    { hz: 32, rot: [0.02, 0.015, 0.01] }, 1.3),
  'mini-quad': P(
    { hz: 0.1, rot: [0.08, 0.05, 0.03], pos: [0.3, 0.18, 0.25] },
    { hz: 2.8, rot: [0.03, 0.025, 0.015] },
    { hz: 40, rot: [0.006, 0.006, 0.004] }, 1.2),
  'gimbal-pro': P(
    { hz: 0.08, rot: [0.045, 0.03, 0.015], pos: [0.18, 0.1, 0.15] },
    { hz: 2.4, rot: [0.012, 0.012, 0.006] },
    { hz: 45, rot: [0.003, 0.003, 0.002] }),
  'cine-octo': P(
    { hz: 0.06, rot: [0.03, 0.02, 0.01], pos: [0.12, 0.07, 0.1] },
    { hz: 1.5, rot: [0.008, 0.008, 0.004] },
    { hz: 30, rot: [0.002, 0.002, 0.0015] }, 0.7),
  // hard-mounted, in-camera stabilised: floaty prop-wash wobble
  'fpv-cinewhoop': P(
    { hz: 0.3, rot: [0.45, 0.55, 0.8], pos: [0.12, 0.1, 0.1] },
    { hz: 2.2, rot: [0.3, 0.4, 0.5] },
    { hz: 60, rot: [0.05, 0.08, 0.06] }, 1.1),
  // raw 5": twitchy stick corrections, prop wash, high-frequency buzz
  'fpv-freestyle': P(
    { hz: 0.4, rot: [0.9, 1.3, 1.9], pos: [0.15, 0.12, 0.12] },
    { hz: 3.2, rot: [0.6, 0.8, 1.0] },
    { hz: 85, rot: [0.15, 0.22, 0.15] }, 1.1),
  // gyro-stabilised nose mount: big slow float, faint 2-per-rev
  'heli-gimbal': P(
    { hz: 0.05, rot: [0.035, 0.03, 0.02], pos: [0.9, 0.6, 0.8] },
    { hz: 0.9, rot: [0.01, 0.01, 0.006] },
    { hz: 11.5, rot: [0.004, 0.007, 0.004], tonal: true }, 0.8),
  // handheld in the door: breathing, reframing, hands, rotor shudder
  'heli-door': P(
    { hz: 0.13, rot: [0.5, 0.42, 0.6], pos: [0.6, 0.45, 0.5] },
    { hz: 1.1, rot: [0.22, 0.24, 0.3] },
    { hz: 11.5, rot: [0.04, 0.07, 0.05], tonal: true }, 0.6),
}

function profileFor(rig: RigSpec): ShakeProfile | null {
  if (rig.kind === 'virtual') return null
  return SHAKE_PROFILES[rig.id] ?? (rig.kind === 'fpv' ? SHAKE_PROFILES['fpv-cinewhoop'] : rig.kind === 'heli' ? SHAKE_PROFILES['heli-gimbal'] : rig.kind === 'handheld' ? SHAKE_PROFILES['heli-door'] : SHAKE_PROFILES['gimbal-pro'])
}

// --- smooth deterministic noise --------------------------------------------------
function hash(i: number, s: number): number {
  let h = Math.imul(i | 0, 374761393) ^ Math.imul(s | 0, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  h ^= h >>> 16
  return ((h >>> 0) / 4294967296) * 2 - 1
}
/** value noise with quintic fade (C2 smooth) */
function vnoise(x: number, s: number): number {
  const i = Math.floor(x), f = x - i
  const u = f * f * f * (f * (f * 6 - 15) + 10)
  return hash(i, s) * (1 - u) + hash(i + 1, s) * u
}
/** fractal noise around frequency hz, normalised to ~unit RMS */
function fbm(t: number, hz: number, s: number): number {
  const x = t * hz
  return (vnoise(x, s) + 0.5 * vnoise(x * 2.03 + 17.1, s + 101) + 0.25 * vnoise(x * 4.11 + 41.7, s + 202)) * 1.45
}
/** narrow-band tonal vibration (rotor): a sine whose phase and amplitude wander slowly */
function tonal(t: number, hz: number, s: number): number {
  const ph = vnoise(t * 0.4, s + 303) * 1.5
  const am = 1 + 0.35 * vnoise(t * 0.7, s + 404)
  // 2-per-rev with a little 1-per-rev
  return (Math.sin(2 * Math.PI * hz * t + ph + s) + 0.35 * Math.sin(Math.PI * hz * t + ph * 0.5 + s * 1.3)) * am * 1.3
}

function layer(L: Layer, t: number, seed: number, gain: number, out: MotionSample): void {
  if (gain <= 0) return
  const f = L.tonal === true ? tonal : fbm
  out.yaw += f(t, L.hz, seed + 1) * L.rot[0] * gain
  out.pitch += f(t, L.hz * 1.07, seed + 2) * L.rot[1] * gain
  out.roll += f(t, L.hz * 0.93, seed + 3) * L.rot[2] * gain
  if (L.pos != null) {
    out.x += fbm(t, L.hz * 0.8, seed + 4) * L.pos[0] * gain
    out.y += fbm(t, L.hz * 0.7, seed + 5) * L.pos[1] * gain
    out.z += fbm(t, L.hz * 0.75, seed + 6) * L.pos[2] * gain
  }
}

/**
 * Camera shake of a rig at time t. `strength` is the master amount (the
 * keyframeable Shake param), `wind` 0..1 scales the drift/wobble layers,
 * `mix` scales each layer. The path argument is ignored (kept for callers).
 */
export function sampleRigMotion(
  rig: RigSpec, t: number, strength: number, wind: number, mix: ShakeMix, seed: number, _path: PathKinematics = STILL,
): MotionSample {
  const pr = profileFor(rig)
  if (pr == null || strength <= 0) return ZERO
  const out: MotionSample = { yaw: 0, pitch: 0, roll: 0, x: 0, y: 0, z: 0 }
  const w = 0.55 + wind * 0.9 * pr.windGain
  const sd = Math.floor(seed * 9973) % 100000
  layer(pr.drift, t, sd, mix.drift * w, out)
  layer(pr.wobble, t, sd + 50, mix.sway * (0.7 + 0.3 * w), out)
  layer(pr.buzz, t, sd + 100, mix.buzz, out)
  out.yaw *= strength; out.pitch *= strength; out.roll *= strength
  out.x *= strength; out.y *= strength; out.z *= strength
  return out
}
