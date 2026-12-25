import { ArrivalTitle } from './ArrivalTitle'
import { LiquidDrop, LiquidFill, useLinger } from './Liquid'
import { fmtDistance, fmtHeight } from '../state/settings'
import type { FC } from 'react'
import { Raycaster, Vector2 } from 'three'

import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { getLens } from '../lib/lenses'
import { getBody } from '../lib/bodies'
import { dofLimits, fmtDist } from '../lib/optics'
import { formatShutter } from '../lib/exposure'
import { ecefToGeo } from '../lib/geo'
import { formatTimecode } from '../lib/timeline'
import { useRuntime } from './RightPanel'
import { useUi } from './live'
import { getRig } from '../sim/rigs'
import { placeSplatAt } from './LeftPanel'
import { lifePointerDown } from './lifePlacement'
import { LifeMarkers } from './LifeMarkers'
import { groundStatus } from '../render/GroundTraffic'
import { viewNdc } from '../render/AnnotationLayer'

const raycaster = new Raycaster()

// Alt+click picks the subject (target) on the terrain/buildings.
// Ctrl+click focuses the lens on the clicked point (manual focus).
// With the focus tool on (F), a plain click focuses: in AF it moves the AF
// point (tap-to-focus, AF keeps tracking that spot), otherwise it pulls focus
// to the clicked distance.
export function pickSubject(e: React.PointerEvent<HTMLDivElement>): void {
  if ((e.target as Element).closest?.('.coverage-note') != null) return // a card over the picture, not the picture
  const st0 = getState()
  if (st0.ui.placeSplat && e.button === 0 && runtime.tiles != null) {
    const rect = e.currentTarget.getBoundingClientRect()
    raycaster.setFromCamera(viewNdc(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1), runtime.camera ?? runtime.rig!)
    const hit = raycaster.intersectObject(runtime.tiles.group, true)[0]
    e.stopPropagation(); e.preventDefault()
    runtime.ignoreClickUntil = performance.now() + 800
    if (hit != null) placeSplatAt(hit.point)
    return
  }
  if (lifePointerDown(e)) return
  const tool = st0.ui.focusPick && e.button === 0 && !e.altKey && !e.ctrlKey
  if ((!e.altKey && !e.ctrlKey && !tool) || runtime.rig == null) return
  const rect = e.currentTarget.getBoundingClientRect()
  // the AF point is kept in frame coordinates; picks go through the lens
  const fr = new Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1)
  const ndc = viewNdc(fr.x, fr.y)
  if (tool && st0.project.focusMode === 'auto') {
    e.stopPropagation(); e.preventDefault()
    st0.set(() => ({ afPoint: [Math.max(-0.95, Math.min(0.95, fr.x)), Math.max(-0.95, Math.min(0.95, fr.y))] }), false)
    st0.setUI({ status: 'AF point moved — autofocus now tracks that spot' })
    return
  }
  if ((e.ctrlKey && !e.altKey) || tool) {
    // focus on whatever is drawn under the cursor (birds, aircraft, cars,
    // splats as well as the tiles), falling back to a tile raycast
    let d = runtime.pickDistance(ndc.x, ndc.y)
    if (d == null && runtime.tiles != null) {
      raycaster.setFromCamera(ndc, runtime.camera ?? runtime.rig)
      d = raycaster.intersectObject(runtime.tiles.group, true)[0]?.distance ?? null
    }
    if (d == null || !Number.isFinite(d)) { if (tool) e.stopPropagation(); return }
    e.stopPropagation()
    if (tool) e.preventDefault()
    const st = getState()
    if (st.project.focusMode !== 'manual') st.set(() => ({ focusMode: 'manual' }), false)
    st.setValue('focus', d)
    st.setUI({ status: `Focused at ${fmtDistance(d)}` })
    return
  }
  if (runtime.tiles == null) return
  raycaster.setFromCamera(ndc, runtime.camera ?? runtime.rig)
  const hit = raycaster.intersectObject(runtime.tiles.group, true)[0]
  if (hit == null) return
  e.stopPropagation()
  const g = ecefToGeo(hit.point)
  const st = getState()
  st.set(p => ({ subject: { lon: g.lon, lat: g.lat, alt: g.alt }, values: { ...p.values, tLon: g.lon, tLat: g.lat, tAlt: g.alt } }))
  st.setUI({ status: `Subject set · ${fmtHeight(g.alt)}` })
}

const Clock: FC<{ fps: number }> = ({ fps }) => <span>{formatTimecode(useStore(s => s.ui.time), fps)}</span>

export const Hud: FC = () => {
  const rt = useRuntime()
  const p = useStore(s => s.project)
  const ui = useUi()
  const lens = getLens(p.lensId, p.customLenses)
  const ex = rt.exposure
  const body = getBody(p.bodyId)
  const dof = dofLimits(rt.focalEff, ex?.N ?? p.values.tstop, rt.autoFocus, body.sensorWidth, body.sensorHeight)
  const af = p.afPoint ?? [0, 0]
  const needsKey = (p.source.type === 'google' && p.source.googleKey === '') || (p.source.type === 'ion' && p.source.ionToken === '') || (p.source.type === 'url' && p.source.url === '')
  return (
    <div className="hud">
      <div className="hud-tl">
        <span className={`tally${ui.playing || ui.exporting ? ' live' : ''}`}><i />{ui.playing ? 'PLAY' : ui.exporting ? 'REC' : 'STBY'}</span>
        <Clock fps={p.fps} />
        <span>{p.fps} fps</span>
      </div>
      <div className="hud-tr">
        <span>{lens.name}</span>
        <span>{rt.focalEff.toFixed(1)}mm</span>
        {ex != null && <><span>T{ex.N.toFixed(1)}</span><span>{formatShutter(ex.t)}</span><span>ISO {Math.round(ex.iso)}</span>{ex.nd > 0 && <span>ND{ex.nd.toFixed(1)}</span>}</>}
        <span>{p.wbAuto ? 'AWB' : `${Math.round(rt.values.kelvin ?? 5600)}K`}</span>
        {p.monitor === 'log' && <span className="log-badge">LOG</span>}
      </div>
      {/* one row, so a long map credit wraps instead of running under the readout */}
      <div className="hud-bottom">
      <div className="hud-bl">
        <span>ALT {fmtHeight(rt.values.alt ?? 0)}</span>
        <span>AGL {fmtHeight(rt.agl)}</span>
        <span className={ui.focusPick ? 'focus-on' : ''}>{p.focusMode === 'auto' ? 'AF' : p.focusMode === 'target' ? 'TRK' : p.focusMode === 'manual' ? 'MF' : '∞'} {fmtDist(rt.autoFocus)}</span>
        <span title="Depth of field: everything between these distances is acceptably sharp">DOF {fmtDist(dof.near)}–{fmtDist(dof.far)}</span>
        <span>SUN {rt.sunElevation.toFixed(0)}°</span>
        {ui.viewMode !== 'orbit' && <span className="pilot">FPV · {getRig(p.rigId).name}{(p.flySpeed ?? 1) !== 1 ? ` · ×${(p.flySpeed ?? 1).toFixed((p.flySpeed ?? 1) < 1 ? 2 : 1)} speed` : ''}</span>}
        {ui.recording && <span className="autokey tally live"><i />REC FLIGHT</span>}
        {ui.autoKey && <span className="autokey">AUTO-KEY</span>}
      </div>
      {(rt.attribution !== '' || rt.osmCredit !== '') && <div className="hud-attr">{[rt.attribution, rt.osmCredit].filter(s => s !== '').join(' · ')}</div>}
      </div>
      {ui.viewMode !== 'orbit' && !ui.pointerLocked && !ui.playing && <div className="hud-fly-hint">Click to fly · Esc to release</div>}
      {ui.viewMode === 'fpv' && <div className="hud-reticle" />}
      <ArrivalTitle />
      {p.focusMode === 'auto' && !ui.playing && !ui.exporting && <div className={`af-box${ui.focusPick ? ' live' : ''}`} style={{ left: `${(af[0] * 0.5 + 0.5) * 100}%`, top: `${(0.5 - af[1] * 0.5) * 100}%` }} />}
      {!ui.exporting && <LifeMarkers />}
      {ui.placeLife != null && <div className="focus-tool-hint">{ui.placeLifeId != null ? 'Moving' : 'Placing'} {ui.placeLife === 'birds' ? 'a flock' : 'an aircraft'}{ui.placeLifeId == null ? ' · Shift-click to place more' : ''} · Esc to cancel</div>}
      {ui.placeSplat && <div className="focus-tool-hint">Click the map to place the splat · Esc to cancel</div>}
      {ui.focusPick && !ui.placeSplat && <div className="focus-tool-hint">Focus tool · click to {p.focusMode === 'auto' ? 'move the AF point' : 'pull focus to a point'} · F or Esc to exit</div>}
      {p.showGuides === 'thirds' && <div className="guide thirds" />}
      {p.showGuides === 'center' && <div className="guide center" />}
      {p.showGuides === 'safe' && <div className="guide safe"><div /></div>}
      {!needsKey && !ui.exporting && (
        <div className="hud-loads">
          <TilesLoad pending={ui.tilesPending} peak={ui.tilesPeak} />
          <GroundLoad />
          <GlassLoad />
        </div>
      )}
      {needsKey && (
        <div className="hud-empty">
          <h2>Connect a world source</h2>
          <p>Paste a Google Maps Platform key (Map Tiles API enabled) in <b>Source</b> on the left to stream photorealistic 3D cities and terrain — or load your own 3D Tiles or Gaussian splat.</p>
          <button className="primary" onClick={() => getState().setUI({ leftTab: 'source' })}>Open Source panel</button>
        </div>
      )}
    </div>
  )
}

/** Walls whose windows the window model hasn't found yet (they have an even sheen until then). */
const GlassLoad: FC = () => {
  const s = (window as unknown as { __dclGlass?: { ready: boolean; stats: { looks: number; waiting: number } } }).__dclGlass
  const { looks, waiting } = s?.ready === true ? s.stats : { looks: 0, waiting: 0 }
  return <LoadChip load={waiting < 3 ? null : {
    title: 'Reflections sharpen into separate windows wall by wall, once the map there is sharp.',
    label: 'Finding windows', value: looks / (looks + waiting), detail: `${waiting} walls left` }} />
}

interface Load { label: string; detail: string; title: string; /** 0..1, null = no telling */ value: number | null; err?: boolean }

/** One notice over the picture. It fills with liquid as the loading goes on, and drains away when it's done. */
const LoadChip: FC<{ load: Load | null }> = ({ load }) => {
  const [l, out] = useLinger(load)
  if (l == null) return null
  return (
    <div className={`hud-load${l.err === true ? ' err' : ''}${out ? ' out' : ''}`} title={l.title}>
      {l.err !== true && <LiquidFill value={out ? 1 : l.value} />}
      {l.err !== true && <LiquidDrop />}
      <span className="lbl">{l.label}</span>
      <span className="pct">{out && l.err !== true ? 'done' : l.detail}</span>
    </div>
  )
}

/** Status chip while 3D tiles stream in: the view is coarse until it's gone. */
const TilesLoad: FC<{ pending: number; peak: number }> = ({ pending, peak }) => {
  return <LoadChip load={pending <= 0 ? null : {
    title: 'Map detail is still streaming in. The view sharpens as tiles arrive.',
    label: 'Loading 3D tiles', value: peak > 0 ? 1 - pending / peak : 0, detail: `${pending.toLocaleString()} left` }} />
}

/**
 * Status chip for the OpenStreetMap layer that drives traffic and city lights:
 * fetching an area can take up to a minute on the free servers, and road heights
 * are then sampled from the tiles over a few seconds. Without this the scene just
 * looks empty or dark for a while.
 */
const GroundLoad: FC = () => {
  const g = groundStatus
  const hFrac = g.hTotal > 0 ? g.hDone / g.hTotal : 1
  let label = '', detail = '', frac: number | null = null, err = false
  if (g.state === 'error') {
    label = 'Roads & city lights unavailable'
    const why = g.errorKind === 'busy' ? 'OpenStreetMap servers overloaded' : g.errorKind === 'rate' ? 'OpenStreetMap rate limit' : g.errorKind === 'offline' ? 'no connection to OpenStreetMap' : 'OpenStreetMap request failed'
    const mins = g.retryAt != null ? Math.max(0, Math.ceil((g.retryAt - Date.now()) / 60000)) : 1
    detail = `${why} · retrying ${mins <= 1 ? 'within a minute' : `in ${mins} min`}`
    err = true
  }
  else if (g.state === 'loading') { label = 'Loading roads & city lights'; detail = 'OpenStreetMap · up to a minute' }
  else if (g.pending) { label = 'New area · roads & city lights'; detail = 'fetching shortly' }
  else if (g.state === 'ready' && hFrac < 0.97 && g.hDone === 0) { label = 'Roads loaded'; detail = runtime.groundTraffic ? 'waiting for 3D tiles to place traffic' : 'waiting for 3D tiles to place the street lights' }
  // the last few road points can stay unmeasured for a long time (a gap under a
  // bridge, a tile that never refines): from 99.5% on there is nothing left to watch,
  // and the chip sat at "100%" for good
  else if (g.state === 'ready' && g.hDone < g.hTotal && hFrac < 0.995) { label = runtime.groundTraffic ? 'Placing traffic on the roads' : 'Placing the street lights'; frac = hFrac }
  else if (g.state === 'ready' && g.refining === true) { label = runtime.groundTraffic ? 'Settling traffic' : 'Settling the street lights'; detail = 'finer 3D tiles arrived · road heights updating' }
  return <LoadChip load={label === '' ? null : { title: g.message, label, value: frac, detail: frac != null ? `${(frac * 100).toFixed(0)}%` : detail, err }} />
}
