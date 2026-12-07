// The virtual camera operator.
//
// A "rig" camera holds the intended pose. It is driven by one of:
//   - the keyframed timeline (playback, scrubbing, export),
//   - the set-up Orbit view (globe controls: orbit/pan/zoom),
//   - the flight model, flown from the first-person or chase view.
// Every frame the render camera copies the rig and adds the physically
// simulated disturbance of the selected platform (sim/disturbance.ts), so
// shake never accumulates into the rig or into recorded keyframes. In the
// chase view the render camera instead follows the aircraft from behind.

import { useFrame, useThree } from '@react-three/fiber'
import { GlobeControls } from '3d-tiles-renderer/three'
import { useEffect, useMemo, useRef, type FC } from 'react'
import { PerspectiveCamera, Quaternion, Raycaster, Vector2, Vector3 } from 'three'

import { getState, useStore, type Project } from '../state/store'
import { notifyRuntime, runtime } from '../state/runtime'
import { applyLookAt, applyPose, ecefToGeo, geoToECEF, readPose, enu } from '../lib/geo'
import { evaluateAll, evaluateTrack, newKeyId, sortKeys, type Keyframe, type Tracks } from '../lib/timeline'
import { getBody } from '../lib/bodies'
import { getLens, lensCoverage } from '../lib/lenses'
import { computeExposure, fieldOfView } from '../lib/exposure'
import { RESOLUTIONS } from '../lib/bodies'
import { getRig } from '../sim/rigs'
import { sampleRigMotion, STILL, type PathKinematics } from '../sim/disturbance'
import { addMouse, flight, hasInput, keys, readInput, setSpeedMode, simplify, type FlightSample } from '../sim/flight'
import { chaseInfo } from './RigModel'
import { groundAlt, PRESET_CLEARANCE } from './terrain'

const POSE_PARAMS = ['lon', 'lat', 'alt', 'heading', 'pitch', 'roll', 'tLon', 'tLat', 'tAlt']
const DEG = Math.PI / 180
const G = 9.81

const _q = new Quaternion()
const _v = new Vector3()
const _v2 = new Vector3()
const _target = new Vector3()
const _chasePos = new Vector3()
const _fwdH = new Vector3()
const _offV = new Vector3()
const _prevQ = new Quaternion()
const _dq = new Quaternion()
const _axisX = new Vector3(1, 0, 0)
const _axisZ = new Vector3(0, 0, 1)
const raycaster = new Raycaster()
raycaster.firstHitOnly = true

// --- path kinematics of the keyframed move (for manoeuvre-coupled shake) -------
// A keyframed spline is only C1: its acceleration steps at every key. A real
// aircraft cannot change attitude instantly - it tilts toward the commanded
// acceleration with its response time. We model that as two cascaded
// first-order lags (time constant = rig.response), evaluated as a causal
// convolution over the path, so tilt AND tilt-rate stay continuous through
// keys (no "bump" at each keyframe) and everything remains seekable.
const _kp: Vector3[] = []
const _ka = new Vector3(), _a1 = new Vector3(), _a2 = new Vector3(), _vel = new Vector3()
function pathKinematics(project: Project, t: number, fwd: Vector3, right: Vector3, up: Vector3, tau: number): PathKinematics {
  const tr = project.tracks
  if (!['lon', 'lat', 'alt'].some(k => (tr[k]?.length ?? 0) > 1)) return STILL
  const vals = project.values
  const h = 0.08
  tau = Math.max(0.15, tau)
  const N = Math.min(90, Math.ceil((4 * tau) / h))
  const pos = (j: number): Vector3 => {
    const idx = j + 1
    if (_kp[idx] == null) _kp[idx] = new Vector3()
    const tt = t - j * h
    return geoToECEF(evaluateTrack(tr.lon, tt) ?? vals.lon, evaluateTrack(tr.lat, tt) ?? vals.lat, evaluateTrack(tr.alt, tt) ?? vals.alt, _kp[idx])
  }
  for (let j = -1; j <= N; j++) pos(j)
  _vel.copy(_kp[0]).sub(_kp[2]).divideScalar(2 * h)
  _a1.set(0, 0, 0); _a2.set(0, 0, 0)
  let s1 = 0, s2 = 0
  for (let j = 0; j < N; j++) {
    _ka.copy(_kp[j]).addScaledVector(_kp[j + 1], -2).add(_kp[j + 2]).divideScalar(h * h)
    const x = (j * h) / tau
    const w1 = Math.exp(-x), w2 = x * Math.exp(-x)
    _a1.addScaledVector(_ka, w1); s1 += w1
    _a2.addScaledVector(_ka, w2); s2 += w2
  }
  _a1.divideScalar(s1); _a2.divideScalar(Math.max(s2, 1e-9))
  const tilt = (a: Vector3): number => Math.atan(a.dot(fwd) / G)
  const bank = (a: Vector3): number => Math.atan(a.dot(right) / G)
  return {
    speed: _vel.length(),
    aForward: _a2.dot(fwd),
    aLateral: _a2.dot(right),
    aUp: _a2.dot(up),
    // d(a2)/dt = (a1 - a2) / tau for the cascade
    tiltRate: (tilt(_a1) - tilt(_a2)) / tau,
    bankRate: (bank(_a1) - bank(_a2)) / tau,
  }
}

/** step the fly-speed multiplier by 25% (clamped 0.1–20) */
export function nudgeFlySpeed(dir: 1 | -1): void {
  const cur = getState().project.flySpeed ?? 1
  const next = Math.min(20, Math.max(0.1, Math.round(cur * (dir > 0 ? 1.25 : 0.8) * 100) / 100))
  getState().set(() => ({ flySpeed: next }), false)
}

export const CameraRig: FC = () => {
  const camera = useThree(s => s.camera) as PerspectiveCamera
  const gl = useThree(s => s.gl)
  const size = useThree(s => s.size)
  const viewMode = useStore(s => s.ui.viewMode)
  const rig = useMemo(() => new PerspectiveCamera(50, 1, 1, 1e7), [])
  const controlsRef = useRef<GlobeControls | null>(null)
  const dragging = useRef(false)
  const lastTime = useRef(-1)
  const lastValuesRef = useRef<unknown>(null)
  const smoothFocus = useRef(1000)
  const smoothLum = useRef(-1)
  const avPrevT = useRef(0)
  const aeTarget = useRef(-Infinity)
  const trackHit = useRef(-1)
  const lastInput = useRef(0)
  const dirtyFlight = useRef(false)
  const samples = useRef<FlightSample[]>([])
  const chaseInit = useRef(false)

  useEffect(() => {
    runtime.camera = camera
    runtime.rig = rig
    runtime.gl = gl
    runtime.forceApply = true // fresh rig: place it at the project pose
  }, [camera, rig, gl])

  // controls are (re)attached whenever the tileset changes
  useFrame(() => {
    const tiles = runtime.tiles
    const ctrl = controlsRef.current
    if (tiles != null && (ctrl == null || ctrl.scene !== tiles.group)) {
      ctrl?.dispose()
      const c = new GlobeControls(tiles.group, rig, gl.domElement)
      c.setEllipsoid(tiles.ellipsoid, tiles.group)
      // calmer than the defaults: these were far too twitchy on a trackpad
      c.enableDamping = true
      c.dampingFactor = 0.1
      c.rotationSpeed = 0.55
      c.zoomSpeed = 0.55
      c.adjustHeight = false
      c.enableDoubleTapZoom = false
      c.maxAltitude = Math.PI * 0.49
      c.minDistance = 5
      c.addEventListener('start', () => {
        dragging.current = true
        getState().setUI({ playing: false })
      })
      c.addEventListener('end', () => {
        dragging.current = false
        commitRigPose()
      })
      controlsRef.current = c
    }
  }, -2)

  useEffect(() => () => controlsRef.current?.dispose(), [])

  // keyboard + pointer lock
  useEffect(() => {
    const el = gl.domElement
    const down = (e: KeyboardEvent): void => {
      if (e.target instanceof HTMLElement && e.target.closest('input,textarea,select,[contenteditable]') != null) return
      const k = e.key.toLowerCase()
      const ui = getState().ui
      if (ui.viewMode !== 'orbit') {
        if (k === '1') setSpeedMode(0)
        if (k === '2') setSpeedMode(1)
        if (k === '3') setSpeedMode(2)
        if (k === 'r' && !e.ctrlKey && !e.metaKey) toggleRecording()
        if (k === '[' || k === ']') { nudgeFlySpeed(k === ']' ? 1 : -1); e.preventDefault() }
        // flight keys must not trigger the app's shortcuts / page scroll
        if (['w', 'a', 's', 'd', 'e', 'q', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault()
      }
      keys.add(k)
    }
    const up = (e: KeyboardEvent): void => { keys.delete(e.key.toLowerCase()) }
    const blur = (): void => keys.clear()
    const move = (e: MouseEvent): void => { if (document.pointerLockElement === el) addMouse(e.movementX, e.movementY) }
    const click = (e: MouseEvent): void => {
      if (e.altKey || e.ctrlKey || getState().ui.focusPick || getState().ui.placeSplat) return
      if (getState().ui.viewMode !== 'orbit' && document.pointerLockElement !== el) void el.requestPointerLock?.()
    }
    // mouse wheel while flying: zoom lenses zoom (like a zoom rocker); with a
    // prime, or with Ctrl held, it sets navigation speed (like editor fly cams)
    let wheelHistory = 0
    const wheel = (e: WheelEvent): void => {
      const st = getState()
      if (st.ui.viewMode === 'orbit') return
      e.preventDefault()
      const lens = getLens(st.project.lensId, st.project.customLenses)
      if (lens.focalMax > lens.focalMin && !e.ctrlKey) {
        // geometric steps feel even across the range; trackpads send small deltas
        const notches = Math.max(-4, Math.min(4, -e.deltaY / 100))
        const f = Math.min(lens.focalMax, Math.max(lens.focalMin, (st.project.values.focal ?? lens.focalMin) * Math.pow(1.07, notches)))
        // one undo step per burst of scrolling
        const now = performance.now()
        st.setValue('focal', f, now - wheelHistory > 400)
        wheelHistory = now
        return
      }
      nudgeFlySpeed(e.deltaY < 0 ? 1 : -1)
    }
    const lockChange = (): void => getState().setUI({ pointerLocked: document.pointerLockElement === el })
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    window.addEventListener('mousemove', move)
    el.addEventListener('click', click)
    el.addEventListener('wheel', wheel, { passive: false })
    document.addEventListener('pointerlockchange', lockChange)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
      window.removeEventListener('mousemove', move)
      el.removeEventListener('click', click)
      el.removeEventListener('wheel', wheel)
      document.removeEventListener('pointerlockchange', lockChange)
    }
  }, [gl])

  // leaving a flight view: release the mouse, commit where we are
  useEffect(() => {
    if (viewMode === 'orbit') {
      if (document.pointerLockElement === gl.domElement) document.exitPointerLock()
      if (dirtyFlight.current) commitRigPose()
      flight.active = false
      if (getState().ui.recording) toggleRecording()
    } else {
      flight.active = false // re-seed from the rig on the next frame
      chaseInit.current = false
      getState().setUI({ status: viewMode === 'fpv' ? 'Click the view to fly · A/D strafe · Shift boost · R record' : 'Chase view · click to fly · Shift boost' })
    }
  }, [viewMode, gl])

  // Force the timeline pose onto the rig when base values change externally
  // (location jump, preset, typed value, undo).
  useEffect(() => useStore.subscribe((s, prev) => {
    if (s.project.values !== prev.project.values || s.project.tracks !== prev.project.tracks || s.project.aimMode !== prev.project.aimMode) {
      const changedPose = POSE_PARAMS.some(k => s.project.values[k] !== prev.project.values[k]) || s.project.tracks !== prev.project.tracks || s.project.aimMode !== prev.project.aimMode
      if (changedPose && lastValuesRef.current !== s.project.values) runtime.forceApply = true
    }
  }), [])

  useFrame((_state, delta) => {
    const { project, ui } = getState()
    runtime.frameCounter++
    const t = runtime.exportMode ? runtime.exportTime : ui.time
    const dt = runtime.exportMode ? 1 / project.fps : Math.min(delta, 0.1)
    const v = evaluateAll(project.tracks, t, project.values)
    runtime.values = v
    const hasPoseKeys = POSE_PARAMS.some(k => (project.tracks[k]?.length ?? 0) > 0)
    const timeChanged = t !== lastTime.current
    lastTime.current = t
    const rigSpec = getRig(project.rigId)
    // pausing (or reaching the end) finishes a flight recording
    if (ui.recording && !ui.playing) { toggleRecording(); return }
    const flying = !runtime.exportMode && ui.viewMode !== 'orbit'
    const input = flying ? readInput(ui.pointerLocked ? 0.07 : 0) : null
    let recording = ui.recording
    if (!recording && ui.playing && ui.autoKey && input != null && hasInput(input)) {
      toggleRecording()
      recording = true
    }

    const ctrl = controlsRef.current
    if (ctrl != null) ctrl.enabled = !ui.exporting && ui.viewMode === 'orbit'
    let liveKin: PathKinematics | null = null

    const timelineDrives = runtime.exportMode || (!recording && (runtime.forceApply || ui.playing || (timeChanged && hasPoseKeys)))
    if (timelineDrives && !(dragging.current && !ui.playing)) {
      runtime.forceApply = false
      // A roof between keys, or a tile streamed after the move was generated.
      if (project.presetClearance && project.tracks.alt?.length) {
        const ground = groundAlt(v.lon, v.lat)
        if (ground != null) v.alt = Math.max(v.alt, ground + PRESET_CLEARANCE)
      }
      if (project.aimMode === 'target') {
        geoToECEF(v.tLon, v.tLat, v.tAlt, _target)
        applyLookAt(rig, v.lon, v.lat, v.alt, _target, v.roll)
      } else {
        applyPose(rig, { lon: v.lon, lat: v.lat, alt: v.alt, heading: v.heading, pitch: v.pitch, roll: v.roll })
      }
      ctrl?.resetState?.()
      flight.active = false
    } else if (input != null) {
      runtime.forceApply = false
      // --- piloting ---------------------------------------------------------
      if (!flight.active) {
        const p = readPose(rig)
        flight.reset({ lon: p.lon, lat: p.lat, alt: p.alt, heading: p.heading, pitch: p.pitch })
        flight.active = true
      }
      const inp = input
      if (hasInput(inp)) {
        lastInput.current = performance.now()
        dirtyFlight.current = true
        if (project.aimMode === 'target') getState().set(() => ({ aimMode: 'free' }), false)
      }
      inp.speedMul = project.flySpeed ?? 1
      // integrate in real time even when frames are slow (heavy tiles):
      // sub-step instead of clamping, so flying never runs in slow motion
      const realDt = Math.min(Math.max(delta, 0), 0.5)
      const nSub = Math.max(1, Math.ceil(realDt / 0.05))
      for (let i = 0; i < nSub; i++) {
        flight.step(realDt / nSub, inp, rigSpec, runtime.agl > 0 ? runtime.agl : Infinity)
        if (i === 0) { inp.lookYaw = 0; inp.lookTilt = 0 } // mouse look applies once
      }
      const p = flight.pose()
      applyPose(rig, { ...p, roll: 0 })
      liveKin = flight.kin
      if (recording) {
        if (samples.current.at(-1)?.t === ui.time) samples.current[samples.current.length - 1] = { t: ui.time, ...p }
        else samples.current.push({ t: ui.time, ...p })
      }
      // settle: write the new pose into the project once the stick is released
      else if (dirtyFlight.current && performance.now() - lastInput.current > 600 && flight.kin.speed < 0.3) commitRigPose()
    } else if (ctrl != null) {
      ctrl.update(dt)
    }

    // has the operator moved the camera away from the key at the playhead?
    if (!runtime.exportMode && !ui.playing && runtime.frameCounter % 10 === 0) {
      const eps = 0.55 / project.fps
      const onKey = hasPoseKeys && POSE_PARAMS.some(k => project.tracks[k]?.some(kk => Math.abs(kk.t - t) < eps) === true)
      let off = false
      if (onKey) {
        const keyed = geoToECEF(v.lon, v.lat, v.alt, _offV)
        const rp = readPose(rig)
        const dh = Math.abs(((rp.heading - v.heading + 540) % 360) - 180)
        off = rig.position.distanceTo(keyed) > 0.05 || (project.aimMode === 'free' && (dh > 0.05 || Math.abs(rp.pitch - v.pitch) > 0.05))
      }
      if (off !== runtime.poseOffKey) { runtime.poseOffKey = off; getState().setUI({}) }
    }

    // --- lens & projection ---------------------------------------------------
    const body = getBody(project.bodyId)
    const lens = getLens(project.lensId, project.customLenses)
    const res = RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]
    const aspect = res.w / res.h
    const focal = Math.min(lens.focalMax, Math.max(lens.focalMin, v.focal))
    runtime.focalEff = focal

    // --- focus ---------------------------------------------------------------
    let focusTarget = v.focus
    if (project.focusMode === 'infinity') focusTarget = 1e5
    else if (project.focusMode === 'target') {
      // focus on the subject — or on whatever surface is in front of it
      // (a subject point below the terrain would otherwise focus nowhere)
      const tgt = geoToECEF(v.tLon, v.tLat, v.tAlt, _v)
      const dist = rig.position.distanceTo(tgt)
      if (runtime.frameCounter % 6 === 0 && runtime.tiles != null) {
        raycaster.set(rig.position, tgt.clone().sub(rig.position).normalize())
        const hit = raycaster.intersectObject(runtime.tiles.group, true)[0]
        trackHit.current = hit != null && hit.distance < dist ? hit.distance : -1
      }
      focusTarget = trackHit.current > 0 ? trackHit.current : dist
    } else if (project.focusMode === 'auto') {
      if (runtime.frameCounter % 6 === 0) {
        const af = project.afPoint ?? [0, 0]
        // the rendered depth sees birds, aircraft, vehicles and splats too;
        // the tile raycast is the fallback before the first frame
        const picked = runtime.pickDistance(af[0], af[1])
        if (picked != null) runtime.centerDepth = Math.min(1e5, picked)
        else if (runtime.tiles != null) {
          raycaster.setFromCamera(new Vector2(af[0], af[1]), rig)
          const hit = raycaster.intersectObject(runtime.tiles.group, true)[0]
          runtime.centerDepth = hit != null ? hit.distance : 1e5
        }
      }
      focusTarget = runtime.centerDepth
    }
    focusTarget = Math.max(lens.minFocus, focusTarget)
    const k = project.focusMode === 'manual' || runtime.exportMode && project.focusMode !== 'auto' ? 1 : 1 - Math.exp(-dt * 6)
    smoothFocus.current = Math.exp(Math.log(smoothFocus.current) + (Math.log(focusTarget) - Math.log(smoothFocus.current)) * k)
    runtime.autoFocus = smoothFocus.current

    const fov = fieldOfView(focal, body, lens.squeeze, aspect, runtime.autoFocus, lens.breathing, lensCoverage(lens))
    runtime.sensorCrop = fov.cropped
    runtime.sensorUsedW = fov.sensorUsedW
    runtime.fovH = fov.h

    // --- simulated platform motion -------------------------------------------
    camera.position.copy(rig.position)
    camera.quaternion.copy(rig.quaternion)
    camera.up.copy(rig.up)
    const { north, up } = enu(rig.position)
    const fwdH = _fwdH.set(0, 0, -1).applyQuaternion(rig.quaternion)
    fwdH.addScaledVector(up, -fwdH.dot(up))
    if (fwdH.lengthSq() < 1e-6) fwdH.copy(north)
    fwdH.normalize()
    const rightH = new Vector3().crossVectors(fwdH, up).normalize()
    const kin = liveKin ?? (ui.viewMode === 'chase' ? pathKinematics(project, t, fwdH.clone(), rightH, up, rigSpec.response) : STILL)
    if (liveKin == null) {
      // keep the chase model's attitude in sync during playback
      flight.airPitch = Math.atan(kin.aForward / G)
      flight.airBank = Math.atan(kin.aLateral / G)
      const p = readPose(rig)
      flight.heading = p.heading
    }
    const s = sampleRigMotion(rigSpec, t, v.shake, v.wind, project.shakeMix, project.shakeSeed, kin)
    if (s.yaw !== 0 || s.pitch !== 0 || s.roll !== 0 || s.x !== 0) {
      _q.setFromAxisAngle(up, -s.yaw * DEG)
      camera.quaternion.premultiply(_q)
      _q.setFromAxisAngle(_axisX, s.pitch * DEG)
      camera.quaternion.multiply(_q)
      _q.setFromAxisAngle(_axisZ, -s.roll * DEG)
      camera.quaternion.multiply(_q)
      _v2.set(s.x, s.y, s.z).applyQuaternion(rig.quaternion)
      camera.position.add(_v2)
    }
    runtime.shake = s

    // --- chase view: follow the aircraft from behind -----------------------------
    const chase = ui.viewMode === 'chase' && !runtime.exportMode
    if (chase) {
      const d = Math.max(1.2, chaseInfo.size * 3.2)
      const want = _v2.copy(rig.position).addScaledVector(fwdH, -d).addScaledVector(up, d * 0.35)
      if (!chaseInit.current) { _chasePos.copy(want); chaseInit.current = true }
      _chasePos.lerp(want, 1 - Math.exp(-dt * 4))
      camera.position.copy(_chasePos)
      camera.up.copy(up)
      camera.lookAt(_v.copy(rig.position).addScaledVector(fwdH, d * 0.6))
      camera.fov = 65
    } else {
      camera.fov = fov.v / DEG
    }
    camera.aspect = aspect
    if (ctrl != null) {
      ctrl.adjustCamera(camera)
      camera.near = Math.max(chase ? 0.05 : 0.5, Math.min(camera.near, chase ? 0.1 : camera.near))
    } else {
      camera.near = 1
      camera.far = 1e7
    }
    camera.updateProjectionMatrix()
    // tilt-shift lens: shift moves the frame across the image circle, i.e. an
    // off-axis projection (rise/fall keeps verticals parallel)
    const shiftMm = lens.shiftMax != null && !chase ? Math.max(-lens.shiftMax, Math.min(lens.shiftMax, v.lensShift ?? 0)) : 0
    if (shiftMm !== 0) {
      const rot = (v.tsRotate ?? 0) * DEG
      const halfH = focal * Math.tan(fov.v / 2), halfW = halfH * aspect
      camera.projectionMatrix.elements[8] += Math.sin(rot) * shiftMm / halfW
      camera.projectionMatrix.elements[9] += Math.cos(rot) * shiftMm / halfH
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    }
    // sub-pixel jitter for supersampled export
    const jitter = (runtime as unknown as { jitter?: [number, number] }).jitter
    if (runtime.exportMode && jitter != null) {
      camera.projectionMatrix.elements[8] += (jitter[0] * 2) / size.width
      camera.projectionMatrix.elements[9] += (jitter[1] * 2) / size.height
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    }
    camera.updateMatrixWorld(true)

    // --- angular velocity (camera-local) for rolling-shutter skew ---------------
    // in export, sub-frames are a fraction of a frame apart: use the real
    // shot-time difference; repeated steps at the same time keep the value
    const avDt = runtime.exportMode ? t - avPrevT.current : dt
    avPrevT.current = t
    if (avDt > 1e-5) {
      const dt = avDt
      _dq.copy(_prevQ).invert().multiply(camera.quaternion)
      const w = 2 * Math.acos(Math.min(1, Math.abs(_dq.w)))
      const sgn = _dq.w < 0 ? -1 : 1
      const sinH = Math.sqrt(Math.max(0, 1 - _dq.w * _dq.w))
      if (sinH > 1e-6 && w < 0.5) {
        // local axes: y = yaw, x = pitch
        runtime.angVel.yaw = (sgn * _dq.y / sinH) * w / dt
        runtime.angVel.pitch = (sgn * _dq.x / sinH) * w / dt
      } else { runtime.angVel.yaw = 0; runtime.angVel.pitch = 0 }
      _prevQ.copy(camera.quaternion)
    }

    // --- height above ground (HUD + terrain avoidance) ------------------------
    if (runtime.frameCounter % (flying ? 4 : 15) === 0 && runtime.tiles != null) {
      raycaster.set(rig.position, up.clone().negate())
      const hit = raycaster.intersectObject(runtime.tiles.group, true)[0]
      if (hit != null) runtime.agl = hit.distance
      else if (runtime.centerDepth < 5e4) {
        raycaster.setFromCamera(new Vector2(0, 0), rig)
        const c = raycaster.intersectObject(runtime.tiles.group, true)[0]
        if (c != null) runtime.agl = readPose(rig).alt - ecefToGeo(c.point).alt
      }
    }

    // --- exposure -------------------------------------------------------------
    // Auto exposure adapts like a modern camera: a deadband so it doesn't
    // hunt over small changes, then a smooth ~1 s glide. In export it
    // advances once per output frame in shot time (the exporter sets
    // exposureAdaptDt), never per sub-frame, so it matches the preview.
    const metered = Math.max(runtime.meteredLum, 1e-9)
    if (smoothLum.current < 0) smoothLum.current = metered
    let adaptDt = dt
    if (runtime.exportMode) { adaptDt = runtime.exposureAdaptDt; runtime.exposureAdaptDt = 0 }
    if (adaptDt === Infinity) {
      smoothLum.current = metered
      aeTarget.current = Math.log(metered)
    } else if (adaptDt > 0) {
      const lm = Math.log(metered)
      // deadband only while the shot is moving; when paused it settles exactly,
      // which is what export frame 0 snaps to — so preview and render agree
      const DEAD = ui.playing || flying ? 0.3 * Math.LN2 : 0
      if (Math.abs(lm - aeTarget.current) > DEAD || aeTarget.current === -Infinity) aeTarget.current = lm
      const cur = Math.log(smoothLum.current)
      const err = aeTarget.current - cur
      // brighter scenes are caught a bit faster than darker ones (highlight protection)
      const rate = err > 0 ? 1.4 : 1.0
      // ease: proportional with a speed cap of 2 EV/s
      const stepLn = Math.sign(err) * Math.min(Math.abs(err) * (1 - Math.exp(-adaptDt * rate)), 2 * Math.LN2 * adaptDt)
      smoothLum.current = Math.exp(cur + stepLn)
    }
    runtime.exposure = computeExposure({
      mode: project.exposureMode, meteredLum: smoothLum.current, evComp: v.evComp, tstop: v.tstop, iso: v.iso,
      nd: v.nd, shutterAngle: project.shutterAngle, fps: project.fps, lens, body,
    })

    if (runtime.frameCounter % 6 === 0) notifyRuntime()
  }, -1)

  // Write the rig pose back into the project when the user finishes a move.
  function commitRigPose(): void {
    dirtyFlight.current = false
    const { project, ui, set } = getState()
    const pose = readPose(rig)
    const values = { ...project.values, lon: pose.lon, lat: pose.lat, alt: pose.alt, heading: pose.heading, pitch: pose.pitch, roll: 0 }
    lastValuesRef.current = values
    if (ui.autoKey) {
      const st = getState()
      st.addKeys((['lon', 'lat', 'alt', 'heading', 'pitch'] as const).map(id => ({ param: id, v: pose[id] })), ui.time, 0.55 / project.fps)
      lastValuesRef.current = getState().project.values
    } else {
      set(() => ({ values }), false)
      lastValuesRef.current = getState().project.values
    }
  }

  // Flight recording: play the timeline and capture the flown path, then
  // reduce it to a sparse set of smooth keys (Ramer–Douglas–Peucker).
  function toggleRecording(): void {
    const st = getState()
    if (!st.ui.recording) {
      samples.current = []
      st.setUI({ recording: true, playing: true, status: '● Recording flight — press R again to stop' })
      return
    }
    st.setUI({ recording: false, playing: false })
    const smp = samples.current
    samples.current = []
    if (smp.length < 4) { st.setUI({ status: 'Recording too short' }); return }
    const ts = smp.map(s => s.t)
    const t0 = ts[0], t1 = ts[ts.length - 1]
    // unwrap heading so a 359→1 turn doesn't spin the long way
    const head: number[] = []
    smp.forEach((s, i) => {
      if (i === 0) { head.push(s.heading); return }
      let d = s.heading - smp[i - 1].heading
      if (d > 180) d -= 360
      if (d < -180) d += 360
      head.push(head[i - 1] + d)
    })
    const latM = 111320, lonM = 111320 * Math.cos(smp[0].lat * DEG)
    const chans: { id: string; vals: number[]; tol: number }[] = [
      { id: 'lon', vals: smp.map(s => s.lon * lonM), tol: 0.4 },
      { id: 'lat', vals: smp.map(s => s.lat * latM), tol: 0.4 },
      { id: 'alt', vals: smp.map(s => s.alt), tol: 0.25 },
      { id: 'heading', vals: head, tol: 0.6 },
      { id: 'pitch', vals: smp.map(s => s.pitch), tol: 0.4 },
    ]
    const tracks: Tracks = { ...st.project.tracks }
    for (const c of chans) {
      const idx = simplify(ts, c.vals, c.tol)
      const scale = c.id === 'lon' ? 1 / lonM : c.id === 'lat' ? 1 / latM : 1
      const kept = (tracks[c.id] ?? []).filter(k => k.t < t0 - 1e-3 || k.t > t1 + 1e-3)
      const fresh: Keyframe[] = idx.map(i => ({ id: newKeyId(), t: ts[i], v: c.vals[i] * scale, interp: 'smooth' }))
      tracks[c.id] = sortKeys([...kept, ...fresh])
    }
    st.set(() => ({ tracks, aimMode: 'free', presetClearance: false }))
    st.setUI({ status: `Recorded ${(t1 - t0).toFixed(1)} s of flight → ${chans.reduce((n, c) => n + (tracks[c.id]?.length ?? 0), 0)} keys` })
    runtime.forceApply = true
  }

  return null
}
