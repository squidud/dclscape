// Live flight model for piloting a rig from the first-person view.
//
// Each rig kind flies the way the real thing does:
//  - multirotor (GPS/"normal" mode): sticks command velocity in the body
//    frame; the aircraft accelerates up to its limit and brakes by itself.
//  - fpv: there is no strafing — the right stick banks, the quad turns by
//    banking (coordinated), it pitches forward to fly fast and the hard
//    mounted, up-tilted camera shows all of it.
//  - heli: very heavy, slow to accelerate; above ~10 m/s lateral input
//    turns into a banked, coordinated turn.
//  - virtual: weightless smooth free-flight.
//
// Inputs: keyboard (W/S/A/D, E/Q, arrows), mouse with pointer lock (look),
// and the Gamepad API (Mode 2: left stick throttle/yaw, right stick
// pitch/roll — works with most USB RC transmitters in joystick mode).

import type { RigSpec } from './rigs'
import type { PathKinematics } from './disturbance'

const DEG = Math.PI / 180
const R_EARTH = 6378137

export interface FlightInput {
  forward: number // -1..1
  right: number // -1..1
  up: number // -1..1
  yaw: number // -1..1 rate stick
  tilt: number // -1..1 gimbal rate
  lookYaw: number // degrees (mouse delta this frame)
  lookTilt: number // degrees
  speedMode: 0 | 1 | 2 // cine / normal / sport
  /** navigation multiplier on speed, climb/descent and acceleration */
  speedMul?: number
  keyboardStrafe?: number
  navigationBoost?: boolean
}

export interface FlightPose { lon: number; lat: number; alt: number; heading: number; pitch: number }

export class FlightSim {
  lon = 0
  lat = 0
  alt = 0
  heading = 0
  camPitch = 0
  // ENU velocity
  ve = 0
  vn = 0
  vu = 0
  yawRate = 0 // deg/s
  // airframe attitude (for the shake coupling)
  airPitch = 0 // rad, + nose down
  airBank = 0 // rad, + right wing down
  kin: PathKinematics = { speed: 0, aForward: 0, aLateral: 0, aUp: 0, tiltRate: 0, bankRate: 0 }
  active = false

  reset(p: FlightPose): void {
    this.lon = p.lon; this.lat = p.lat; this.alt = p.alt
    this.heading = p.heading; this.camPitch = p.pitch
    this.ve = this.vn = this.vu = 0
    this.yawRate = 0
    this.airPitch = this.airBank = 0
  }

  /** Advance the aircraft. groundClear = metres above ground (Infinity if unknown). */
  step(dt: number, inp: FlightInput, rig: RigSpec, groundClear: number): void {
    if (dt <= 0) return
    let mul = Math.max(0.05, inp.speedMul ?? 1)
    let speed = rig.speeds[inp.speedMode] * mul
    // Shift: getting somewhere, not flying a shot. At least 15x the fast speed
    // and 100 m/s, and twice the height above ground per second, so crossing a
    // city from 1 km up takes seconds (the fly-speed slider no longer holds it back)
    if (inp.navigationBoost === true) {
      const agl = Number.isFinite(groundClear) ? Math.max(0, groundClear) : Math.max(0, this.alt)
      const boosted = Math.min(5000, Math.max(rig.speeds[2] * mul * 15, 100, agl * 2))
      mul *= boosted / speed
      speed = boosted
    }
    // Mouse look turns the craft, and its motion turns with it. Rotating the
    // view while the old velocity kept pointing the old way made the camera
    // slide sideways like it was on ice.
    if (inp.lookYaw !== 0) {
      const a = inp.lookYaw * DEG, c = Math.cos(a), sn = Math.sin(a)
      // heading is clockwise from north, so rotate (E, N) clockwise by the same angle
      const e = this.ve * c + this.vn * sn
      this.vn = -this.ve * sn + this.vn * c
      this.ve = e
    }
    const h = this.heading * DEG
    const fwdE = Math.sin(h), fwdN = Math.cos(h)
    const rightE = Math.cos(h), rightN = -Math.sin(h)
    // current velocity in the heading frame
    let vf = this.ve * fwdE + this.vn * fwdN
    let vr = this.ve * rightE + this.vn * rightN

    // Mouse turns the view while keyboard A/D always translate laterally.
    let yawCmd = inp.yaw * rig.yawRate * (inp.speedMode === 0 ? 0.5 : 1)
    let tgtF = inp.forward * speed
    let tgtR = inp.right * speed
    if (rig.kind === 'fpv') {
      // bank-to-turn: lateral stick rolls the quad; it turns at the rate the
      // bank angle supports at this speed (coordinated): r = g·tan(φ)/V
      const bank = inp.right * rig.maxTilt * DEG * 0.8
      const v = Math.max(Math.abs(vf), 3)
      yawCmd += (9.81 * Math.tan(bank) / v) / DEG
      tgtR = 0
    } else if (rig.kind === 'heli' || rig.kind === 'handheld') {
      const v = Math.abs(vf)
      if (v > 10) {
        const bank = inp.right * 25 * DEG
        yawCmd += (9.81 * Math.tan(bank) / v) / DEG
        tgtR = 0
      } else tgtR *= 0.3
    }
    tgtR += (inp.keyboardStrafe ?? 0) * speed
    const targetSpeed = Math.hypot(tgtF, tgtR)
    if (targetSpeed > speed) { tgtF *= speed / targetSpeed; tgtR *= speed / targetSpeed }
    // yaw rate responds with the rig's inertia (smoothing kills mouse jitter)
    const yk = 1 - Math.exp(-dt / Math.max(0.08, rig.response * 0.35))
    this.yawRate += (yawCmd - this.yawRate) * yk
    this.heading = (((this.heading + this.yawRate * dt + inp.lookYaw) % 360) + 360) % 360

    // --- gimbal / camera tilt ----------------------------------------------------
    const tiltMin = rig.kind === 'fpv' ? -60 : -90
    const tiltMax = rig.kind === 'fpv' ? 45 : 25
    this.camPitch = Math.max(tiltMin, Math.min(tiltMax, this.camPitch + inp.tilt * 40 * dt + inp.lookTilt))

    // --- translation: first-order velocity response with acceleration limit -------
    // above ×1 the multiplier is a positioning aid: also snappier response
    // Navigation, not a physics sandbox: the craft reaches the commanded speed
    // and stops within about a third of a second, at any speed or boost.
    // The rig's character still shows in the airframe tilt and the shake.
    const tau = Math.min(0.12, rig.response * 0.3)
    const k = 1 - Math.exp(-dt / tau)
    const amax = Math.max(rig.accel * Math.max(1, mul), Math.max(speed, Math.hypot(vf, vr)) / 0.12)
    let dF = (tgtF - vf) * k, dR = (tgtR - vr) * k
    const dmag = Math.hypot(dF, dR) / dt
    if (dmag > amax) { dF *= amax / dmag; dR *= amax / dmag }
    vf += dF; vr += dR
    let tgtU = inp.navigationBoost === true ? inp.up * speed * 0.5 : (inp.up > 0 ? inp.up * rig.climb : inp.up * rig.descent) * mul
    // soft ground cushion: descent slows as the ground gets close
    if (tgtU < 0 && Number.isFinite(groundClear)) tgtU = Math.max(tgtU, -Math.max(0, groundClear - 2) * 1.2)
    const prevVu = this.vu
    this.vu += (tgtU - this.vu) * k
    const aU = (this.vu - prevVu) / dt

    // back to ENU
    const ve = vf * fwdE + vr * rightE
    const vn = vf * fwdN + vr * rightN
    const aF = dF / dt
    // lateral acceleration includes the centripetal term of the turn
    const aR = dR / dt + vf * this.yawRate * DEG
    this.ve = ve; this.vn = vn

    this.lat += ((vn * dt) / R_EARTH) / DEG
    this.lon += ((ve * dt) / (R_EARTH * Math.cos(this.lat * DEG))) / DEG
    this.alt += this.vu * dt
    if (groundClear < 0.5) this.alt += 0.5 - groundClear

    // --- airframe attitude ---------------------------------------------------------
    const v = Math.hypot(vf, vr)
    const drag = (0.5 * 1.225 * rig.dragArea * v * v) / Math.max(rig.mass, 0.05)
    const pitchT = Math.min(rig.maxTilt * DEG, Math.atan((aF + Math.sign(vf) * drag) / 9.81))
    const bankT = Math.max(-rig.maxTilt * DEG, Math.min(rig.maxTilt * DEG, Math.atan(aR / 9.81)))
    const prevP = this.airPitch, prevB = this.airBank
    const ak = 1 - Math.exp(-dt * 12)
    this.airPitch += (pitchT - this.airPitch) * ak
    this.airBank += (bankT - this.airBank) * ak
    this.kin = {
      speed: v, aForward: aF, aLateral: aR, aUp: aU,
      tiltRate: (this.airPitch - prevP) / dt, bankRate: (this.airBank - prevB) / dt,
    }
  }

  pose(): FlightPose {
    return { lon: this.lon, lat: this.lat, alt: this.alt, heading: this.heading, pitch: this.camPitch }
  }
}

// --- input -----------------------------------------------------------------------

export const keys = new Set<string>()
let mouseDX = 0
let mouseDY = 0
let speedMode: 0 | 1 | 2 = 1

export function addMouse(dx: number, dy: number): void { mouseDX += dx; mouseDY += dy }
export function setSpeedMode(m: 0 | 1 | 2): void { speedMode = m }
export function getSpeedMode(): 0 | 1 | 2 { return speedMode }

const dz = (v: number, d = 0.06): number => (Math.abs(v) < d ? 0 : (v - Math.sign(v) * d) / (1 - d))
/** gentle expo like RC radios: fine control near centre */
const expo = (v: number, e = 0.35): number => v * (1 - e) + v * v * v * e

/** Read keyboard + mouse + gamepad into one input frame. sensitivity in deg per px. */
export function readInput(sensitivity = 0.08): FlightInput {
  const k = keys
  const inp: FlightInput = {
    forward: (k.has('w') ? 1 : 0) - (k.has('s') ? 1 : 0),
    right: 0,
    keyboardStrafe: (k.has('d') ? 1 : 0) - (k.has('a') ? 1 : 0),
    up: (k.has('e') ? 1 : 0) - (k.has('q') ? 1 : 0),
    yaw: (k.has('arrowright') ? 1 : 0) - (k.has('arrowleft') ? 1 : 0),
    tilt: (k.has('arrowup') ? 1 : 0) - (k.has('arrowdown') ? 1 : 0),
    lookYaw: mouseDX * sensitivity,
    lookTilt: -mouseDY * sensitivity,
    speedMode: k.has('shift') ? 2 : speedMode,
    navigationBoost: k.has('shift'),
  }
  mouseDX = 0
  mouseDY = 0
  // gamepad (first connected)
  const pads = typeof navigator !== 'undefined' && navigator.getGamepads != null ? navigator.getGamepads() : []
  for (const p of pads) {
    if (p == null || p.axes.length < 4) continue
    const [lx, ly, rx, ry] = p.axes
    inp.yaw += expo(dz(lx))
    inp.up += -expo(dz(ly))
    inp.right += expo(dz(rx))
    inp.forward += -expo(dz(ry))
    // shoulder buttons tilt the gimbal (like a camera drone's wheel)
    if (p.buttons[4]?.pressed === true) inp.tilt -= 1
    if (p.buttons[5]?.pressed === true) inp.tilt += 1
    break
  }
  inp.forward = Math.max(-1, Math.min(1, inp.forward))
  inp.right = Math.max(-1, Math.min(1, inp.right))
  inp.up = Math.max(-1, Math.min(1, inp.up))
  inp.yaw = Math.max(-1, Math.min(1, inp.yaw))
  return inp
}

export function hasInput(i: FlightInput): boolean {
  return i.forward !== 0 || i.right !== 0 || (i.keyboardStrafe ?? 0) !== 0 || i.up !== 0 || i.yaw !== 0 || i.tilt !== 0 || i.lookYaw !== 0 || i.lookTilt !== 0
}

// --- recording -----------------------------------------------------------------------

export interface FlightSample { t: number; lon: number; lat: number; alt: number; heading: number; pitch: number }

/** Ramer–Douglas–Peucker on one channel (tolerance in that channel's units). */
export function simplify(ts: number[], vs: number[], tol: number): number[] {
  const keep = new Array<boolean>(ts.length).fill(false)
  keep[0] = keep[ts.length - 1] = true
  const stack: [number, number][] = [[0, ts.length - 1]]
  while (stack.length > 0) {
    const [a, b] = stack.pop()!
    let worst = -1, wi = -1
    for (let i = a + 1; i < b; i++) {
      const u = (ts[i] - ts[a]) / Math.max(ts[b] - ts[a], 1e-9)
      const d = Math.abs(vs[i] - (vs[a] + (vs[b] - vs[a]) * u))
      if (d > worst) { worst = d; wi = i }
    }
    if (worst > tol && wi > 0) { keep[wi] = true; stack.push([a, wi], [wi, b]) }
  }
  return keep.map((k, i) => (k ? i : -1)).filter(i => i >= 0)
}

/** The one aircraft the user flies. */
export const flight = new FlightSim()
