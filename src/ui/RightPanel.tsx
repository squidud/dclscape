import { clock, parseClock } from '../lib/clock'
import { LiquidDrop } from './Liquid'
import { Bird, Box, ChevronDown, ChevronRight, Circle, Copy, Eye, EyeOff, Move, Plane, Square, Tag, Trash2 } from 'lucide-react'
import { fmtDist, fmtDistance, fmtFocus, fmtHeight, fmtTopSpeed, useSettings } from '../state/settings'
import { placedLifeMenu, removePlacedLife } from './menus'
import { useEffect, useState, type FC } from 'react'

import { defaultProject, getState, useStore, type ExposureMode, type FocusMode } from '../state/store'
import { runtime } from '../state/runtime'
import { FRAME_RATES, RESOLUTIONS, SHUTTER_ANGLES, getBody } from '../lib/bodies'
import { getLens } from '../lib/lenses'
import { RIGS, getRig } from '../sim/rigs'
import { LOG_FORMATS } from '../lib/color'
import { formatShutter } from '../lib/exposure'

/** defaults that double-clicking a slider restores */
const DEF = defaultProject()
import { geoToECEF, readPose } from '../lib/geo'
import { dofLimits } from '../lib/optics'
import { Vector3 } from 'three'
import { ParamRow, Row, Section, Segmented, Select, Slider, Toggle } from './controls'
import { CameraThumb, LensThumb } from './LensModel'
import { lookNote } from './CameraLibrary'
import { Live, useLive, useUi } from './live'
import { SPECIES, flockSizeRange, type PlacedLife } from '../sim/traffic'
import { AIRCRAFT_TYPES, cancelPlacing, startPlacing } from './lifePlacement'
import { groundStatus } from '../render/GroundTraffic'
import { snowVisibilityM } from '../render/PrecipPass'
import { captureWireframe, duplicateAnnotation, removeAnnotation, updateAnnotation } from './annotationActions'
import { LABEL_PRESETS, outlineLook, type Annotation, type AnnotationAnim, type AnnotationStyle, type OutlineLook } from '../render/annotations'
import { kbd } from '../lib/keys'

export function useRuntime(): typeof runtime {
  const [, force] = useState(0)
  useEffect(() => {
    const l = (): void => force(x => x + 1)
    runtime.listeners.add(l)
    return () => { runtime.listeners.delete(l) }
  }, [])
  return runtime
}

const POSE_IDS = ['lon', 'lat', 'alt', 'heading', 'pitch', 'roll'] as const

/** Times of camera-pose keys, sorted and de-duplicated. */
export function cameraKeyTimes(): number[] {
  const { project } = getState()
  const eps = 0.5 / project.fps
  const ts = [...POSE_IDS, 'tLon', 'tLat', 'tAlt'].flatMap(id => (project.tracks[id] ?? []).map(k => k.t)).sort((a, b) => a - b)
  return ts.filter((t, i) => i === 0 || t - ts[i - 1] > eps)
}

/** Move the playhead to the previous/next camera key. */
export function jumpToKey(dir: -1 | 1): void {
  const st = getState()
  const eps = 0.5 / st.project.fps
  const ts = cameraKeyTimes()
  const t = dir > 0 ? ts.find(k => k > st.ui.time + eps) : [...ts].reverse().find(k => k < st.ui.time - eps)
  if (t != null) st.setUI({ time: t, playing: false })
}

/**
 * Key the camera pose at the playhead. If the playhead sits on an existing
 * camera key (within a frame) that key is updated in place — keeping its time
 * and easing — so "move the camera, press K" edits a key. One undo step.
 */
export function keyCameraPose(): void {
  const st = getState()
  const rig = runtime.rig
  if (rig == null) return
  const pose = readPose(rig)
  const eps = 0.55 / st.project.fps
  const onKey = cameraKeyTimes().find(k => Math.abs(k - st.ui.time) < eps)
  const t = onKey ?? st.ui.time
  const entries: { param: string; v: number }[] = POSE_IDS.map(id => ({ param: id, v: pose[id] }))
  if (st.project.aimMode === 'target') (['tLon', 'tLat', 'tAlt'] as const).forEach(id => entries.push({ param: id, v: runtime.values[id] }))
  st.addKeys(entries, t, eps)
  if (onKey != null && onKey !== st.ui.time) st.setUI({ time: onKey })
  runtime.poseOffKey = false
  st.setUI({ status: onKey != null ? `Key updated @ ${t.toFixed(2)}s` : `Camera keyed @ ${t.toFixed(2)}s` })
}

const ExposureReadout: FC = () => {
  const rt = useRuntime()
  const ex = rt.exposure
  if (ex == null) return null
  const meter = Math.max(-3, Math.min(3, ex.meter))
  return (
    <div className="readout">
      <div className="readout-row">
        <span><small>T</small>{ex.N.toFixed(1)}</span>
        <span><small>SHUTTER</small>{formatShutter(ex.t)} <em>({ex.shutterAngle.toFixed(0)}°)</em></span>
        <span><small>ISO</small>{Math.round(ex.iso)}</span>
        <span><small>ND</small>{ex.nd.toFixed(1)}</span>
      </div>
      <div className="meter">
        {[-3, -2, -1, 0, 1, 2, 3].map(i => <i key={i} style={{ left: `${((i + 3) / 6) * 100}%` }}>{i === 0 ? '0' : i > 0 ? `+${i}` : i}</i>)}
        <b style={{ left: `${((meter + 3) / 6) * 100}%` }} />
      </div>
    </div>
  )
}

/**
 * Turning the aperture ring takes control of the aperture: Auto → Av,
 * Tv → M (keeping the shutter), so the program never overrides it.
 */
function takeAperture(): void {
  const st = getState()
  if (st.ui.playing && (st.ui.autoKey || st.project.tracks.tstop?.length)) st.setUI({ playing: false })
  const m = st.project.exposureMode
  if (m === 'auto') { st.set(() => ({ exposureMode: 'aperture' }), false); st.setUI({ status: 'Aperture priority: you set the T-stop, the camera sets the shutter' }) }
  else if (m === 'shutter') { st.set(() => ({ exposureMode: 'manual' }), false); st.setUI({ status: 'Manual exposure: T-stop and shutter are yours' }) }
}

/** Pull focus (MF) to the target subject's current distance. */
function focusOnSubject(): void {
  const st = getState()
  const cam = runtime.camera ?? runtime.rig
  if (cam == null) return
  const v = runtime.values
  const d = cam.position.distanceTo(geoToECEF(v.tLon ?? st.project.subject.lon, v.tLat ?? st.project.subject.lat, v.tAlt ?? st.project.subject.alt, new Vector3()))
  if (st.project.focusMode !== 'manual') st.set(() => ({ focusMode: 'manual' }), false)
  st.setValue('focus', d)
  st.setUI({ status: `Focused on subject · ${fmtDist(d)}` })
}

/** Where the sharp zone sits, on a log distance scale (0.3 m … 10 km). */
const DofBar: FC = () => {
  const p = useStore(s => s.project)
  const rt = useRuntime()
  const body = getBody(p.bodyId)
  const d = dofLimits(rt.focalEff, rt.exposure?.N ?? p.values.tstop, rt.autoFocus, body.sensorWidth, body.sensorHeight)
  const lo = Math.log(0.3), hi = Math.log(10000)
  const x = (m: number): number => Math.max(0, Math.min(1, (Math.log(Math.max(m, 0.3)) - lo) / (hi - lo))) * 100
  const far = isFinite(d.far) ? d.far : 1e9
  return (
    <div className="dof-bar" title={`Hyperfocal ${fmtDist(d.hyper)}: focus there and everything from ${fmtDist(d.hyper / 2)} to ∞ is sharp`}>
      <div className="dof-track">
        <div className="dof-zone" style={{ left: `${x(d.near)}%`, width: `${x(far) - x(d.near)}%` }} />
        <div className="dof-focus" style={{ left: `${x(rt.autoFocus)}%` }} />
        <div className="dof-hyper" style={{ left: `${x(d.hyper)}%` }} />
      </div>
      <div className="dof-scale">{[0.3, 3, 30, 300, Infinity].map(m => <span key={m}>{fmtDist(m)}</span>)}</div>
      <p className="hint">Sharp from <b>{fmtDist(d.near)}</b> to <b>{fmtDist(d.far)}</b> · hyperfocal {fmtDist(d.hyper)}</p>
    </div>
  )
}

const CameraTab: FC = () => {
  const focusPick = useStore(s => s.ui.focusPick)
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const body = getBody(p.bodyId)
  const lens = getLens(p.lensId, p.customLenses)
  const zoom = lens.focalMax > lens.focalMin
  return (
    <>
      <div className="lens-hero" onClick={() => getState().setUI({ cameraLibrary: true })}>
        <CameraThumb body={body} size={300} />
        <div className="lens-hero-text">
          <b>{body.name}</b>
          <span>{body.sensorWidth}×{body.sensorHeight} mm · {body.dynamicRange} stops · base ISO {body.baseISO}</span>
        </div>
      </div>
      <div className="btnrow">
        <button className="primary" onClick={() => getState().setUI({ cameraLibrary: true })}>Camera Library</button>
      </div>
      <Section title="Exposure">
        <Segmented value={p.exposureMode} onChange={m => set(() => ({ exposureMode: m as ExposureMode }))} options={[
          { value: 'auto', label: 'Auto', title: 'Program auto: aperture, ISO and shutter chosen for you' },
          { value: 'aperture', label: 'Av', title: 'Aperture priority' },
          { value: 'shutter', label: 'Tv', title: 'Shutter priority' },
          { value: 'manual', label: 'M', title: 'Full manual' },
        ]} />
        <ExposureReadout />
        <ParamRow id="tstop" min={lens.tStopMin} max={Math.max(lens.tStopMax, lens.tStopMin + 0.01)} log step={0.1} format={v => `T${v.toFixed(1)}`} disabled={lens.tStopMax <= lens.tStopMin} hint={lens.tStopMax <= lens.tStopMin ? `Fixed-aperture lens (T${lens.tStopMin})` : undefined} onEdit={takeAperture} />
        <Row label="Shutter angle">
          <Select value={String(p.shutterAngle)} onChange={a => set(() => ({ shutterAngle: parseFloat(a) }))} options={SHUTTER_ANGLES.map(a => ({ value: String(a), label: `${a}° (${formatShutter(a / 360 / p.fps)})` }))} />
        </Row>
        <ParamRow id="iso" min={body.baseISO / 2} max={body.maxISO} log step={1} format={v => `${Math.round(v)}`} disabled={p.exposureMode === 'auto'} />
        <ParamRow id="nd" step={0.1} />
        <ParamRow id="evComp" step={0.1} disabled={p.exposureMode === 'manual'} />
      </Section>
      <Section title="White Balance">
        <Row label="Auto WB"><Toggle value={p.wbAuto} onChange={b => set(() => ({ wbAuto: b }))} /></Row>
        <ParamRow id="kelvin" step={50} format={v => `${Math.round(v)}K`} disabled={p.wbAuto} />
        <Row label="Tint"><Slider value={p.tint} reset={0} min={-1} max={1} step={0.01} onChange={t => set(() => ({ tint: t }), false)} /></Row>
      </Section>
      <Section title="Lens & Focus">
        <ParamRow id="focal" label={zoom ? 'Zoom' : 'Focal (prime)'} min={lens.focalMin} max={Math.max(lens.focalMax, lens.focalMin + 0.1)} step={0.1} log format={v => `${v.toFixed(1)}mm`} disabled={!zoom} />
        <Segmented value={p.focusMode} onChange={m => set(() => ({ focusMode: m as FocusMode }))} options={[
          { value: 'auto', label: 'AF', title: 'Continuous autofocus on the AF point (centre, or wherever you click with the Focus tool)' },
          { value: 'target', label: 'Track', title: 'Focus follows the target subject (or whatever is in front of it)' },
          { value: 'manual', label: 'MF', title: 'Manual focus distance (keyframeable pulls)' },
          { value: 'infinity', label: '∞' },
        ]} />
        <ParamRow id="focus" min={lens.minFocus} max={20000} log step={0.01} format={v => fmtFocus(v)} hint={kbd('Turning the focus ring switches to manual focus. Press F (or the Focus tool) and click the view to focus on a point; Ctrl+click works any time.')} onEdit={() => { if (getState().project.focusMode !== 'manual') getState().set(() => ({ focusMode: 'manual' }), false) }} />
        <div className="btn-row">
          <button className={focusPick ? 'on' : ''} onClick={() => getState().setUI({ focusPick: !focusPick })}>{focusPick ? 'Click the view…' : 'Pick focus (F)'}</button>
          <button onClick={() => focusOnSubject()} title="Pull focus to the target subject">Focus on subject</button>
          {p.focusMode === 'auto' && (p.afPoint[0] !== 0 || p.afPoint[1] !== 0) && <button onClick={() => set(() => ({ afPoint: [0, 0] }), false)}>Centre AF</button>}
        </div>
        <DofBar />
        <p className="hint"><Live>{() => `Focused at ${fmtFocus(runtime.autoFocus)} · HFOV ${(runtime.fovH * 180 / Math.PI).toFixed(1)}°${runtime.sensorCrop ? ' · lens image circle smaller than sensor: cropping' : ''}`}</Live></p>
      </Section>
      <Section title="Camera Position">
        <Segmented value={p.aimMode} onChange={m => {
          // switching aim mode keeps the current view
          if (m === 'free' && runtime.rig != null) {
            const pose = readPose(runtime.rig)
            set(pr => ({ aimMode: 'free', values: { ...pr.values, heading: pose.heading, pitch: pose.pitch } }))
          } else set(() => ({ aimMode: m as 'free' | 'target' }))
        }} options={[{ value: 'free', label: 'Free Look' }, { value: 'target', label: 'Look at Target' }]} />
        <ParamRow id="lon" step={0.000001} format={v => v.toFixed(5) + '°'} />
        <ParamRow id="lat" step={0.000001} format={v => v.toFixed(5) + '°'} />
        <ParamRow id="alt" min={-100} max={9000} step={0.5} format={v => fmtHeight(v)} />
        {p.aimMode === 'free' ? (
          <>
            <ParamRow id="heading" min={-180} max={180} step={0.1} />
            <ParamRow id="pitch" step={0.1} fine={0.12} hint="Drag to trim, hold Shift for smaller steps, or type an exact angle." />
          </>
        ) : (
          <>
            <ParamRow id="tLon" step={0.000001} format={v => v.toFixed(5) + '°'} />
            <ParamRow id="tLat" step={0.000001} format={v => v.toFixed(5) + '°'} />
            <ParamRow id="tAlt" min={-100} max={9000} step={0.5} format={v => fmtHeight(v)} />
          </>
        )}
        <ParamRow id="roll" step={0.1} fine={0.08} hint="Drag to trim, hold Shift for smaller steps, or type an exact angle." />
        <div className="btnrow">
          <button className="primary" onClick={keyCameraPose}>◆ Key Camera</button>
        </div>
        <p className="hint"><Live>{() => `AGL ${fmtHeight(runtime.agl)}`}</Live></p>
      </Section>
    </>
  )
}

const LensTab: FC = () => {
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const lens = getLens(p.lensId, p.customLenses)
  return (
    <>
      <div className="lens-hero" onClick={() => setUI({ lensEditor: true })}>
        <LensThumb spec={lens} size={300} />
        <div className="lens-hero-text">
          <b>{lens.name}</b>
          <span>{lens.maker} · {lens.kind === 'anamorphic' ? `${lens.squeeze}x anamorphic` : lens.kind} · T{lens.tStopMin}</span>
        </div>
      </div>
      <div className="btnrow">
        <button className="primary" onClick={() => setUI({ lensEditor: true })}>Lens Library & Editor</button>
      </div>
      <Section title="Quick Adjust">
        <ParamRow id="focal" min={lens.focalMin} max={Math.max(lens.focalMax, lens.focalMin + 0.1)} step={0.1} log format={v => `${v.toFixed(1)}mm`} disabled={lens.focalMax <= lens.focalMin} />
        <ParamRow id="tstop" min={lens.tStopMin} max={Math.max(lens.tStopMax, lens.tStopMin + 0.01)} log step={0.1} format={v => `T${v.toFixed(1)}`} disabled={lens.tStopMax <= lens.tStopMin} hint={lens.tStopMax <= lens.tStopMin ? `Fixed-aperture lens (T${lens.tStopMin})` : undefined} onEdit={takeAperture} />
        <ParamRow id="focus" min={lens.minFocus} max={20000} log step={0.01} format={v => fmtFocus(v)} hint={kbd('Turning the focus ring switches to manual focus. Ctrl+click the view to focus on a point.')} onEdit={() => { if (getState().project.focusMode !== 'manual') getState().set(() => ({ focusMode: 'manual' }), false) }} />
      </Section>
      {(lens.tiltMax != null || lens.shiftMax != null) && (
        <Section title="Tilt & Shift">
          {lens.tiltMax != null && <ParamRow id="lensTilt" min={-lens.tiltMax} max={lens.tiltMax} step={0.05} format={v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}°`} hint="Tilts the plane of focus (Scheimpflug). Forward tilt lays it along the ground; reverse tilt on an aerial gives the miniature look. Focus distance sets where it crosses the centre of frame." />}
          {lens.shiftMax != null && <ParamRow id="lensShift" min={-lens.shiftMax} max={lens.shiftMax} step={0.1} format={v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}mm`} hint="Rise (+) or fall (−) moves the frame without tilting the camera, so verticals stay straight." />}
          <ParamRow id="tsRotate" min={-180} max={180} step={1} format={v => `${Math.round(v)}°`} hint="Rotates the tilt and shift axes: 0° tilts and shifts vertically, 90° sideways." />
        </Section>
      )}
      <Section title="Glare & Front Element">
        <Row label="Diffraction glare" hint="Starburst and halo computed from the FFT of this lens's iris at the current stop"><Slider value={p.glare} reset={DEF.glare} min={0} max={3} onChange={v => set(() => ({ glare: v }), false)} format={v => `${Math.round(v * 100)}%`} /></Row>
        <Row label="Scatter halo" hint="Wide veiling glow from internal scattering"><Slider value={p.bloom} reset={DEF.bloom} min={0} max={2} onChange={v => set(() => ({ bloom: v }), false)} format={v => `${Math.round(v * 100)}%`} /></Row>
        <Row label="Lens dirt">
          <Select value={p.dirt} onChange={d => set(() => ({ dirt: d as typeof p.dirt }))} options={[
            { value: 'clean', label: 'Clean' }, { value: 'light', label: 'Light dust' }, { value: 'dusty', label: 'Dusty' },
            { value: 'smudged', label: 'Smudged' }, { value: 'fingerprint', label: 'Fingerprint' }, { value: 'droplets', label: 'Water droplets' },
            { value: 'raindrops', label: 'Raindrops (animated)' },
          ]} />
        </Row>
        <Row label="Dirt strength"><Slider value={p.dirtAmount} reset={DEF.dirtAmount} min={0} max={2} onChange={v => set(() => ({ dirtAmount: v }), false)} format={v => `${Math.round(v * 100)}%`} /></Row>
        {p.dirt === 'raindrops' && <Row label="Drop amount" hint="How many raindrops are on the glass. Heavier rain adds more."><Slider value={p.dropAmount} reset={DEF.dropAmount} min={0} max={1} onChange={v => set(() => ({ dropAmount: v }), false)} format={v => `${Math.round(v * 100)}%`} /></Row>}
        {p.dirt === 'raindrops' && <Row label="Drop speed" hint="How fast drops land and run down the glass. 1× is real time."><Slider value={p.dropSpeed ?? 1} reset={1} min={0} max={4} onChange={v => set(() => ({ dropSpeed: v }), false)} format={v => v === 0 ? 'Frozen' : `${v.toFixed(2)}×`} /></Row>}
      </Section>
    </>
  )
}

const PlatformControls: FC = () => {
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const rig = getRig(p.rigId)
  return (
      <Section title="Platform & Motion">
        <Row label="Platform" hint="What carries the camera. Sets top speeds, how stable the gimbal is and the character of the shake."><Select value={p.rigId} onChange={rigId => set(() => ({ rigId }))} options={RIGS.map(r => ({ value: r.id, label: r.name }))} /></Row>
        <p className="hint mono">
          {fmtTopSpeed(rig.speeds[1])} normal · {fmtTopSpeed(rig.speeds[2])} sport · {rig.stabilisation >= 0.9 ? '3-axis gimbal' : rig.stabilisation > 0.3 ? 'partial stabilisation' : 'hard-mounted camera'}{rig.uptilt > 0 ? ` · ${rig.uptilt}° uptilt` : ''}
        </p>
        <ParamRow id="shake" label="Mount motion" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <details className="advanced-motion"><summary>Fine-tune the shake</summary>
        <Row label="Drift" hint="Slow float: position-hold wander, wind sway, breathing (scales with Wind)"><Slider value={p.shakeMix.drift} reset={1} min={0} max={2} onChange={v => set(pr => ({ shakeMix: { ...pr.shakeMix, drift: v } }), false)} /></Row>
        <Row label="Wobble" hint="Mid-frequency corrections: gimbal settling, prop wash, operator hands"><Slider value={p.shakeMix.sway} reset={1} min={0} max={2} onChange={v => set(pr => ({ shakeMix: { ...pr.shakeMix, sway: v } }), false)} /></Row>
        <Row label="Vibration" hint="Prop buzz, or the rotor's 2-per-rev shudder on helicopters"><Slider value={p.shakeMix.buzz} reset={1} min={0} max={3} onChange={v => set(pr => ({ shakeMix: { ...pr.shakeMix, buzz: v } }), false)} /></Row>
        <Row label="Variation"><div className="btnrow tight"><span className="mono">{p.shakeSeed}</span><button onClick={() => set(pr => ({ shakeSeed: pr.shakeSeed + 1 }))}>Re-roll</button></div></Row>
        </details>
      </Section>
  )
}

const MotionTab: FC = () => {
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const ui = useUi()
  const setUI = useStore(s => s.setUI)
  return (
    <>
      <Section title="Flying">
        <div className="btnrow">
          <button className={ui.viewMode === 'fpv' ? 'primary' : ''} onClick={() => setUI({ viewMode: 'fpv' })}>First person</button>
          <button className={ui.viewMode === 'orbit' ? 'primary' : ''} onClick={() => setUI({ viewMode: 'orbit' })}>Orbit set-up</button>
        </div>
        <Row label="Fly speed" hint={kbd('Navigation multiplier on speed, climb and descent. Mouse wheel (Ctrl+wheel with a zoom lens, where the wheel zooms) or [ ] while flying.')}>
          <Slider value={p.flySpeed ?? 1} reset={1} min={0.1} max={20} log step={0.01} format={x => `×${x < 1 ? x.toFixed(2) : x.toFixed(1)}`} onChange={x => set(() => ({ flySpeed: x }), false)} />
        </Row>
        <Row label="Record flight" hint="Plays the timeline and records what you fly as keyframes (R)">
          <button className={ui.recording ? 'danger' : ''} disabled={ui.viewMode === 'orbit'} onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }))}>{ui.recording ? <><Square size={10} fill="currentColor" /> Stop</> : <><Circle size={10} fill="currentColor" className="rec-dot" /> Record</>}</button>
        </Row>
        <Row label="Auto-key" hint="Record finished camera moves and slider changes as keyframes at the playhead"><Toggle value={ui.autoKey} onChange={b => setUI({ autoKey: b })} /></Row>
      </Section>
      <PlatformControls />
    </>
  )
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function dayLabel(d: number, y: number): string {
  const date = new Date(Date.UTC(y, 0, d))
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`
}

const times = (v: number): string => (v < 0.01 ? 'None' : v <= 1.01 && v >= 0.99 ? 'Natural' : `${v.toFixed(2)}×`)

/** building glass: what the windows reflect */
const GlassSection: FC = () => {
  const s = useSettings()
  const model = s.glassModel
  const state = (window as unknown as { __dclGlass?: { stats: { state: string } } }).__dclGlass?.stats.state ?? 'loading'
  return (
    <Section title="Building Glass">
        <ParamRow id="glassReflect" label="Reflectivity" min={0} max={2} step={0.01} format={v => (v < 0.01 ? 'None' : v <= 1.01 && v >= 0.99 ? 'Natural' : v > 1.99 ? 'Mirror' : `${v.toFixed(2)}×`)} hint="How much building glass reflects the city, the sky and the sun. Windows are found in the buildings' own photos (or whole glass facades, from afar). 1 is physically correct for the viewing angle, 0 shows the photo only, 2 is a mirror" />
        <ParamRow id="glassMirror" label="Brightness" min={0} max={2} step={0.01} format={times} hint="How bright the mirrored city and sky are, without changing how much of the window's own colour shows." />
        <ParamRow id="glassGlint" label="Sun glints" min={0} max={2} step={0.01} format={times} hint="The sun's own flash in windows that face it." />
        {model && <ParamRow id="glassFar" label="Distant buildings" min={0} max={2} step={0.01} format={times} hint="The soft sheen on buildings too far away (past about 650 m) to find their windows." />}
        <Row label="Find real windows" hint="A small model finds the windows in the view, on your own graphics card. Off: a simpler rule by colour."><Toggle value={s.glassModel} onChange={b => s.setSettings({ glassModel: b })} /></Row>
        {s.glassModel && <>
          <Row label="Light real windows" hint="At night, light the windows it found instead of a drawn pattern"><Toggle value={s.glassLights} onChange={b => s.setSettings({ glassLights: b })} /></Row>
          <Row label="Show windows" hint="Paints what it found red, in the viewport only"><Toggle value={s.glassModelShow} onChange={b => s.setSettings({ glassModelShow: b })} /></Row>
          {state !== 'ready' && <p className="hint">Window model: {state}</p>}
        </>}
    </Section>
  )
}

const EnvironmentTab: FC = () => {
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const snow = useLive(() => runtime.values?.snow ?? null)
  return (
    <>
      <Section title="Sun & Sky">
        <ParamRow id="timeOfDay" label="Local solar time" step={0.01} fine={0.01} hint="Drag: 100 px = 1 hour, hold Shift for 5x finer, arrow keys nudge, or type a time (17:45, 5:45 pm)." format={clock} parse={parseClock} />
        <Row label="Date"><Slider value={p.dayOfYear} reset={DEF.dayOfYear} min={1} max={365} step={1} format={d => dayLabel(d, p.year)} onChange={d => set(() => ({ dayOfYear: d }), false)} /></Row>
        <Row label="Year" hint="Moves the sun, the moon and the planets a little"><YearField value={p.year} onChange={year => set(() => ({ year }))} /></Row>
        <Row label="Stars & moon"><Toggle value={p.stars} onChange={b => set(() => ({ stars: b }))} /></Row>
        <Row label="Building shadows" hint="Buildings cast shadows that follow the sun, instead of only the shadows baked into the map photos"><Toggle value={p.sunShadows ?? true} onChange={b => set(() => ({ sunShadows: b }))} /></Row>
        <ParamRow id="bounce" label="Bounce light" min={0} max={2} step={0.01} format={v => (v < 0.01 ? 'None' : `${v.toFixed(2)}×`)} hint="Sunlight thrown back up by the ground and buildings. It fills shaded walls and takes the blue out of them." />
        <Row label="City lights" hint="Street lights from the real road network, lit windows and urban sky glow after dark. 100% is physically based; density follows how built-up the area is."><Slider value={p.cityLights ?? 1} reset={1} min={0} max={4} onChange={x => set(() => ({ cityLights: x }), false)} format={x => `${Math.round(x * 100)}%`} /></Row>
        <p className="hint"><Live>{() => `Sun elevation ${runtime.sunElevation.toFixed(1)}°`}</Live></p>
      </Section>
      <GlassSection />
      <Section title="Clouds">
        <Row label="Cloud type">
          <Select value={p.cloudType} onChange={c => set(() => ({ cloudType: c as typeof p.cloudType }))} options={[
            { value: 'cumulus', label: 'Fair-weather cumulus' },
            { value: 'stratus', label: 'Stratus / overcast deck' },
            { value: 'cumulonimbus', label: 'Towering storm cells' },
            { value: 'cirrus', label: 'High cirrus only' },
          ]} />
        </Row>
        <ParamRow id="coverage" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <ParamRow id="cloudSpeed" label="Drift speed" min={0.1} max={120} log step={0.1} format={v => (v <= 1.01 && v >= 0.99 ? 'Real time' : `${v.toFixed(v < 10 ? 1 : 0)}× timelapse`)} hint="1× = clouds move at real wind speed. Raise it for timelapse skies." />
      </Section>
      <SkyLifeSection />
      <PlacedLifeSection />
      <GroundTrafficSection />
      <Section title="Atmosphere & Precipitation">
        <ParamRow id="haze" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <ParamRow id="fog" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <ParamRow id="rain" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <ParamRow id="snow" step={0.01} format={v => `${Math.round(v * 100)}%`} />
        <ParamRow id="snowVis" log step={0.01} format={v => { const amt = snow ?? p.values.snow ?? 0; if (amt <= 0) return 'No snowfall'; const m = snowVisibilityM(amt, v); return `${fmtDistance(m >= 1000 ? m : Math.round(m / 10) * 10)}${v <= 1.01 && v >= 0.99 ? ' · natural' : ''}` }} disabled={(p.values.snow ?? 0) <= 0 && !((snow ?? 0) > 0)} hint="How far you can see through the falling snow, at the current snowfall. 1x is how weather reports grade snow (heavy snow: about 400 m). Higher thins the haze the snow puts over the frame; the flakes near the camera stay as they are" />
        <ParamRow id="snowFlakes" step={0.01} format={v => v < 0.01 ? 'None' : v <= 1.01 && v >= 0.99 ? 'Natural' : `${v.toFixed(2)}×`} disabled={(p.values.snow ?? 0) <= 0 && !((snow ?? 0) > 0)} hint="How many snowflakes are drawn near the camera. 1x is their real number for the snowfall; the haze is set by Snow visibility" />
        <ParamRow id="snowCover" step={0.01} format={v => v === 0 ? 'None' : v < 0.25 ? `Dusting · ${Math.round(v * 100)}%` : v < 0.6 ? `Covered · ${Math.round(v * 100)}%` : `Deep · ${Math.round(v * 100)}%`} />
        <ParamRow id="lightning" step={0.01} format={v => v === 0 ? 'Off' : `${Math.round(v * 100)}% · ~${Math.max(1, Math.round(60 * Math.pow(v, 1.5) * 0.5))}/min`} />
        <ParamRow id="wind" step={0.01} format={v => `${Math.round(v * 100)}%`} />
      </Section>
      <WaterSection />
    </>
  )
}

const OutputTab: FC = () => {
  const p = useStore(s => s.project)
  const body = getBody(p.bodyId)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const fmt = LOG_FORMATS.find(f => f.id === p.logFormat) ?? LOG_FORMATS[0]
  return (
    <>
      <Section title="Format">
        <Row label="Resolution"><Select value={p.resolutionId} onChange={r => set(() => ({ resolutionId: r }))} options={RESOLUTIONS.map(r => ({ value: r.id, label: r.name }))} /></Row>
        <Row label="Frame rate"><Select value={String(p.fps)} onChange={f => set(() => ({ fps: parseFloat(f) }))} options={FRAME_RATES.map(f => ({ value: String(f), label: `${f} fps` }))} /></Row>
        <Row label="Duration"><Slider value={p.duration} min={1} max={120} step={0.5} format={v => `${v.toFixed(1)} s`} onChange={d => set(() => ({ duration: d }), false)} /></Row>
      </Section>
      <Section title="Colour Pipeline">
        <Row label="Monitor">
          <Segmented value={p.monitor} onChange={m => set(() => ({ monitor: m as 'display' | 'log' }))} options={[{ value: 'display', label: 'Rec.709 View' }, { value: 'log', label: 'Log' }]} />
        </Row>
        <Row label="View transform">
          <Select value={p.displayTransform} onChange={d => set(() => ({ displayTransform: d as typeof p.displayTransform }))} options={[
            { value: 'camera', label: body.look != null ? `${body.name} colour` : 'Camera colour (none: AgX)' }, { value: 'agx', label: 'AgX (natural, filmic)' }, { value: 'aces', label: 'ACES Filmic (punchy)' }, { value: 'filmic-soft', label: 'Soft Filmic (low-con)' },
          ]} />
        </Row>
        {p.displayTransform === 'camera' && <p className="hint">{lookNote(body)}</p>}
        <Row label="Log format"><Select value={p.logFormat} onChange={f => set(() => ({ logFormat: f }))} options={LOG_FORMATS.map(f => ({ value: f.id, label: f.name }))} /></Row>
        <p className="hint">{fmt.note}</p>
      </Section>
      <Section title="Image">
        {getBody(p.bodyId).codec != null && (
          <Row label="In-camera codec" hint={`Simulate this camera's processing and delivery codec (${getBody(p.bodyId).codec?.name}): noise reduction, 4:2:0 chroma, macroblocking, oversharpening, 8-bit banding, punchy auto tone`}>
            <Toggle value={p.codecSim} onChange={b => set(() => ({ codecSim: b }))} label={getBody(p.bodyId).codec?.name} />
          </Row>
        )}
        <Row label="Sensor grain"><Slider value={p.grain} reset={DEF.grain} min={0} max={2} onChange={v => set(() => ({ grain: v }), false)} /></Row>
        <Row label="Sharpening"><Slider value={p.sharpen} reset={DEF.sharpen} min={0} max={1} onChange={v => set(() => ({ sharpen: v }), false)} /></Row>
        <Row label="Frame guides"><Select value={p.showGuides} onChange={g => set(() => ({ showGuides: g as typeof p.showGuides }))} options={[{ value: 'none', label: 'None' }, { value: 'thirds', label: 'Rule of thirds' }, { value: 'center', label: 'Centre cross' }, { value: 'safe', label: 'Title/action safe' }]} /></Row>
        <Row label="Burn map credit"><Toggle value={p.burnAttribution} onChange={b => set(() => ({ burnAttribution: b }))} /></Row>
        {!p.burnAttribution && <CreditCopy />}
      </Section>
      <LabelsSection />
      <div className="btnrow"><button className="primary big" onClick={() => setUI({ exportOpen: true })}>Render & Export…</button></div>
    </>
  )
}

export const RightPanel: FC = () => {
  useSettings(s => s.units) // the readouts below follow it
  const tab = useStore(s => s.ui.rightTab)
  const setUI = useStore(s => s.setUI)
  const tabs = [['camera', 'Camera'], ['lens', 'Lens'], ['motion', 'Flight'], ['environment', 'Simulation'], ['output', 'Output']] as const
  return (
    <aside className="panel right">
      <nav className="tabs">
        {tabs.map(([id, label]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => setUI({ rightTab: id })}>{label}</button>)}
      </nav>
      <div className="panel-scroll">
        {tab === 'camera' && <CameraTab />}
        {tab === 'lens' && <LensTab />}
        {tab === 'motion' && <MotionTab />}
        {tab === 'environment' && <EnvironmentTab />}
        {tab === 'output' && <OutputTab />}
      </div>
    </aside>
  )
}

const WaterSection: FC = () => {
  const live = useStore(s => s.project.liveWater ?? true)
  const set = useStore(s => s.set)
  return (
    <Section title="Water">
      <Row label="Live water" hint="Replaces the map's still, photographed water with moving waves that reflect the sky, buildings and the sun"><Toggle value={live} onChange={b => set(() => ({ liveWater: b }))} /></Row>
      <fieldset disabled={!live}>
        <ParamRow id="waveHeight" label="Wave height" min={0} max={3} step={0.01} format={v => (v < 0.01 ? 'Calm' : `${v.toFixed(2)}×`)} hint="0 is a mirror-calm surface, 1 is natural for the wind setting, 3 is rough water" />
        <ParamRow id="waveDir" label="Wave direction" min={0} max={360} step={1} format={v => `${Math.round(((v % 360) + 360) % 360)}° ${['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round((((v % 360) + 360) % 360) / 45) % 8]}`} hint="Compass direction the waves travel toward. 90° (east) matches the cloud drift" />
        <ParamRow id="waterReflect" label="Reflectivity" min={0} max={2} step={0.01} format={v => (v < 0.01 ? 'None' : v <= 1.01 && v >= 0.99 ? 'Natural' : v > 1.99 ? 'Mirror' : `${v.toFixed(2)}×`)} hint="How much the water reflects the sky, the sun and the city. 1 is physically correct for the viewing angle, 0 shows only the water's own colour, 2 is a perfect mirror" />
        <ParamRow id="waveSpeed" label="Wave speed" min={0} max={10} step={0.01} format={v => (v < 0.01 ? 'Frozen' : v <= 1.01 && v >= 0.99 ? 'Real time' : `${v.toFixed(2)}×`)} hint="1 is real time for the wave size. Slower reads as slow motion, 0 freezes the surface" />
      </fieldset>
    </Section>
  )
}

const GroundTrafficSection: FC = () => {
  const [, tick] = useState(0)
  useEffect(() => { const id = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(id) }, [])
  const pct = (v: number): string => (v < 0.01 ? 'None' : `${Math.round(v * 100)}%`)
  const st = groundStatus
  return (
    <Section title="Road & Rail Traffic">
      <ParamRow id="cars" label="Road traffic" format={pct} />
      <ParamRow id="transit" label="Transit" format={pct} hint="Metro, light rail, trams and commuter trains, stopping at real stations" />
      <ParamRow id="freight" label="Freight trains" format={pct} hint="Long-distance freight on main lines without passenger stops: how often one is passing" />
      <ParamRow id="groundSpeed" label="Sim speed" min={0.1} max={120} log step={0.1} format={v => (v <= 1.01 && v >= 0.99 ? 'Real time' : `${v.toFixed(v < 10 ? 1 : 0)}×`)} hint="Speeds up cars, buses and trains for timelapses (keyframe it for speed ramps). Motion blur follows the sped-up motion." />
      {st.state !== 'off' && (
        <p className={`hint${st.state === 'error' ? ' warn' : ''}`}>
          {st.message}
          {st.state === 'ready' && ` · ${st.cars} vehicles, ${st.trains} trains in view range`}
        </p>
      )}
    </Section>
  )
}

// Labels, callouts, titles and building boxes drawn into the render, anchored in the scene
const STYLES: { value: AnnotationStyle; label: string }[] = [
  { value: 'callout', label: 'Callout' }, { value: 'tag', label: 'Tag (no box)' }, { value: 'data', label: 'Data callout (underline)' },
  { value: 'bracket', label: 'Brackets' }, { value: 'pin', label: 'Pin' }, { value: 'mappin', label: 'Map pin' }, { value: 'title', label: 'Title' },
]
const DASHES: { value: OutlineLook['dash']; label: string }[] = [{ value: 'solid', label: 'Solid' }, { value: 'dashed', label: 'Dashed' }, { value: 'dotted', label: 'Dotted' }]
/** an outline's appearance; "Make default" sets the project's default for every outline without its own */
const OutlineLookRows: FC<{ a: Annotation }> = ({ a }) => {
  const def = useStore(s => s.project.outlineLook)
  const set = useStore(s => s.set)
  const look = outlineLook(a, def)
  const put = (patch: Partial<OutlineLook>, history = true): void => updateAnnotation(a.id, { look: { ...a.look, ...patch } }, history)
  return <>
    <Row label="Line colour"><div className="btnrow tight"><input type="color" aria-label="Outline colour" value={look.color} onChange={e => put({ color: e.target.value }, false)} />
      {a.look != null && <button title="Use the project's default look" onClick={() => updateAnnotation(a.id, { look: undefined })}>Reset</button>}
      <button title="Every outline without its own look uses this one" onClick={() => { set(p => ({ outlineLook: { ...look }, annotations: (p.annotations ?? []).map(x => (x.id === a.id ? { ...x, look: undefined } : x)) })) }}>Make default</button></div></Row>
    <Row label="Line width"><Slider value={look.width} min={0.25} max={6} step={0.05} log onChange={v => put({ width: v }, false)} format={v => `${v.toFixed(2)}×`} /></Row>
    <Row label="Opacity"><Slider value={look.opacity} min={0} max={1} step={0.01} onChange={v => put({ opacity: v }, false)} format={v => `${Math.round(v * 100)}%`} /></Row>
    <Row label="Line style"><Segmented value={look.dash} onChange={v => put({ dash: v as OutlineLook['dash'] })} options={DASHES} /></Row>
    <Row label="Dark under-line" hint="A dark line under the colour, so it reads on bright skies and roofs"><Toggle value={look.under} onChange={b => put({ under: b })} /></Row>
    <Row label="Glow"><Slider value={look.glow} min={0} max={1} step={0.01} onChange={v => put({ glow: v }, false)} format={v => `${Math.round(v * 100)}%`} /></Row>
    {(a.outline ?? 'box') === 'box' && <Row label="Tint faces" hint="Fill the box's sides and top with the line colour"><Slider value={look.fill} min={0} max={0.8} step={0.01} onChange={v => put({ fill: v }, false)} format={v => `${Math.round(v * 100)}%`} /></Row>}
  </>
}
const OUTLINES: { value: 'box' | 'wire' | 'simple'; label: string }[] = [{ value: 'box', label: 'Box' }, { value: 'simple', label: 'Main edges' }, { value: 'wire', label: 'Wireframe' }]
const ANIMS = [{ value: 'fade', label: 'Fade' }, { value: 'draw', label: 'Draw' }, { value: 'rise', label: 'Rise' }, { value: 'pop', label: 'Pop' }]
const LabelsSection: FC = () => {
  const list = useStore(s => s.project.annotations) ?? []
  const burn = useStore(s => s.project.labelsBurn ?? true)
  const pass = useStore(s => s.project.labelsPass ?? false)
  const selected = useStore(s => s.ui.selectedAnnotation)
  const status = useStore(s => s.ui.annotationStatus)
  const track = useStore(s => s.project.labelsTrack ?? false)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  return (
    <Section title="Labels & Outlines">
      <p className="hint">Right-click the view: <b>Add label here</b> or <b>Outline this building</b>. They stay pinned to the place as the camera moves, so they need no tracking in post.</p>
      {status !== '' && <p className="hint">{status.endsWith('…') && <><LiquidDrop size={12} /> </>}{status}</p>}
      {list.map(a => (
        <div key={a.id} className={`placed-life${selected === a.id ? ' focus' : ''}`} onMouseEnter={() => setUI({ selectedAnnotation: a.id })}>
          <div className="placed-head">
            <button className="icon" title={open[a.id] === false ? 'Expand' : 'Collapse'} onClick={() => setOpen(o => ({ ...o, [a.id]: o[a.id] === false }))}>{open[a.id] === false ? <ChevronRight size={14} /> : <ChevronDown size={14} />}</button>
            <span className="life-badge">{a.kind === 'box' ? <Box size={11} /> : <Tag size={11} />}</span>
            <div className="grow"><input aria-label="Label text" value={a.text} onChange={e => updateAnnotation(a.id, { text: e.target.value }, false)} /></div>
            <button className="icon" title={a.hidden === true ? 'Show' : 'Hide'} onClick={() => updateAnnotation(a.id, { hidden: a.hidden !== true })}>{a.hidden === true ? <EyeOff size={14} /> : <Eye size={14} />}</button>
            <button className="icon" title="Duplicate" onClick={() => duplicateAnnotation(a.id)}><Copy size={14} /></button>
            <button className="icon" title="Remove" onClick={() => removeAnnotation(a.id)}><Trash2 size={14} /></button>
          </div>
          {open[a.id] !== false && <>
          <Row label="Second line"><input aria-label="Second line" value={a.sub} placeholder="optional" onChange={e => updateAnnotation(a.id, { sub: e.target.value }, false)} /></Row>
          {a.kind === 'label' && <Row label="Look" hint="One click sets the style, size and colours"><div className="btnrow tight wrap">{LABEL_PRESETS.map(pr => <button key={pr.id} title={pr.hint} onClick={() => updateAnnotation(a.id, pr.look)}>{pr.name}</button>)}</div></Row>}
          <Row label="Style"><Select value={a.style} onChange={v => updateAnnotation(a.id, { style: v as AnnotationStyle })} options={STYLES} /></Row>
          <Row label="Move text" hint="Move the text away from its point (the leader follows), in parts of the frame height. Double-click to centre."><div className="btnrow tight grow2">
            <Slider value={a.offset?.[0] ?? 0} reset={0} min={-0.5} max={0.5} step={0.005} onChange={v => updateAnnotation(a.id, { offset: [v, a.offset?.[1] ?? 0] }, false)} format={v => `↔ ${Math.round(v * 100)}%`} />
            <Slider value={a.offset?.[1] ?? 0} reset={0} min={-0.5} max={0.5} step={0.005} onChange={v => updateAnnotation(a.id, { offset: [a.offset?.[0] ?? 0, v] }, false)} format={v => `↕ ${Math.round(v * 100)}%`} />
          </div></Row>
          <Row label="Text size"><Slider value={a.textSize ?? 1} reset={1} min={0.5} max={3} log step={0.01} onChange={v => updateAnnotation(a.id, { textSize: v }, false)} format={v => `${Math.round(v * 100)}%`} /></Row>
          <Row label="Text colours" hint="Text, and the box behind it (callout and pin styles)">
            <div className="btnrow tight">
              <input type="color" aria-label="Text colour" value={a.textColor ?? '#ffffff'} onChange={e => updateAnnotation(a.id, { textColor: e.target.value }, false)} />
              <input type="color" aria-label="Box colour" value={a.boxColor ?? '#0c0e12'} onChange={e => updateAnnotation(a.id, { boxColor: e.target.value }, false)} />
              {(a.textColor != null || a.boxColor != null) && <button onClick={() => updateAnnotation(a.id, { textColor: undefined, boxColor: undefined })}>Reset</button>}
            </div>
          </Row>
          {list.length > 1 && <Row label=" " hint="Give every label and outline this one's text style, size, colours, fade and outline look (house style)"><button onClick={() => { for (const b of list) if (b.id !== a.id) updateAnnotation(b.id, { style: a.style, fade: a.fade, anim: a.anim, textSize: a.textSize, textColor: a.textColor, boxColor: a.boxColor, ...(a.look != null && b.box != null ? { look: { ...a.look } } : {}) }) }}>Apply style to all</button></Row>}
          <Row label="Shown from">
            <div className="btnrow tight"><TimeField value={a.t0} empty="start" onChange={v => updateAnnotation(a.id, { t0: v })} /><button onClick={() => updateAnnotation(a.id, { t0: getState().ui.time })}>Playhead</button>{a.t0 != null && <button onClick={() => updateAnnotation(a.id, { t0: null })}>Clear</button>}</div>
          </Row>
          <Row label="Until">
            <div className="btnrow tight"><TimeField value={a.t1} empty="end" onChange={v => updateAnnotation(a.id, { t1: v })} /><button onClick={() => updateAnnotation(a.id, { t1: getState().ui.time })}>Playhead</button>{a.t1 != null && <button onClick={() => updateAnnotation(a.id, { t1: null })}>Clear</button>}</div>
          </Row>
          {a.box != null && <Row label="Outline" hint="Box: a box around the building's footprint. Main edges: the roof lines, setbacks and corners of the building's 3D model. Wireframe: all its sharp edges."><Segmented value={a.outline ?? 'box'} onChange={v => { if (v !== 'box' && a.box?.wire == null) void captureWireframe(a.id, v as 'wire' | 'simple'); else updateAnnotation(a.id, { outline: v as 'box' | 'wire' | 'simple' }) }} options={OUTLINES} /></Row>}
          {a.box != null && (a.outline === 'wire' || a.outline === 'simple') && <>
            <Row label="Edges" hint="Only edges where the model's faces meet at more than this angle. Lower shows more of the mesh."><Slider value={a.wireAngle ?? 25} min={0} max={80} step={1} onChange={v => updateAnnotation(a.id, { wireAngle: v }, false)} format={v => `> ${Math.round(v)}°`} /></Row>
            <Row label="Model" hint="Captured from the building's 3D model at full map detail (loaded for the capture, wherever the view is). Recapture if the map changed."><div className="btnrow tight"><span className="mono">{Math.round((a.box.wire?.seg.length ?? 0) / 7).toLocaleString()} edges</span><button onClick={() => void captureWireframe(a.id, a.outline === 'simple' ? 'simple' : 'wire')}>Recapture</button></div></Row>
          </>}
          {a.box != null && <OutlineLookRows a={a} />}
          {a.box != null && <Row label="Behind objects" hint="Hide the lines wherever something in the scene is in front of them (including the building itself), so the outline looks drawn into the space."><Toggle value={a.occlude ?? false} onChange={b => updateAnnotation(a.id, { occlude: b })} /></Row>}
          <Row label="Animation" hint="How it appears at 'Shown from' and, in reverse, leaves at 'Until'. Draw: the lines draw themselves and the text wipes in. Rise: the text slides up into place. Pop: it grows from its point."><Segmented value={a.anim ?? 'fade'} onChange={v => updateAnnotation(a.id, { anim: v as AnnotationAnim, ...(v !== 'fade' && (a.fade ?? 0.25) < 0.4 ? { fade: 0.6 } : {}) })} options={ANIMS} /></Row>
          <Row label="Length" hint="How long that takes, before 'Shown from' and after 'Until'. 0 cuts."><Slider value={a.fade ?? 0.25} reset={0.25} min={0} max={2} step={0.05} onChange={v => updateAnnotation(a.id, { fade: v }, false)} format={v => (v < 0.01 ? 'Cut' : `${v.toFixed(2)} s`)} /></Row>
          {a.box != null && (a.outline ?? 'box') === 'box' && <Row label="Box height"><Slider value={a.box.top - a.box.base} min={3} max={600} log onChange={v => updateAnnotation(a.id, { box: { ...a.box!, top: a.box!.base + v }, alt: a.box!.base + v }, false)} format={v => fmtHeight(v)} /></Row>}
          </>}
        </div>
      ))}
      <Row label="Burn into video" hint="Draw the labels into MP4, 8-bit PNG and JPEG renders. EXR and log renders get a separate transparent PNG pass instead, since their pixels are scene data."><Toggle value={burn} onChange={b => set(() => ({ labelsBurn: b }))} /></Row>
      <Row label="2D track data" hint="Also save where each label's point (and a box's corners) is in every frame, in pixels with the lens distortion applied: name.track.json and name.track.csv, to attach your own graphics in Nuke or After Effects"><Toggle value={track} onChange={b => set(() => ({ labelsTrack: b }))} /></Row>
      <Row label="Separate pass" hint="Also write the labels on their own, to composite in post: a transparent ProRes 4444 MOV with MOV export, transparent PNGs (name.labels.00000.png) with image sequences. Not with MP4."><Toggle value={pass} onChange={b => set(() => ({ labelsPass: b }))} /></Row>
    </Section>
  )
}

const PlacedLifeSection: FC = () => {
  const placed = useStore(s => s.project.placedLife) ?? []
  const placing = useStore(s => s.ui.placeLife)
  const movingId = useStore(s => s.ui.placeLifeId)
  const focus = useStore(s => s.ui.lifeFocus)
  const showMarkers = useStore(s => s.ui.showLifeMarkers ?? true)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const update = (id: number, patch: Partial<PlacedLife>): void => set(p => ({ placedLife: (p.placedLife ?? []).map(l => (l.id === id ? { ...l, ...patch } : l)) }))
  const remove = removePlacedLife
  const toggle = (kind: 'birds' | 'aircraft'): void => (placing === kind && movingId == null ? cancelPlacing() : startPlacing(kind))
  return (
    <Section title="Placed Birds & Aircraft" right={<button className={`icon${showMarkers ? ' on' : ''}`} title={showMarkers ? 'Hide markers in the view' : 'Show markers in the view'} onClick={() => setUI({ showLifeMarkers: !showMarkers })}>{showMarkers ? <Eye size={14} /> : <EyeOff size={14} />}</button>}>
      <div className="place-buttons">
        <button className={placing === 'birds' && movingId == null ? 'on' : ''} onClick={() => toggle('birds')}><Bird size={14} />{placing === 'birds' && movingId == null ? 'Click the view…' : 'Place flock'}</button>
        <button className={placing === 'aircraft' && movingId == null ? 'on' : ''} onClick={() => toggle('aircraft')}><Plane size={14} />{placing === 'aircraft' && movingId == null ? 'Click the view…' : 'Place aircraft'}</button>
      </div>
      {placed.map((l, i) => (
        <div key={l.id} className={`placed-life${focus === l.id ? ' focus' : ''}`} onMouseEnter={() => setUI({ lifeFocus: l.id })} onMouseLeave={() => setUI({ lifeFocus: null })} onContextMenu={e => placedLifeMenu(e, l.id)}>
          <div className="placed-head">
            <span className="life-badge">{i + 1}</span>
            <div className="grow"><Select value={l.type} onChange={v => update(l.id, { type: v, count: l.count == null ? undefined : Math.min(l.count, flockSizeRange(v).max) })}
              options={l.kind === 'birds' ? SPECIES.map(s => ({ value: s.id, label: s.name })) : AIRCRAFT_TYPES.map(a => ({ value: a.value, label: a.label }))} /></div>
            <button className={movingId === l.id ? 'icon on' : 'icon'} title="Move: click a new spot in the view" onClick={() => (movingId === l.id ? cancelPlacing() : startPlacing(l.kind, l.id))}><Move size={14} /></button>
            <button className="icon" title="Remove" onClick={() => remove(l.id)}><Trash2 size={14} /></button>
          </div>
          <Row label="Height">
            <Slider value={l.height} min={l.kind === 'birds' ? 2 : 30} max={l.kind === 'birds' ? 400 : 13000} log onChange={v => update(l.id, { height: v })} format={v => fmtHeight(v)} />
          </Row>
          {l.kind === 'birds' && (
            <Row label="Flock size">
              <Slider value={l.count ?? flockSizeRange(l.type).typical} reset={flockSizeRange(l.type).typical} min={1} max={flockSizeRange(l.type).max} log step={1} onChange={v => update(l.id, { count: Math.round(v) })} format={v => `${Math.round(v)} ${Math.round(v) === 1 ? 'bird' : 'birds'}`} />
            </Row>
          )}
          {l.kind === 'aircraft' && (
            <>
              <Row label="Heading">
                <Slider value={l.heading} min={0} max={359} step={1} onChange={v => update(l.id, { heading: v })} format={v => `${Math.round(v)}°`} />
              </Row>
              <Row label="Overhead at">
                <div className="btnrow tight"><span className="mono">{formatTime(l.t0)}</span><button onClick={() => update(l.id, { t0: getState().ui.time })}>Set to playhead</button></div>
              </Row>
            </>
          )}
        </div>
      ))}
    </Section>
  )
}

/** a year, taken over when it is typed in full (Enter or leaving the field), not digit by digit */
const YearField: FC<{ value: number; onChange: (v: number) => void }> = ({ value, onChange }) => (
  <input type="number" className="year" min={1900} max={2100} key={value} defaultValue={value}
    onBlur={e => {
      const v = Math.round(e.currentTarget.valueAsNumber)
      if (!Number.isFinite(v)) e.currentTarget.value = String(value)
      else if (v !== value) onChange(Math.min(2100, Math.max(1900, v)))
    }}
    onKeyDown={e => {
      if (e.key === 'Enter') e.currentTarget.blur()
      else if (e.key === 'Escape') { e.currentTarget.value = String(value); e.currentTarget.blur() }
    }} />
)

/** a time typed as m:ss.s or seconds; empty clears it */
const TimeField: FC<{ value: number | null; empty: string; onChange: (v: number | null) => void }> = ({ value, empty, onChange }) => {
  const [text, setText] = useState<string | null>(null)
  const commit = (): void => {
    if (text == null) return
    const t = text.trim()
    setText(null)
    if (t === '') { onChange(null); return }
    const m = /^(?:(\d+):)?(\d+(?:\.\d*)?)$/.exec(t)
    if (m != null) onChange((m[1] != null ? parseInt(m[1]) * 60 : 0) + parseFloat(m[2]))
  }
  return <input className="mono" style={{ width: 64 }} aria-label="Time" placeholder={empty} value={text ?? (value == null ? '' : formatTime(value))}
    onFocus={e => e.currentTarget.select()} onChange={e => setText(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setText(null) }} />
}

function formatTime(t: number): string {
  const m = Math.floor(t / 60), s = t - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

const SkyLifeSection: FC = () => {
  const species = useStore(s => s.project.birdSpecies)
  const contrails = useStore(s => s.project.contrails)
  const seed = useStore(s => s.project.trafficSeed)
  const set = useStore(s => s.set)
  return (
    <Section title="Birds & Air Traffic">
      <ParamRow id="birds" label="Birds" format={v => (v < 0.01 ? 'None' : `${Math.round(v * 100)}%`)} />
      <Row label="Species">
        <Select value={species} onChange={v => set(() => ({ birdSpecies: v }))} options={[{ value: 'auto', label: 'Mixed (by area)' }, ...SPECIES.map(s => ({ value: s.id, label: s.name }))]} />
      </Row>
      <ParamRow id="aircraft" label="Air traffic" format={v => (v < 0.01 ? 'None' : `${Math.round(v * 100)}%`)} />
      <ParamRow id="airSpeed" label="Sim speed" min={0.1} max={120} log step={0.1} format={v => (v <= 1.01 && v >= 0.99 ? 'Real time' : `${v.toFixed(v < 10 ? 1 : 0)}×`)} hint="Speeds up birds and aircraft for timelapses (keyframe it for speed ramps)." />
      <Row label="Contrails"><Toggle value={contrails} onChange={v => set(() => ({ contrails: v }))} /></Row>
      <Row label="Variation">
        <div className="btnrow tight"><span className="mono">#{seed}</span><button onClick={() => set(p => ({ trafficSeed: p.trafficSeed + 1 }))}>Reshuffle</button></div>
      </Row>
    </Section>
  )
}

// Every map/data provider seen this session (tile attributions change as the
// camera moves), so the credit covers the whole shot, not just this frame.
const seenCredits = new Set<string>()
function collectCredits(): string[] {
  const parts = [runtime.attribution, runtime.osmCredit].join(';').split(/[;·]/).map(t => t.trim()).filter(t => t !== '')
  for (const t of parts) seenCredits.add(t)
  return [...seenCredits]
}

/** Copy-and-paste attribution for end credits, shown when the burned-in credit is off. */
const CreditCopy: FC = () => {
  const [list, setList] = useState<string[]>(() => collectCredits())
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const id = window.setInterval(() => setList(collectCredits()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const text = list.length === 0 ? '' : `Map data: ${list.join('; ')}`
  return (
    <div className="credit-copy">
      <p className="hint">Map credit (required when the burned-in line is off):</p>
      <textarea readOnly rows={3} value={text === '' ? 'Credits appear once map tiles have loaded.' : text} onFocus={e => e.currentTarget.select()} style={{ width: '100%', resize: 'vertical', fontSize: 11 }} />
      <div className="btnrow">
        <button disabled={text === ''} onClick={() => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500) }) }}>{copied ? 'Copied' : 'Copy credits'}</button>
      </div>
    </div>
  )
}
