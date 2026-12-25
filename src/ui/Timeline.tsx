// Keyframe editor: transport, ruler, dopesheet of every animated parameter
// (grouped), and a curve view for the selected parameter. Keys can be
// selected (click / shift / marquee), dragged in time (and value in curve
// view), retimed, deleted, and their interpolation changed.

import { ChevronDown, ChevronLeft, ChevronRight, Circle, Diamond, Pause, Play, Repeat, SkipBack, SkipForward, StepBack, StepForward, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FC } from 'react'

import { beginGesture, getState, useStore } from '../state/store'
import { PARAMS, PARAM_MAP, dragHandle, evaluateTrack, formatTimecode, joinHandles, segmentHandles, type Interp, type Keyframe } from '../lib/timeline'
import { cameraKeyTimes, jumpToKey, keyCameraPose } from './RightPanel'
import { runtime } from '../state/runtime'
import { FlightPath } from './FlightPath'
import { useLive, useUi } from './live'
import { copyKeys, keyMenu, laneMenu, pasteKeys, trackMenu } from './menus'

const NO_KEYS: Keyframe[] = []
const LABEL_W = 170
const ROW_H = 22
const INTERPS: { value: Interp; label: string }[] = [
  { value: 'smooth', label: 'Smooth' }, { value: 'linear', label: 'Linear' }, { value: 'ease', label: 'Ease In/Out' },
  { value: 'easeIn', label: 'Ease In' }, { value: 'easeOut', label: 'Ease Out' }, { value: 'hold', label: 'Hold' },
  { value: 'bezier', label: 'Curve Handles' },
]

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(600)
  useEffect(() => {
    const el = ref.current
    if (el == null) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return w
}

/** a mark at the playhead */
const Head: FC<{ className: string; x: (t: number) => number }> = ({ className, x }) => <i className={className} style={{ left: x(useStore(s => s.ui.time)) }} />

const Clock: FC<{ fps: number; duration: number }> = ({ fps, duration }) => <span className="tc">{formatTimecode(useStore(s => s.ui.time), fps)} / {formatTimecode(duration, fps)}</span>

const KeyCamera: FC = () => {
  const onCamKey = useStore(s => cameraKeyTimes().some(k => Math.abs(k - s.ui.time) < 0.55 / s.project.fps))
  const off = useLive(() => runtime.poseOffKey) && onCamKey
  return <button className={`keycam${onCamKey ? ' update' : ''}${off ? ' pending' : ''}`} onClick={keyCameraPose} title={onCamKey ? 'Overwrite the camera key at the playhead with the current view (K)' : 'Key camera pose at playhead (K)'}><Diamond size={11} fill="currentColor" /><span>{onCamKey ? 'Update' : 'Key'}<span className="lbl-long">{onCamKey ? ' Key' : ' Camera'}</span></span>{off && <i className="pending-dot" aria-label="view differs from key" />}</button>
}

const Ruler: FC<{ width: number; duration: number; x: (t: number) => number; onScrub: (t: number, free: boolean) => void }> = ({ width, duration, x, onScrub }) => {
  const step = duration > 60 ? 10 : duration > 20 ? 5 : duration > 8 ? 1 : 0.5
  const ticks: number[] = []
  for (let t = 0; t <= duration + 1e-6; t += step) ticks.push(t)
  const scrub = (e: React.PointerEvent): void => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag(e)
  }
  const drag = (e: React.PointerEvent): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    onScrub(Math.max(0, Math.min(duration, (e.clientX - rect.left) / rect.width * duration)), e.shiftKey)
  }
  return (
    <div className="ruler" style={{ width }} onPointerDown={scrub}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) drag(e) }}>
      {ticks.map(t => <span key={t} style={{ left: x(t) }}>{t.toFixed(step < 1 ? 1 : 0)}s</span>)}
      <Head className="ruler-head" x={x} />
    </div>
  )
}

const CurveView: FC<{ param: string; width: number; height: number; x: (t: number) => number; tFromX: (px: number) => number }> = ({ param, width, height, x, tFromX }) => {
  const keys = useStore(s => s.project.tracks[param]) ?? NO_KEYS
  const duration = useStore(s => s.project.duration)
  const selected = useStore(s => s.ui.selectedKeys)
  const def = PARAM_MAP[param]
  const angle = def?.angle === true
  const frozen = useRef<{ lo: number; hi: number } | null>(null) // the scale stays put while a handle is dragged
  const { lo, hi } = useMemo(() => {
    if (frozen.current != null) return frozen.current
    const vals: number[] = []
    keys.forEach((k, i) => { if (k.interp !== 'bezier' || i === keys.length - 1) return; const h = segmentHandles(keys, i, angle); vals.push(k.v + h.ho[1], (evaluateTrack(keys, keys[i + 1].t - 1e-7, angle) ?? 0) + h.hi[1]) })
    for (let i = 0; i <= 200; i++) vals.push(evaluateTrack(keys, (i / 200) * duration, def?.angle === true) ?? 0)
    keys.forEach(k => vals.push(k.v))
    let lo = Math.min(...vals), hi = Math.max(...vals)
    if (hi - lo < 1e-9) { lo -= 1; hi += 1 }
    const pad = (hi - lo) * 0.12
    return { lo: lo - pad, hi: hi + pad }
  }, [keys, duration, angle])
  const y = (v: number): number => height - ((v - lo) / (hi - lo)) * height
  const path = useMemo(() => {
    let d = ''
    for (let i = 0; i <= width; i += 2) {
      const t = tFromX(i)
      const v = evaluateTrack(keys, t, def?.angle === true) ?? 0
      d += `${i === 0 ? 'M' : 'L'}${i},${y(v).toFixed(1)}`
    }
    return d
  }, [keys, width, lo, hi]) // eslint-disable-line react-hooks/exhaustive-deps

  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)

  const dragKey = (e: React.PointerEvent, k: Keyframe): void => {
    e.stopPropagation()
    const st = getState()
    const ref = `${param}:${k.id}`
    let sel = st.ui.selectedKeys
    if (e.shiftKey) sel = sel.includes(ref) ? sel.filter(r => r !== ref) : [...sel, ref]
    else if (!sel.includes(ref)) sel = [ref]
    st.setUI({ selectedKeys: sel, selectedParam: param })
    if (!sel.includes(ref)) return
    beginGesture() // one undo step for the whole drag
    const tracks = st.project.tracks
    const orig = sel.map(r => { const [p, id] = r.split(':'); const kk = tracks[p]?.find(q => q.id === id); return kk != null ? { p, id, t: kk.t, v: kk.v } : null }).filter(o => o != null)
    const sx = e.clientX, sy = e.clientY
    const move = (ev: PointerEvent): void => {
      const fps = getState().project.fps
      const dt = ev.altKey ? 0 : Math.round((tFromX(ev.clientX - sx) - tFromX(0)) * fps) / fps
      const dv = ev.shiftKey ? 0 : -((ev.clientY - sy) / height) * (hi - lo)
      orig.forEach(o => getState().setKey(o.p, o.id, { t: Math.max(0, o.t + dt), ...(o.p === param ? { v: o.v + dv } : {}) }))
    }
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // the handles of the selected keys; hold segments have none
  const handles = keys.flatMap((k, i) => {
    if (!selected.includes(`${param}:${k.id}`)) return []
    const out: { k: Keyframe; side: 'hi' | 'ho'; dt: number; hx: number; hy: number }[] = []
    for (const side of ['hi', 'ho'] as const) {
      const a = side === 'ho' ? i : i - 1
      if (a < 0 || a >= keys.length - 1 || keys[a].interp === 'hold') continue
      const [reach, dv] = segmentHandles(keys, a, angle)[side], dt = (side === 'ho' ? 1 : -1) * (keys[a + 1].t - keys[a].t)
      out.push({ k, side, dt, hx: x(k.t + reach * dt), hy: y(k.v + dv) })
    }
    return out
  })
  const setTrack = (fn: (k: Keyframe[]) => Keyframe[], undo = false): void => getState().set(p => ({ tracks: { ...p.tracks, [param]: fn(p.tracks[param] ?? []) } }), undo)
  const dragCurve = (e: React.PointerEvent, h: (typeof handles)[number]): void => {
    e.stopPropagation()
    if (e.button !== 0) return
    const sx = e.clientX, sy = e.clientY
    let started = false
    const move = (ev: PointerEvent): void => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy
      if (!started && Math.hypot(dx, dy) < 2) return
      if (!started) { started = true; frozen.current = { lo, hi }; getState().set(() => ({}), true) }
      const px = h.hx + (ev.shiftKey ? 0 : dx), py = h.hy + dy
      const to: [number, number] = [(tFromX(px) - h.k.t) / h.dt, hi - py / height * (hi - lo) - h.k.v]
      setTrack(ks => dragHandle(ks, h.k.id, h.side, to, angle, ev.altKey))
    }
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); if (started) { frozen.current = null; setTrack(ks => [...ks]) } }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const startBox = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const x0 = e.clientX - rect.left, y0 = e.clientY - rect.top
    const additive = e.shiftKey
    setBox({ x0, y0, x1: x0, y1: y0 })
    const move = (ev: PointerEvent): void => setBox({ x0, y0, x1: ev.clientX - rect.left, y1: ev.clientY - rect.top })
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up)
      setBox(null)
      const x1 = ev.clientX - rect.left, y1 = ev.clientY - rect.top
      const st = getState()
      if (Math.abs(x1 - x0) < 3 && Math.abs(y1 - y0) < 3) { if (!additive) st.setUI({ selectedKeys: [] }); return }
      const [ax, bx, ay, by] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)]
      const hit = keys.filter(k => { const kx = x(k.t), ky = y(k.v); return kx >= ax && kx <= bx && ky >= ay && ky <= by }).map(k => `${param}:${k.id}`)
      st.setUI({ selectedKeys: additive ? [...new Set([...st.ui.selectedKeys, ...hit])] : hit })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <svg className="curves" width={width} height={height} onPointerDown={startBox}
      onContextMenu={e => { if ((e.target as Element).closest('.ckey') == null) laneMenu(e, tFromX(e.clientX - e.currentTarget.getBoundingClientRect().left), param) }}>
      {[0.25, 0.5, 0.75].map(f => <line key={f} x1={0} x2={width} y1={height * f} y2={height * f} className="grid" />)}
      <text x={4} y={12} className="axis">{hi.toFixed(2)}{def?.unit}</text>
      <text x={4} y={height - 4} className="axis">{lo.toFixed(2)}{def?.unit}</text>
      <path d={path} stroke={def?.color ?? '#fff'} fill="none" strokeWidth={1.6} />
      {handles.map(h => (
        <g key={h.k.id + h.side} className={`chandle${h.k.corner === true ? ' corner' : ''}`}>
          <line x1={x(h.k.t)} y1={y(h.k.v)} x2={h.hx} y2={h.hy} />
          <circle cx={h.hx} cy={h.hy} r={9} className="hit" onPointerDown={e => dragCurve(e, h)} onDoubleClick={() => setTrack(ks => joinHandles(ks, h.k.id, h.side), true)}>
            <title>{`Drag to shape the curve (Shift: up and down only, Alt: turn this side alone)${h.k.corner === true ? ' · double-click: both sides in line again' : ''}`}</title>
          </circle>
          <circle cx={h.hx} cy={h.hy} r={3.5} className="dot" />
        </g>
      ))}
      {keys.map(k => (
        <rect
          key={k.id} x={x(k.t) - 5} y={y(k.v) - 5} width={10} height={10} transform={`rotate(45 ${x(k.t)} ${y(k.v)})`}
          className={`ckey ${selected.includes(`${param}:${k.id}`) ? 'sel' : ''}`} onPointerDown={e => dragKey(e, k)}
          onContextMenu={e => keyMenu(e, [`${param}:${k.id}`], { param })}
        />
      ))}
      {box != null && <rect className="cmarquee" x={Math.min(box.x0, box.x1)} y={Math.min(box.y0, box.y1)} width={Math.abs(box.x1 - box.x0)} height={Math.abs(box.y1 - box.y0)} />}
    </svg>
  )
}

export const Timeline: FC = () => {
  const tracks = useStore(s => s.project.tracks)
  const duration = useStore(s => s.project.duration)
  const fps = useStore(s => s.project.fps)
  const ui = useUi()
  const setUI = useStore(s => s.setUI)
  const areaRef = useRef<HTMLDivElement>(null)
  const width = Math.max(200, useWidth(areaRef) - LABEL_W - 16)
  const x = (t: number): number => (t / duration) * width
  const tFromX = (px: number): number => (px / width) * duration
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)

  const animated = PARAMS.filter(p => (tracks[p.id]?.length ?? 0) > 0)
  const groups = [...new Set(animated.map(p => p.group))]
  const selectedRef = ui.selectedKeys[0]
  const selectedKey = selectedRef != null ? tracks[selectedRef.split(':')[0]]?.find(k => k.id === selectedRef.split(':')[1]) : undefined

  // Ctrl+C / Ctrl+V copy and paste keys (paste lands at the playhead)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.target instanceof HTMLElement && e.target.closest('input,textarea,select,[contenteditable]') != null) return
      if (document.querySelector('[aria-modal="true"], .ctx-menu') != null) return
      const k = e.key.toLowerCase()
      if (k === 'c' && getState().ui.selectedKeys.length > 0) { e.preventDefault(); copyKeys() }
      else if (k === 'v') { e.preventDefault(); pasteKeys() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // scrubbing snaps to keys within ~6 px (hold Shift to scrub freely)
  const scrub = (t: number, free: boolean): void => {
    let time = t
    if (!free) {
      const snap = (6 / Math.max(1, width)) * duration
      let closest = snap
      time = Math.min(duration, Math.round(t * fps) / fps)
      for (const list of Object.values(tracks)) for (const k of list) {
        const d = Math.abs(k.t - t)
        if (d < closest && k.t <= duration) { closest = d; time = k.t }
      }
    }
    setUI({ time, playing: false })
  }

  const eps = 0.5 / fps
  /** every key (as "param:id") on the given params at moment t */
  const keysAt = (params: string[], t: number): string[] =>
    params.flatMap(pid => (tracks[pid] ?? []).filter(k => Math.abs(k.t - t) < eps).map(k => `${pid}:${k.id}`))
  const timesOf = (params: string[]): number[] => {
    const ts: number[] = []
    params.forEach(pid => tracks[pid]?.forEach(k => { if (!ts.some(q => Math.abs(q - k.t) < eps)) ts.push(k.t) }))
    return ts
  }

  /** select `refs` (Blender rules: shift toggles, click on an unselected item replaces) then drag them in time */
  const grab = (e: React.PointerEvent, refs: string[], param?: string): void => {
    e.stopPropagation()
    if (e.button !== 0 || refs.length === 0) return
    const st = getState()
    let sel = st.ui.selectedKeys
    const all = refs.every(r => sel.includes(r))
    if (e.shiftKey) sel = all ? sel.filter(r => !refs.includes(r)) : [...new Set([...sel, ...refs])]
    else if (!all) sel = refs
    st.setUI({ selectedKeys: sel, ...(param != null ? { selectedParam: param } : {}) })
    if (e.shiftKey) return
    st.set(() => ({}), true) // one undo step for the whole drag
    const sx = e.clientX
    const times = sel.flatMap(ref => {
      const [id, key] = ref.split(':')
      return tracks[id]?.find(item => item.id === key)?.t ?? []
    })
    const lo = times.length ? -Math.min(...times) : 0
    const hi = times.length ? Math.max(0, duration - Math.max(...times)) : 0
    let applied = 0
    const move = (ev: PointerEvent): void => {
      const dt = Math.max(lo, Math.min(hi, Math.round(tFromX(ev.clientX - sx) * fps) / fps))
      if (dt !== applied) {
        getState().moveKeys(getState().ui.selectedKeys, dt - applied)
        applied = dt
      }
    }
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const sumClass = (refs: string[]): string => {
    const n = refs.filter(r => ui.selectedKeys.includes(r)).length
    return n === 0 ? '' : n === refs.length ? 'sel' : 'part'
  }

  // rows (for marquee hit-testing): y offsets inside .tracks content
  const rows: { params: string[]; y: number }[] = []
  let yAcc = 0
  if (animated.length > 0) { rows.push({ params: animated.map(p => p.id), y: 0 }); yAcc += ROW_H }
  groups.forEach(g => {
    const gp = animated.filter(p => p.group === g)
    rows.push({ params: gp.map(p => p.id), y: yAcc }); yAcc += ROW_H
    if (collapsed[g] !== true) gp.forEach(p => { rows.push({ params: [p.id], y: yAcc }); yAcc += ROW_H })
  })

  const tracksRef = useRef<HTMLDivElement>(null)
  const startMarquee = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const el = tracksRef.current
    if (el == null) return
    const target = e.target as HTMLElement
    if (target.closest('.label, .key, .sum, button') != null) return
    e.preventDefault()
    const at = (ev: { clientX: number; clientY: number }): { x: number; y: number } => {
      const r = el.getBoundingClientRect()
      return { x: ev.clientX - r.left, y: ev.clientY - r.top + el.scrollTop }
    }
    const p0 = at(e)
    const additive = e.shiftKey
    setMarquee({ x0: p0.x, y0: p0.y, x1: p0.x, y1: p0.y })
    const move = (ev: PointerEvent): void => { const p = at(ev); setMarquee({ x0: p0.x, y0: p0.y, x1: p.x, y1: p.y }) }
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setMarquee(null)
      const p1 = at(ev)
      const st = getState()
      if (Math.abs(p1.x - p0.x) < 3 && Math.abs(p1.y - p0.y) < 3) { if (!additive) st.setUI({ selectedKeys: [] }); return }
      // lanes start after the label column
      const [ax, bx] = [Math.min(p0.x, p1.x) - LABEL_W, Math.max(p0.x, p1.x) - LABEL_W]
      const [ay, by] = [Math.min(p0.y, p1.y), Math.max(p0.y, p1.y)]
      const sel = new Set<string>()
      rows.forEach(r => {
        if (r.y + ROW_H < ay || r.y > by) return
        r.params.forEach(pid => tracks[pid]?.forEach(k => { const kx = x(k.t); if (kx >= ax - 6 && kx <= bx + 6) sel.add(`${pid}:${k.id}`) }))
      })
      st.setUI({ selectedKeys: additive ? [...new Set([...st.ui.selectedKeys, ...sel])] : [...sel] })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const setInterp = (interp: Interp): void => {
    const st = getState()
    st.patchKeys(st.ui.selectedKeys, { interp })
  }

  const laneAt = (e: React.MouseEvent<HTMLElement>, param?: string): void => {
    if (e.target !== e.currentTarget && (e.target as HTMLElement).classList.contains('seg') === false) return
    const r = e.currentTarget.getBoundingClientRect()
    laneMenu(e, Math.max(0, Math.min(duration, tFromX(e.clientX - r.left))), param)
  }

  const curveParam = ui.selectedParam != null && tracks[ui.selectedParam] != null ? ui.selectedParam : animated[0]?.id

  return (
    <div className="timeline" ref={areaRef}>
      <div className="transport">
        <button onClick={() => setUI({ time: 0 })} title="Start (Home)" aria-label="Start"><SkipBack size={14} /></button>
        <button onClick={() => setUI({ time: Math.max(0, getState().ui.time - 1 / fps), playing: false })} title="Prev frame (,)" aria-label="Previous frame"><StepBack size={14} /></button>
        <button className="play" onClick={() => setUI({ playing: !ui.playing })} title="Play/Pause (Space)" aria-label={ui.playing ? 'Pause' : 'Play'}>{ui.playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}</button>
        <button onClick={() => setUI({ time: Math.min(duration, getState().ui.time + 1 / fps), playing: false })} title="Next frame (.)" aria-label="Next frame"><StepForward size={14} /></button>
        <button onClick={() => setUI({ time: duration })} title="End" aria-label="End"><SkipForward size={14} /></button>
        <button className={ui.loop ? 'on' : ''} onClick={() => setUI({ loop: !ui.loop })} title="Loop" aria-label="Loop"><Repeat size={14} /></button>
        <Clock fps={fps} duration={duration} />
        <span className="sep" />
        <button onClick={() => jumpToKey(-1)} title="Previous camera key (↓)" aria-label="Previous camera key"><ChevronLeft size={14} /><Diamond size={10} /></button>
        <KeyCamera />
        <button onClick={() => jumpToKey(1)} title="Next camera key (↑)" aria-label="Next camera key"><Diamond size={10} /><ChevronRight size={14} /></button>
        <button className={ui.autoKey ? 'on rec' : ''} onClick={() => setUI({ autoKey: !ui.autoKey })} title="Auto-key: record changes at the playhead"><Circle size={9} fill="currentColor" /> <span>Auto<span className="lbl-long">-key</span></span></button>
        <span className="sep" />
        <button className={ui.timelineView === 'dopesheet' ? 'on' : ''} onClick={() => setUI({ timelineView: 'dopesheet' })}>Dopesheet</button>
        <button className={ui.timelineView === 'curves' ? 'on' : ''} onClick={() => setUI({ timelineView: 'curves' })}>Curves</button>
        <button className={ui.timelineView === 'path' ? 'on' : ''} onClick={() => setUI({ timelineView: 'path' })}><span>Flight<span className="lbl-long">&nbsp;Path</span></span></button>
        <div className="spacer" />
        {ui.selectedKeys.length > 0 && (
          <>
            <span className="muted">{ui.selectedKeys.length} key{ui.selectedKeys.length > 1 ? 's' : ''}</span>
            <select value={selectedKey?.interp ?? 'smooth'} onChange={e => setInterp(e.target.value as Interp)}>
              {INTERPS.map(i => <option key={i.value} value={i.value}>{i.label}</option>)}
            </select>
            {selectedKey != null && ui.selectedKeys.length === 1 && (
              <input
                className="keyval" type="number" step="any" value={Number(selectedKey.v.toFixed(6))}
                onChange={e => { const [p, id] = selectedRef!.split(':'); getState().setKey(p, id, { v: parseFloat(e.target.value) || 0 }) }}
              />
            )}
            <button className="danger" onClick={() => getState().removeKeys(ui.selectedKeys)}>Delete</button>
          </>
        )}
      </div>
      <div className="tl-body">
        <div className="tl-head" style={{ width: LABEL_W }} />
        <Ruler width={width} duration={duration} x={x} onScrub={scrub} />
      </div>
      {ui.timelineView === 'dopesheet' ? (
        <div className="tracks" ref={tracksRef} onPointerDown={startMarquee}>
          {animated.length === 0 && <div className="empty">No animation yet. Press <Diamond size={10} className="inline-icon" /> beside any setting, <b>Key Camera</b> (K), or pick a Quick Preset.</div>}
          {animated.length > 0 && (
            <div className="row summary-row">
              <div className="label" style={{ width: LABEL_W }} title="Every key in the shot. Drag a diamond to move everything keyed at that moment."><Diamond size={10} fill="currentColor" /> Summary</div>
              <div className="lane" style={{ width }} onContextMenu={e => laneAt(e)}>
                {timesOf(animated.map(p => p.id)).map(t => {
                  const refs = keysAt(animated.map(p => p.id), t)
                  return <i key={t} className={`sum ${sumClass(refs)}`} style={{ left: x(t) }} title={`${refs.length} keys @ ${t.toFixed(2)}s`} onPointerDown={e => grab(e, refs)} onContextMenu={e => keyMenu(e, refs)} onDoubleClick={() => setUI({ time: t, playing: false })} />
                })}
              </div>
            </div>
          )}
          {groups.map(g => {
            const gp = animated.filter(p => p.group === g).map(p => p.id)
            return (
            <div key={g} className="group">
              <div className="row group-row">
                <div className="label" style={{ width: LABEL_W }} onClick={() => setCollapsed(c => ({ ...c, [g]: !(c[g] ?? false) }))}>{collapsed[g] === true ? <ChevronRight size={12} /> : <ChevronDown size={12} />} {g}</div>
                <div className="lane" style={{ width }} onContextMenu={e => laneAt(e)}>
                  {timesOf(gp).map(t => {
                    const refs = keysAt(gp, t)
                    return <i key={t} className={`sum ${sumClass(refs)}`} style={{ left: x(t) }} title={`${g}: ${refs.length} keys @ ${t.toFixed(2)}s`} onPointerDown={e => grab(e, refs)} onContextMenu={e => keyMenu(e, refs)} onDoubleClick={() => setUI({ time: t, playing: false })} />
                  })}
                </div>
              </div>
              {collapsed[g] !== true && animated.filter(p => p.group === g).map(p => (
                <div key={p.id} className={`row ${ui.selectedParam === p.id ? 'selrow' : ''}`}>
                  <div className="label" style={{ width: LABEL_W }} onClick={() => setUI({ selectedParam: p.id })} onContextMenu={e => trackMenu(e, p.id)}>
                    <span className="swatch" style={{ background: p.color }} />{p.label}
                    <button className="x" title="Clear track" aria-label="Clear track" onClick={e => { e.stopPropagation(); getState().clearTrack(p.id) }}><X size={12} /></button>
                  </div>
                  <div className="lane" style={{ width }} onContextMenu={e => laneAt(e, p.id)}>
                    {tracks[p.id].map((k, i) => {
                      const next = tracks[p.id][i + 1]
                      return next != null ? <i key={`seg${k.id}`} className={`seg ${k.interp}`} style={{ left: x(k.t), width: x(next.t) - x(k.t), background: p.color }} /> : null
                    })}
                    {tracks[p.id].map(k => {
                      const ref = `${p.id}:${k.id}`
                      return <b key={k.id} className={`key ${k.interp} ${ui.selectedKeys.includes(ref) ? 'sel' : ''}`} style={{ left: x(k.t), borderColor: p.color }} title={`${p.label} ${k.v.toFixed(3)} @ ${k.t.toFixed(2)}s (${k.interp}) · Alt+click: whole column`} onPointerDown={e => grab(e, e.altKey ? keysAt(animated.map(p => p.id), k.t) : [ref], p.id)} onContextMenu={e => keyMenu(e, [ref], { param: p.id })} onDoubleClick={() => setUI({ time: k.t, playing: false })} />
                    })}
                  </div>
                </div>
              ))}
            </div>
            )
          })}
          {marquee != null && <div className="marquee" style={{ left: Math.min(marquee.x0, marquee.x1), top: Math.min(marquee.y0, marquee.y1), width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0) }} />}
          <Head className="playhead" x={t => LABEL_W + x(t)} />
        </div>
      ) : ui.timelineView === 'path' ? <FlightPath /> : (
        <div className="tracks curves-wrap">
          <div className="curve-list" style={{ width: LABEL_W }}>
            {animated.map(p => (
              <div key={p.id} className={`label ${curveParam === p.id ? 'on' : ''}`} onClick={() => setUI({ selectedParam: p.id })}>
                <span className="swatch" style={{ background: p.color }} />{p.label}
              </div>
            ))}
          </div>
          <div className="curve-area">
            {curveParam != null ? <CurveView param={curveParam} width={width} height={150} x={x} tFromX={tFromX} /> : <div className="empty">Nothing animated yet.</div>}
            <Head className="playhead" x={x} />
          </div>
        </div>
      )}
    </div>
  )
}
