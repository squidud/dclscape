// Flight path editor: a north-up plan of the camera move over the OSM map,
// plus an elevation profile. Camera keys (the lon/lat/alt columns) are points
// that can be selected (click, Shift/Ctrl+click, marquee), moved on the map,
// raised and lowered in the profile, re-aimed with a heading handle, retimed
// and edited numerically in the inspector. Selection is the same
// `ui.selectedKeys` the dopesheet and curves use, so the three stay in sync,
// and every edit is one undo step. The path is drawn by evaluating the real
// tracks, exactly as the camera does.

import { keyOf } from '../lib/keys'
import { openLink } from '../lib/native'
import { fmtDistance, fmtHeight, fmtSpeed, useSettings } from '../state/settings'
import { Clock, Crosshair, Diamond, ListChecks, LocateFixed, Maximize, Minus, Mountain, Plus, Spline, Trash2 } from 'lucide-react'
import { openContextMenu } from './ContextMenu'
import { useEffect, useId, useMemo, useRef, useState, type FC } from 'react'
import { distanceMeters, enu, geoToECEF, offsetGeo, readPose } from '../lib/geo'
import { DEFAULT_INTERP, dragHandle, joinHandles, mateOf, PARAM_MAP, segmentHandles, upsertKey, valueAt, type Interp, type Keyframe, type Tracks } from '../lib/timeline'
import { cityNet } from '../render/CityLights'
import { groundAlt } from '../render/terrain'
import type { Network } from '../sim/ground'
import { runtime } from '../state/runtime'
import { beginGesture, getState, useStore, type Project } from '../state/store'

// Smallest span the auto-framing shows, so the map around a short move stays readable.
const MIN_SPAN = 160
const MARGIN = 34
const MAX_SCALE = 40 // px per metre
const MIN_SCALE = 0.002
const CAM_IDS = ['lon', 'lat', 'alt', 'heading', 'pitch', 'roll'] as const
const POS_IDS = new Set(['lon', 'lat', 'alt'])
const INTERPS: { value: Interp; label: string }[] = [
  { value: 'smooth', label: 'Smooth' }, { value: 'linear', label: 'Linear' }, { value: 'ease', label: 'Ease In/Out' },
  { value: 'easeIn', label: 'Ease In' }, { value: 'easeOut', label: 'Ease Out' }, { value: 'hold', label: 'Hold' },
  { value: 'bezier', label: 'Curve Handles' },
]

type XY = { x: number; y: number }
type View = { cx: number; cy: number; s: number }
interface Sample { t: number; x: number; y: number; lon: number; lat: number; alt: number; d: number }
interface CamKey { t: number; refs: string[]; interp: Interp; lon: number; lat: number; alt: number; heading: number; pitch: number; x: number; y: number }

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const DEG = Math.PI / 180

const fmt = (t: number): string => {
  const m = Math.floor(t / 60), s = t - m * 60
  return m > 0 ? `${m}:${s.toFixed(2).padStart(5, '0')}` : `${s.toFixed(2)} s`
}
const fmtDist = (m: number): string => fmtDistance(m)
const unwrapNear = (v: number, ref: number): number => { while (v - ref > 180) v -= 360; while (v - ref < -180) v += 360; return v }

/** The OSM network the traffic layer loaded, polled so the map appears once it arrives. */
function useNetwork(): Network | null {
  const [net, setNet] = useState(cityNet.net)
  useEffect(() => {
    const id = window.setInterval(() => setNet(n => (n === cityNet.net ? n : cityNet.net)), 1000)
    return () => window.clearInterval(id)
  }, [])
  return net
}

function useSize(ref: React.RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 600, h: 180 })
  useEffect(() => {
    const el = ref.current
    if (el == null) return
    const update = (): void => setSize(s => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** Pointer drag on the window (like the dopesheet), so it keeps going outside the pane. */
function track(onMove: (ev: PointerEvent) => void, onUp?: (ev: PointerEvent) => void): void {
  const up = (ev: PointerEvent): void => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    onUp?.(ev)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
}

/** Replace the key nearest `t` (within eps, keeping its time and easing) or insert one. */
function writeAt(tracks: Tracks, id: string, t: number, v: number, eps: number, interp: Interp = DEFAULT_INTERP): Keyframe[] {
  const list = tracks[id] ?? []
  let best = -1, bd = Infinity
  list.forEach((k, i) => { const d = Math.abs(k.t - t); if (d < bd) { bd = d; best = i } })
  if (best >= 0 && bd <= eps) return list.map((k, i) => (i === best ? { ...k, v } : k))
  return upsertKey(list, t, v, interp, 0, PARAM_MAP[id]?.angle === true)
}

const editable = (): boolean => { const ui = getState().ui; return !ui.recording && !ui.exporting }

/** Numeric field that commits on Enter / blur (one undo step) and reverts on Escape. */
const Num: FC<{ label: string; value: number; digits: number; unit?: string; title?: string; onCommit: (v: number) => void }> = ({ label, value, digits, unit, title, onCommit }) => {
  const [text, setText] = useState<string | null>(null)
  const cancel = useRef(false)
  const commit = (): void => {
    if (text != null && !cancel.current) {
      const v = parseFloat(text)
      if (Number.isFinite(v) && v.toFixed(digits) !== value.toFixed(digits)) onCommit(v)
    }
    cancel.current = false
    setText(null)
  }
  return (
    <label className="fp-field" title={title}>
      <span>{label}</span>
      <input value={text ?? value.toFixed(digits)} spellCheck={false}
        onFocus={e => { setText(value.toFixed(digits)); e.currentTarget.select() }}
        onChange={e => setText(e.target.value)} onBlur={commit}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') { cancel.current = true; e.currentTarget.blur() }
        }} />
      {unit != null && <i>{unit}</i>}
    </label>
  )
}

export const FlightPath: FC = () => {
  useSettings(s => s.units) // the readouts below follow it
  const project = useStore(s => s.project)
  const time = useStore(s => s.ui.time)
  const selectedKeys = useStore(s => s.ui.selectedKeys)
  const playing = useStore(s => s.ui.playing)
  const { tracks, values, duration, fps, aimMode } = project
  const id = useId()
  const net = useNetwork()
  const rootRef = useRef<HTMLDivElement>(null)
  const planRef = useRef<HTMLDivElement>(null)
  const profRef = useRef<HTMLDivElement>(null)
  const { w: W, h: H } = useSize(planRef)
  const { w: PW, h: PH } = useSize(profRef)
  const [view, setView] = useState<View | null>(null) // null = frame the whole path
  const [follow, setFollow] = useState(false)
  const [showProfile, setShowProfile] = useState(true)
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  // the key whose heading is being dragged: its handle stays up while the others hide
  const [aiming, setAiming] = useState<number | null>(null)
  const [ground, setGround] = useState<{ d: number; alt: number }[]>([])
  const eps = 0.5 / fps

  const hasPos = (tracks.lon?.length ?? 0) > 0 || (tracks.lat?.length ?? 0) > 0
  const hasCam = CAM_IDS.some(p => (tracks[p]?.length ?? 0) > 0)
  // With nothing keyed the camera is wherever it was flown: show the live rig.
  const [rigPose, setRigPose] = useState(() => (runtime.rig != null ? readPose(runtime.rig) : null))
  useEffect(() => {
    if (hasCam) return
    const tick = (): void => { if (runtime.rig != null) setRigPose(readPose(runtime.rig)) }
    tick()
    const iv = window.setInterval(tick, 500)
    return () => window.clearInterval(iv)
  }, [hasCam])

  const val = (p: string, t: number, pr: Project = project): number => {
    const v = valueAt(pr.tracks, p, t)
    if (v != null) return v
    if (!CAM_IDS.some(q => (pr.tracks[q]?.length ?? 0) > 0) && rigPose != null && p in rigPose) return rigPose[p as keyof typeof rigPose] as number
    return pr.values[p]
  }

  // Local north-up frame (metres). Fixed while editing so the map doesn't
  // slide when the first key moves; re-anchored for a different location.
  const originRef = useRef<{ lon: number; lat: number; alt: number; o: ReturnType<typeof geoToECEF>; east: ReturnType<typeof geoToECEF>; north: ReturnType<typeof geoToECEF> } | null>(null)
  {
    const lon = val('lon', 0), lat = val('lat', 0), alt = val('alt', 0)
    const cur = originRef.current
    if (cur == null || distanceMeters(cur.lon, cur.lat, lon, lat) > 30000) {
      const o = geoToECEF(lon, lat, alt)
      const { east, north } = enu(o)
      originRef.current = { lon, lat, alt, o, east, north }
    }
  }
  const origin = originRef.current!
  const geoLocal = (lon: number, lat: number): XY => {
    const p = geoToECEF(lon, lat, origin.alt).sub(origin.o)
    return { x: p.dot(origin.east), y: p.dot(origin.north) }
  }

  // The path, evaluated exactly as the camera evaluates its tracks.
  const path = useMemo<Sample[]>(() => {
    const n = clamp(Math.ceil(duration * 24), 240, 1600)
    const out: Sample[] = []
    let d = 0
    for (let i = 0; i <= n; i++) {
      const t = duration * i / n
      const lon = val('lon', t), lat = val('lat', t), alt = val('alt', t)
      const p = geoLocal(lon, lat)
      if (i > 0) d += Math.hypot(p.x - out[i - 1].x, p.y - out[i - 1].y)
      out.push({ t, ...p, lon, lat, alt, d })
    }
    return out
  }, [tracks, values, duration, origin, rigPose]) // eslint-disable-line react-hooks/exhaustive-deps

  const sampleAt = (t: number): Sample => {
    const n = path.length - 1
    const f = clamp(t / Math.max(1e-9, duration), 0, 1) * n
    const i = Math.min(n - 1, Math.floor(f)), k = f - i
    if (n <= 0) return path[0]
    const a = path[i], b = path[i + 1]
    return { t, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, lon: a.lon + (b.lon - a.lon) * k, lat: a.lat + (b.lat - a.lat) * k, alt: a.alt + (b.alt - a.alt) * k, d: a.d + (b.d - a.d) * k }
  }

  // Camera keys: one per moment that keys the position.
  const camKeys = useMemo<CamKey[]>(() => {
    const ts: number[] = []
    for (const p of ['lon', 'lat', 'alt']) for (const k of tracks[p] ?? []) if (!ts.some(q => Math.abs(q - k.t) < eps)) ts.push(k.t)
    ts.sort((a, b) => a - b)
    return ts.map(t => {
      const refs: string[] = []
      let interp: Interp | null = null
      for (const p of CAM_IDS) for (const k of tracks[p] ?? []) if (Math.abs(k.t - t) < eps) {
        refs.push(`${p}:${k.id}`)
        if (POS_IDS.has(p)) interp ??= k.interp
      }
      const lon = val('lon', t), lat = val('lat', t)
      const p = geoLocal(lon, lat)
      let heading = val('heading', t)
      if (aimMode === 'target') { const tg = geoLocal(val('tLon', t), val('tLat', t)); heading = Math.atan2(tg.x - p.x, tg.y - p.y) / DEG }
      return { t, refs, interp: interp ?? DEFAULT_INTERP, lon, lat, alt: val('alt', t), heading, pitch: val('pitch', t), ...p }
    })
  }, [tracks, values, fps, aimMode, origin]) // eslint-disable-line react-hooks/exhaustive-deps

  const selSet = new Set(selectedKeys)
  const selState = (k: CamKey): '' | 'sel' | 'part' => {
    const n = k.refs.filter(r => selSet.has(r)).length
    return n === 0 ? '' : n === k.refs.length ? 'sel' : 'part'
  }
  const selected = camKeys.filter(k => selState(k) !== '')

  // ---- view ---------------------------------------------------------------
  const fitTo = (pts: XY[], minSpan = MIN_SPAN): View => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y) }
    if (!Number.isFinite(minX)) { minX = maxX = minY = maxY = 0 }
    const span = Math.max(maxX - minX, maxY - minY, minSpan)
    const sx = (W - 2 * MARGIN) / Math.max(maxX - minX, span * 0.25, 1), sy = (H - 2 * MARGIN) / Math.max(maxY - minY, span * 0.25, 1)
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, s: clamp(Math.min(sx, sy, (Math.min(W, H) - 2 * MARGIN) / minSpan * 4), MIN_SCALE, MAX_SCALE) }
  }
  const tgtNow = geoLocal(val('tLon', time), val('tLat', time))
  const fitAll = (): View => {
    const pts: XY[] = path.filter((_, i) => i % 4 === 0 || i === path.length - 1)
    if (Math.hypot(tgtNow.x - path[0].x, tgtNow.y - path[0].y) < 1500) pts.push(tgtNow)
    return fitTo(pts)
  }
  const cam = sampleAt(time)
  const base = view ?? fitAll()
  const v: View = follow ? { ...base, cx: cam.x, cy: cam.y } : base
  const viewRef = useRef(v)
  viewRef.current = v
  const toScreen = (p: XY): XY => ({ x: W / 2 + (p.x - v.cx) * v.s, y: H / 2 - (p.y - v.cy) * v.s })
  const toWorld = (sx: number, sy: number, vv: View = v): XY => ({ x: vv.cx + (sx - W / 2) / vv.s, y: vv.cy - (sy - H / 2) / vv.s })
  const worldGeo = (p: XY): { lon: number; lat: number } => offsetGeo(origin.lon, origin.lat, p.x, p.y)

  // A new move (preset, recording, another shot) replaces every key: frame it.
  const lastIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const ids = new Set((tracks.lon ?? []).concat(tracks.lat ?? []).map(k => k.id))
    if (lastIds.current.size > 0 && ids.size > 0 && ![...ids].some(i => lastIds.current.has(i))) { setView(null); setFollow(false) }
    lastIds.current = ids
  }, [tracks.lon, tracks.lat])
  const frameAll = (): void => { setFollow(false); setView(null) }
  const frameSelected = (): void => {
    if (selected.length === 0) { frameAll(); return }
    setFollow(false)
    setView(fitTo(selected.map(k => ({ x: k.x, y: k.y })), 60))
  }
  const zoomBy = (f: number, sx = W / 2, sy = H / 2): void => {
    const cur = viewRef.current
    const s = clamp(cur.s * f, MIN_SCALE, MAX_SCALE)
    const wpt = toWorld(sx, sy, cur)
    setView({ s, cx: wpt.x - (sx - W / 2) / s, cy: wpt.y + (sy - H / 2) / s })
  }
  const zoomRef = useRef(zoomBy)
  zoomRef.current = zoomBy
  useEffect(() => {
    const el = planRef.current
    if (el == null) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoomRef.current(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // ---- terrain under the path (for the profile), when tiles are loaded ------
  useEffect(() => {
    if (!showProfile || dragging || playing) return
    let alive = true
    const run = (): void => {
      if (!alive || runtime.tiles == null) return
      const n = 40, out: { d: number; alt: number }[] = []
      for (let i = 0; i <= n; i++) {
        const s = path[Math.round(i / n * (path.length - 1))]
        const g = groundAlt(s.lon, s.lat)
        if (g != null) out.push({ d: s.d, alt: g })
      }
      setGround(out)
    }
    const a = window.setTimeout(run, 250), b = window.setTimeout(run, 4000)
    return () => { alive = false; window.clearTimeout(a); window.clearTimeout(b) }
  }, [path, showProfile, dragging, playing])

  // ---- background map ----------------------------------------------------
  const anchor = net == null ? null : geoLocal(net.lon0, net.lat0)
  const ax = anchor?.x ?? 0, ay = anchor?.y ?? 0
  const map = useMemo(() => {
    if (net == null) return null
    const hw = W / 2 / v.s + 50, hh = H / 2 / v.s + 50
    const x0 = v.cx - ax - hw, x1 = v.cx - ax + hw, y0 = v.cy - ay - hh, y1 = v.cy - ay + hh
    const toSvg = (x: number, y: number): string => `${(W / 2 + (x + ax - v.cx) * v.s).toFixed(1)},${(H / 2 - (y + ay - v.cy) * v.s).toFixed(1)}`
    const line = (p: { x: Float32Array; y: Float32Array }): string => {
      let s = ''
      for (let i = 0; i < p.x.length; i++) s += (i ? ' ' : '') + toSvg(p.x[i], p.y[i])
      return s
    }
    const inView = (p: { minX: number; minY: number; maxX: number; maxY: number }): boolean => p.maxX >= x0 && p.minX <= x1 && p.maxY >= y0 && p.minY <= y1
    const major = new Set(['motorway', 'trunk', 'primary'])
    const roads = net.roads.filter(inView).map(r => ({ id: r.id, d: line(r), major: major.has(r.cls), w: r.lanes.length }))
    const rails = net.rails.filter(inView).map(r => ({ id: r.id, d: line(r) }))
    const stations: XY[] = []
    for (const r of net.rails) {
      if (!inView(r) || !r.passenger) continue
      for (const a of r.stations) {
        let i = 1
        while (i < r.cum.length - 1 && r.cum[i] < a) i++
        const k = (a - r.cum[i - 1]) / Math.max(1e-6, r.cum[i] - r.cum[i - 1])
        stations.push({ x: W / 2 + (r.x[i - 1] + (r.x[i] - r.x[i - 1]) * k + ax - v.cx) * v.s, y: H / 2 - (r.y[i - 1] + (r.y[i] - r.y[i - 1]) * k + ay - v.cy) * v.s })
      }
    }
    return { roads, rails, stations }
  }, [net, v.s, v.cx, v.cy, ax, ay, W, H])

  // ---- editing -----------------------------------------------------------
  const st = getState
  /** select `refs` (dopesheet rules: Shift/Ctrl toggles, a click on an unselected key replaces); returns whether to drag */
  const pick = (refs: string[], e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): boolean => {
    const s = st()
    let sel = s.ui.selectedKeys
    const all = refs.every(r => sel.includes(r))
    if (e.shiftKey || e.ctrlKey || e.metaKey) { sel = all ? sel.filter(r => !refs.includes(r)) : [...new Set([...sel, ...refs])]; s.setUI({ selectedKeys: sel }); return false }
    if (!all) s.setUI({ selectedKeys: refs })
    return true
  }
  const selectedNow = (): CamKey[] => { const sel = new Set(st().ui.selectedKeys); return camKeys.filter(k => k.refs.some(r => sel.has(r))) }
  /** apply `fn` to the tracks, one undo step for the whole drag */
  const beginEdit = (): ((fn: (t: Tracks, p: Project) => Tracks) => void) => {
    let first = true
    return fn => {
      const s = st()
      if (first) { beginGesture(); first = false; setDragging(true); setView(viewRef.current); setFollow(false) }
      s.set(p => ({ tracks: fn({ ...p.tracks }, p) }))
    }
  }
  const writeCam = (k: CamKey, entries: [string, number][]): void => {
    st().set(p => {
      const tr = { ...p.tracks }
      for (const [pid, value] of entries) tr[pid] = writeAt(tr, pid, k.t, value, eps, k.interp)
      return { tracks: tr }
    })
  }
  const setInterp = (refs: string[], interp: Interp): void => {
    st().patchKeys(refs, { interp })
  }
  const retime = (k: CamKey, t: number): void => {
    const nt = clamp(Math.round(t * fps) / fps, 0, duration)
    if (Math.abs(nt - k.t) < 1e-6) return
    const s = st()
    s.moveKeys(k.refs, nt - k.t)
    s.setUI({ time: nt, playing: false })
  }
  /** a full camera key (pose + target in target mode) at the playhead, with its position at `at` */
  const addKeyAt = (at: XY): void => {
    if (!editable()) return
    const s = st()
    const g = worldGeo(at)
    const t = s.ui.time
    const entries: { param: string; v: number }[] = [
      { param: 'lon', v: g.lon }, { param: 'lat', v: g.lat }, { param: 'alt', v: val('alt', t) },
      ...(['heading', 'pitch', 'roll'] as const).map(p => ({ param: p, v: val(p, t) })),
    ]
    if (s.project.aimMode === 'target') (['tLon', 'tLat', 'tAlt'] as const).forEach(p => entries.push({ param: p, v: val(p, t) }))
    s.addKeys(entries, t, 0.55 / fps)
    const p2 = st().project
    const refs = CAM_IDS.flatMap(p => (p2.tracks[p] ?? []).filter(k => Math.abs(k.t - t) < 0.55 / fps).map(k => `${p}:${k.id}`))
    s.setUI({ selectedKeys: refs, status: `Camera key @ ${t.toFixed(2)}s` })
  }
  const nearestSample = (wx: number, wy: number, around: number | null): number => {
    let best = 0, bd = Infinity
    const n = path.length
    const span = around == null ? n : Math.ceil(n / 8)
    const lo = around == null ? 0 : Math.max(0, around - span), hi = around == null ? n - 1 : Math.min(n - 1, around + span)
    for (let i = lo; i <= hi; i++) { const d = (path[i].x - wx) ** 2 + (path[i].y - wy) ** 2; if (d < bd) { bd = d; best = i } }
    return best
  }
  const setTime = (t: number): void => st().setUI({ time: clamp(Math.round(t * fps) / fps, 0, duration), playing: false })

  const localPt = (e: { clientX: number; clientY: number }): XY => {
    const r = planRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const onPlanDown = (e: React.PointerEvent): void => {
    rootRef.current?.focus({ preventScroll: true })
    const p0 = localPt(e)
    // pan: middle button, or Alt/Space-free left drag with Alt
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      e.preventDefault()
      const v0 = viewRef.current
      setFollow(false)
      track(ev => { const p = localPt(ev); setView({ s: v0.s, cx: v0.cx - (p.x - p0.x) / v0.s, cy: v0.cy + (p.y - p0.y) / v0.s }) })
      return
    }
    if (e.button !== 0) return
    const additive = e.shiftKey || e.ctrlKey || e.metaKey
    setBox({ x0: p0.x, y0: p0.y, x1: p0.x, y1: p0.y })
    track(ev => { const p = localPt(ev); setBox({ x0: p0.x, y0: p0.y, x1: p.x, y1: p.y }) }, ev => {
      setBox(null)
      const p1 = localPt(ev)
      const s = st()
      if (Math.abs(p1.x - p0.x) < 3 && Math.abs(p1.y - p0.y) < 3) { if (!additive) s.setUI({ selectedKeys: [] }); return }
      const [x0, x1, y0, y1] = [Math.min(p0.x, p1.x), Math.max(p0.x, p1.x), Math.min(p0.y, p1.y), Math.max(p0.y, p1.y)]
      const hit = camKeys.filter(k => { const q = toScreen(k); return q.x >= x0 - 4 && q.x <= x1 + 4 && q.y >= y0 - 4 && q.y <= y1 + 4 }).flatMap(k => k.refs)
      s.setUI({ selectedKeys: additive ? [...new Set([...s.ui.selectedKeys, ...hit])] : hit })
    })
  }

  const onCamKeyDown = (e: React.PointerEvent, k: CamKey): void => {
    e.stopPropagation()
    rootRef.current?.focus({ preventScroll: true })
    if (e.button === 1 || e.altKey) { onPlanDown(e); return }
    if (e.button !== 0) return
    if (!pick(k.refs, e)) return
    setTime(k.t)
    if (!editable()) return
    const moving = selectedNow().map(q => ({ k: q, lon: q.lon, lat: q.lat }))
    const sx = e.clientX, sy = e.clientY, s0 = viewRef.current.s
    const edit = beginEdit()
    let started = false
    track(ev => {
      let dx = ev.clientX - sx, dy = ev.clientY - sy
      if (!started && Math.hypot(dx, dy) < 3) return
      started = true
      if (ev.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0 } // axis lock
      const dE = dx / s0, dN = -dy / s0
      edit(tr => {
        for (const m of moving) {
          const g = offsetGeo(m.lon, m.lat, dE, dN)
          tr.lon = writeAt(tr, 'lon', m.k.t, g.lon, eps, m.k.interp)
          tr.lat = writeAt(tr, 'lat', m.k.t, g.lat, eps, m.k.interp)
        }
        return tr
      })
    }, () => setDragging(false))
  }

  const onHeadingDown = (e: React.PointerEvent, k: CamKey): void => {
    e.stopPropagation()
    if (e.button !== 0 || !editable()) return
    const c = toScreen(k)
    // show this key's moment in the viewport, so the frame turns as you aim
    setTime(k.t)
    setAiming(k.t)
    const edit = beginEdit()
    track(ev => {
      const p = localPt(ev)
      let h = Math.atan2(p.x - c.x, -(p.y - c.y)) / DEG
      if (ev.shiftKey) h = Math.round(h / 15) * 15
      h = unwrapNear(h, k.heading)
      edit(tr => { tr.heading = writeAt(tr, 'heading', k.t, h, eps, k.interp); return tr })
    }, () => { setDragging(false); setAiming(null) })
  }

  // Curve handles of the selected keys: the same ones the Curves view shows, for longitude and latitude together
  // on the map and for altitude in the profile. A key needs both neighbours keyed at the same moments.
  type Side = 'hi' | 'ho'
  interface CurveHandle { k: CamKey; side: Side; ids: Record<string, string>; reach: number; at: Record<string, number>; t: number; corner: boolean }
  const curveHandles = (params: string[]): CurveHandle[] => selected.flatMap(k => (['hi', 'ho'] as const).flatMap(side => {
    const h: CurveHandle = { k, side, ids: {}, reach: 0, at: {}, t: 0, corner: false }
    let far = NaN
    for (const p of params) {
      const list = tracks[p] ?? [], i = list.findIndex(q => Math.abs(q.t - k.t) < eps), a = side === 'ho' ? i : i - 1
      if (i < 0 || a < 0 || a >= list.length - 1 || list[a].interp === 'hold') return []
      const end = list[side === 'ho' ? a + 1 : a].t
      if (Math.abs(end - far) > eps) return []
      far = end
      const [reach, dv] = segmentHandles(list, a, PARAM_MAP[p]?.angle === true, mateOf(tracks, p))[side]
      h.ids[p] = list[i].id; h.reach = reach; h.at[p] = list[i].v + dv; h.t = list[i].t + reach * (end - list[i].t); h.corner ||= list[i].corner === true
    }
    return [h]
  }))
  const onCurveDown = (e: React.PointerEvent, h: CurveHandle, at: (dx: number, dy: number, fine: boolean) => Record<string, number>): void => {
    e.stopPropagation()
    rootRef.current?.focus({ preventScroll: true })
    if (e.button !== 0 || !editable()) return
    const sx = e.clientX, sy = e.clientY, edit = beginEdit()
    let started = false
    track(ev => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy
      if (!started && Math.hypot(dx, dy) < 2) return
      started = true
      const to = at(dx, dy, ev.shiftKey)
      edit(tr => {
        for (const [p, v1] of Object.entries(to)) {
          const list = tr[p] ?? [], i = list.findIndex(q => q.id === h.ids[p]), a = h.side === 'ho' ? i : i - 1
          if (i < 0 || a < 0 || a >= list.length - 1) continue
          const angle = PARAM_MAP[p]?.angle === true, mate = mateOf(tr, p)
          tr[p] = dragHandle(list, h.ids[p], h.side, [segmentHandles(list, a, angle, mate)[h.side][0], v1 - list[i].v], angle, ev.altKey, mate)
        }
        return tr
      })
    }, () => setDragging(false))
  }
  const joinCurve = (h: CurveHandle): void => st().set(p => {
    const tr: Tracks = { ...p.tracks }
    for (const [id, key] of Object.entries(h.ids)) tr[id] = joinHandles(tr[id] ?? [], key, h.side)
    return { tracks: tr }
  })
  const CURVE_HINT = 'Alt: turn this side alone'

  const onTargetDown = (e: React.PointerEvent): void => {
    e.stopPropagation()
    if (e.button !== 0 || !editable()) return
    const s = st()
    const t = s.ui.time
    const lon0 = val('tLon', t), lat0 = val('tLat', t)
    const keyed = (s.project.tracks.tLon?.length ?? 0) > 0 || (s.project.tracks.tLat?.length ?? 0) > 0
    const sx = e.clientX, sy = e.clientY, s0 = viewRef.current.s
    let first = true
    track(ev => {
      const g = offsetGeo(lon0, lat0, (ev.clientX - sx) / s0, -(ev.clientY - sy) / s0)
      const cur = st()
      if (first) { beginGesture(); first = false; setView(viewRef.current) }
      if (keyed) cur.set(p => ({ tracks: { ...p.tracks, tLon: writeAt(p.tracks, 'tLon', t, g.lon, eps), tLat: writeAt(p.tracks, 'tLat', t, g.lat, eps) } }))
      else cur.set(p => ({ values: { ...p.values, tLon: g.lon, tLat: g.lat } }))
    })
  }

  const onScrubDown = (e: React.PointerEvent): void => {
    e.stopPropagation()
    rootRef.current?.focus({ preventScroll: true })
    if (e.button === 1 || e.altKey) { onPlanDown(e); return }
    if (e.button !== 0) return
    const p = toWorld(localPt(e).x, localPt(e).y)
    let idx = nearestSample(p.x, p.y, null)
    setTime(path[idx].t)
    track(ev => {
      const q = localPt(ev), w = toWorld(q.x, q.y, viewRef.current)
      idx = nearestSample(w.x, w.y, idx)
      setTime(path[idx].t)
    })
  }

  const onContext = (e: React.MouseEvent, k: CamKey | null): void => {
    const p = localPt(e)
    const at = toWorld(p.x, p.y)
    if (k != null) {
      const refs = selState(k) !== '' ? selected.flatMap(c => c.refs) : k.refs
      if (selState(k) === '') st().setUI({ selectedKeys: k.refs })
      openContextMenu(e, [
        { label: `Go to key (${fmt(k.t)})`, icon: Clock, onSelect: () => setTime(k.t) },
        { label: 'Interpolation', icon: Spline, submenu: INTERPS.map(i => ({ label: i.label, checked: k.interp === i.value, onSelect: () => setInterp(refs, i.value) })) },
        'sep',
        { label: 'Frame selected', icon: Crosshair, shortcut: 'F', onSelect: () => frameSelected() },
        'sep',
        { label: 'Delete', icon: Trash2, shortcut: 'Del', danger: true, onSelect: () => st().removeKeys(refs) },
      ], `Camera key · ${fmt(k.t)}`)
      return
    }
    openContextMenu(e, [
      { label: `Key camera here at ${fmt(time)}`, icon: Diamond, onSelect: () => addKeyAt(at) },
      { label: 'Select all', icon: ListChecks, shortcut: 'Ctrl+A', onSelect: () => st().setUI({ selectedKeys: camKeys.flatMap(c => c.refs) }) },
      'sep',
      { label: 'Frame all', icon: Maximize, shortcut: 'A', onSelect: () => frameAll() },
      { label: follow ? 'Stop following' : 'Follow camera', icon: LocateFixed, shortcut: 'L', onSelect: () => setFollow(f => !f) },
    ])
  }

  // keyboard: pane-local shortcuts; everything else (Delete, Space, K, ↑/↓, Ctrl+Z…) stays global
  const onPaneKey = (e: React.KeyboardEvent): void => {
    if (e.target instanceof HTMLElement && e.target.closest('input,select,textarea') != null) return
    const k = keyOf(e)
    const mod = e.ctrlKey || e.metaKey
    let used = true
    if (mod && k === 'a') st().setUI({ selectedKeys: camKeys.flatMap(c => c.refs) })
    else if (mod) used = false
    else if (k === 'f') frameSelected()
    else if (k === 'a') frameAll()
    else if (k === 'escape') st().setUI({ selectedKeys: [] })
    else if (k === '+' || k === '=') zoomBy(1.4)
    else if (k === '-' || k === '_') zoomBy(1 / 1.4)
    else if (k === 'l') setFollow(f => !f)
    else used = false
    if (used) { e.preventDefault(); e.stopPropagation() }
  }


  // ---- drawing -------------------------------------------------------------
  const placed = path.map(toScreen)
  const pts = (list: XY[]): string => list.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const play = toScreen(cam)
  const doneN = clamp(Math.floor(time / Math.max(1e-9, duration) * (path.length - 1)), 0, path.length - 1)
  const tgt = toScreen(tgtNow)
  const showTarget = tgt.x > -20 && tgt.x < W + 20 && tgt.y > -20 && tgt.y < H + 20
  const scaleM = (() => { const raw = 110 / v.s, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p; return (n >= 5 ? 5 : n >= 2 ? 2 : 1) * p })()
  // time ticks along the path: their spacing shows the speed
  const tickStep = duration <= 30 ? 1 : duration <= 120 ? 5 : duration <= 600 ? 10 : 60
  const ticks: { a: XY; b: XY; label: boolean }[] = []
  for (let t = tickStep; t < duration - 1e-6 && hasPos; t += tickStep) {
    const s0 = sampleAt(t - 0.05), s1 = sampleAt(t + 0.05), c = toScreen(sampleAt(t))
    const dx = s1.x - s0.x, dy = s1.y - s0.y, len = Math.hypot(dx, dy)
    if (len < 1e-4) continue
    const nx = -dy / len, ny = -dx / len // perpendicular in screen space (y flipped)
    ticks.push({ a: { x: c.x - nx * 4, y: c.y - ny * 4 }, b: { x: c.x + nx * 4, y: c.y + ny * 4 }, label: Math.round(t / tickStep) % 5 === 0 })
  }
  const camHeading = aimMode === 'target' ? Math.atan2(tgtNow.x - cam.x, tgtNow.y - cam.y) / DEG : val('heading', time)
  const half = clamp((runtime.fovH || 1) / 2, 0.02, 1.5)
  const wedge = (h: number, r: number): string => {
    const a0 = h * DEG - half, a1 = h * DEG + half
    return `M 0 0 L ${(Math.sin(a0) * r).toFixed(1)} ${(-Math.cos(a0) * r).toFixed(1)} A ${r} ${r} 0 0 1 ${(Math.sin(a1) * r).toFixed(1)} ${(-Math.cos(a1) * r).toFixed(1)} Z`
  }
  const speed = (() => {
    const a = sampleAt(Math.max(0, time - 0.25)), b = sampleAt(Math.min(duration, time + 0.25))
    const dt = b.t - a.t
    return dt > 0 ? Math.hypot(b.x - a.x, b.y - a.y, b.alt - a.alt) / dt : 0
  })()
  // time labels: selected keys always, others where they don't collide
  const labelled = new Set<number>()
  {
    const shown: XY[] = []
    const order = [...camKeys].sort((a, b) => Number(selState(b) !== '') - Number(selState(a) !== ''))
    for (const k of order) {
      const c = toScreen(k)
      if (selState(k) !== '' || shown.every(q => Math.abs(q.x - c.x) > 52 || Math.abs(q.y - c.y) > 13)) { labelled.add(k.t); shown.push(c) }
    }
  }

  // ---- profile ---------------------------------------------------------------
  const totalD = path[path.length - 1].d
  const useDist = totalD > 1
  const profX = (s: { d: number; t: number }): number => useDist ? s.d / totalD : s.t / Math.max(1e-9, duration)
  const profRange = useRef<{ lo: number; hi: number } | null>(null)
  const range = (() => {
    if (dragging && profRange.current != null) return profRange.current
    let lo = Infinity, hi = -Infinity
    for (const s of path) { lo = Math.min(lo, s.alt); hi = Math.max(hi, s.alt) }
    for (const g of ground) { lo = Math.min(lo, g.alt); hi = Math.max(hi, g.alt) }
    if (hi - lo < 20) { const c = (hi + lo) / 2; lo = c - 10; hi = c + 10 }
    const pad = (hi - lo) * 0.15
    const r = { lo: lo - pad, hi: hi + pad }
    profRange.current = r
    return r
  })()
  const PL = 42, PR = 10, PT = 22, PB = 18
  const pX = (f: number): number => PL + f * Math.max(10, PW - PL - PR)
  const pY = (alt: number): number => PT + (1 - (alt - range.lo) / (range.hi - range.lo)) * Math.max(10, PH - PT - PB)
  const profLine = path.map(s => `${pX(profX(s)).toFixed(1)},${pY(s.alt).toFixed(1)}`)
  const altTicks = (() => {
    const raw = (range.hi - range.lo) / 4, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p
    const step = (n >= 5 ? 5 : n >= 2 ? 2 : 1) * p
    const out: number[] = []
    for (let a = Math.ceil(range.lo / step) * step; a <= range.hi; a += step) out.push(a)
    return out
  })()
  const groundNow = (() => {
    if (ground.length < 2 || !useDist) return null
    const d = cam.d
    let i = 1
    while (i < ground.length - 1 && ground[i].d < d) i++
    const a = ground[i - 1], b = ground[i]
    return a.alt + (b.alt - a.alt) * clamp((d - a.d) / Math.max(1e-6, b.d - a.d), 0, 1)
  })()

  const onProfKeyDown = (e: React.PointerEvent, k: CamKey): void => {
    e.stopPropagation()
    rootRef.current?.focus({ preventScroll: true })
    if (e.button !== 0) return
    if (!pick(k.refs, e)) return
    setTime(k.t)
    if (!editable()) return
    const moving = selectedNow().map(q => ({ k: q, alt: q.alt }))
    const sy = e.clientY
    const mPerPx = (range.hi - range.lo) / Math.max(10, PH - PT - PB)
    const edit = beginEdit()
    let started = false
    track(ev => {
      const dy = ev.clientY - sy
      if (!started && Math.abs(dy) < 3) return
      started = true
      const dz = -dy * mPerPx * (ev.shiftKey ? 0.1 : 1)
      edit(tr => { for (const m of moving) tr.alt = writeAt(tr, 'alt', m.k.t, Math.round((m.alt + dz) * 10) / 10, eps, m.k.interp); return tr })
    }, () => setDragging(false))
  }
  const onProfDown = (e: React.PointerEvent): void => {
    rootRef.current?.focus({ preventScroll: true })
    if (e.button !== 0) return
    const r = profRef.current!.getBoundingClientRect()
    const at = (cx: number): void => {
      const f = clamp((cx - r.left - PL) / Math.max(10, PW - PL - PR), 0, 1)
      if (!useDist) { setTime(f * duration); return }
      const d = f * totalD
      let i = 0
      while (i < path.length - 1 && path[i + 1].d < d) i++
      setTime(path[i].t)
    }
    at(e.clientX)
    track(ev => at(ev.clientX))
  }

  // ---- inspector -------------------------------------------------------------
  const one = selected.length === 1 ? selected[0] : null
  const selRefs = selected.flatMap(k => k.refs)
  const interpOf = (list: CamKey[]): Interp | '' => (list.every(k => k.interp === list[0]?.interp) ? list[0]?.interp ?? '' : '')


  return (
    <div className="flight-path" ref={rootRef} tabIndex={0} onKeyDown={onPaneKey} role="application" aria-label="Flight path editor">
      <div className={`fp-plan${dragging ? ' dragging' : ''}`} ref={planRef} onContextMenu={e => onContext(e, null)}>
        <svg role="group" aria-label="North-up camera flight path" width={W} height={H}
          onPointerDown={onPlanDown}
          onDoubleClick={e => { if ((e.target as Element).closest('.flight-key, .fp-handle, .fp-target, .fp-curve') == null) { const p = localPt(e); addKeyAt(toWorld(p.x, p.y)) } }}>
          <defs>
            <pattern id={id} width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="#80accf18" /></pattern>
          </defs>
          <rect width={W} height={H} fill={`url(#${id})`} />
          {map != null && <g className="fp-map" pointerEvents="none">
            {map.roads.filter(r => !r.major).map(r => <polyline key={r.id} points={r.d} className="fp-road" strokeWidth={Math.min(4, 0.8 + r.w * 3.2 * v.s)} />)}
            {map.rails.map(r => <polyline key={r.id} points={r.d} className="fp-rail" />)}
            {map.roads.filter(r => r.major).map(r => <polyline key={r.id} points={r.d} className="fp-road major" strokeWidth={Math.min(6, 1.4 + r.w * 3.2 * v.s)} />)}
            {map.stations.map((s, i) => <rect key={i} x={s.x - 3} y={s.y - 3} width={6} height={6} className="fp-station" />)}
          </g>}
          {aimMode === 'target' && camKeys.map(k => {
            const a = toScreen(k), b = toScreen(geoLocal(val('tLon', k.t), val('tLat', k.t)))
            return <line key={`aim${k.t}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="fp-aim" pointerEvents="none" />
          })}
          {showTarget && <g className="fp-target" transform={`translate(${tgt.x} ${tgt.y})`} onPointerDown={onTargetDown}>
            <circle r={9} className="hit" />
            <path d="M -6 0 L 6 0 M 0 -6 L 0 6" /><circle r={4} />
            <text x={8} y={-6}>Target</text>
            <title>Aim target · drag to move{(tracks.tLon?.length ?? 0) > 0 ? ' (keys it at the playhead)' : ''}</title>
          </g>}
          {hasPos && <>
            <polyline points={pts(placed)} className="flight-route" pointerEvents="none" />
            <polyline points={pts([...placed.slice(0, doneN + 1), play])} className="flight-route done" pointerEvents="none" />
            {ticks.map((t, i) => <line key={i} x1={t.a.x} y1={t.a.y} x2={t.b.x} y2={t.b.y} className={`fp-tick${t.label ? ' major' : ''}`} pointerEvents="none" />)}
            <polyline points={pts(placed)} className="fp-route-hit" onPointerDown={onScrubDown}><title>Drag along the path to scrub</title></polyline>
          </>}
          <g className="flight-camera" transform={`translate(${play.x} ${play.y})`} onPointerDown={onScrubDown}>
            <path d={wedge(camHeading, 46)} className="fov" />
            <circle r={11} className="halo" /><circle r={4.5} className="dot" />
            <text x={0} y={-15} textAnchor="middle">{fmt(time)}</text>
          </g>
          {aimMode === 'free' && camKeys.map(k => {
            const c = toScreen(k), on = selState(k) !== ''
            const r = on ? 30 : 14
            const hx = c.x + Math.sin(k.heading * DEG) * r, hy = c.y - Math.cos(k.heading * DEG) * r
            return <g key={`h${k.t}`} className={`fp-handle${on ? ' on' : ''}`}>
              <line x1={c.x} y1={c.y} x2={hx} y2={hy} />
              {on && (!dragging || aiming === k.t) && <circle cx={hx} cy={hy} r={4.5} onPointerDown={e => onHeadingDown(e, k)}><title>{`Heading ${((k.heading % 360) + 360) % 360 | 0}° · drag to aim (Shift: 15° steps)`}</title></circle>}
            </g>
          })}
          {curveHandles(['lon', 'lat']).map(h => {
            const c = toScreen(h.k), g = geoLocal(h.at.lon, h.at.lat), q = toScreen(g)
            return <g key={h.side + h.k.t} className={`fp-curve${h.corner ? ' corner' : ''}`} onDoubleClick={e => { e.stopPropagation(); joinCurve(h) }}>
              <line x1={c.x} y1={c.y} x2={q.x} y2={q.y} />
              <circle cx={q.x} cy={q.y} r={9} className="hit" onPointerDown={e => { const s0 = viewRef.current.s; onCurveDown(e, h, (dx, dy) => { const w = worldGeo({ x: g.x + dx / s0, y: g.y - dy / s0 }); return { lon: w.lon, lat: w.lat } }) }}>
                <title>{`Drag to bend the path · longer: faster past the key · ${CURVE_HINT}${h.corner ? ' · double-click: both sides in line again' : ''}`}</title>
              </circle>
              <circle cx={q.x} cy={q.y} r={3.5} className="dot" />
            </g>
          })}
          {camKeys.map(k => {
            const c = toScreen(k), cls = selState(k)
            return <g key={k.t} className={`flight-key ${cls} ${k.interp}`} transform={`translate(${c.x} ${c.y})`}
              onPointerDown={e => onCamKeyDown(e, k)} onContextMenu={e => onContext(e, k)}>
              {k.interp === 'hold' ? <rect x={-5} y={-5} width={10} height={10} /> : <rect x={-5} y={-5} width={10} height={10} transform="rotate(45)" />}
              {labelled.has(k.t) && Math.abs(k.t - time) > 0.02 && <text x={9} y={4} className="fp-klabel">{fmt(k.t)}</text>}
              <title>{`Camera key ${fmt(k.t)} · ${fmtHeight(k.alt, 1)} · ${k.interp}\nDrag to move (Shift: lock axis) · Right-click for options`}</title>
            </g>
          })}
          {box != null && <rect className="cmarquee" x={Math.min(box.x0, box.x1)} y={Math.min(box.y0, box.y1)} width={Math.abs(box.x1 - box.x0)} height={Math.abs(box.y1 - box.y0)} />}
          <g className="fp-north" pointerEvents="none" transform={`translate(${W - 22} 22)`}><path d="M 0 -9 L 4 1 L 0 -1.5 L -4 1 Z" /><text x={0} y={13} textAnchor="middle">N</text></g>
          <g className="fp-scale" pointerEvents="none" transform={`translate(12 ${H - 12})`}>
            <path d={`M 0 -3 L 0 0 L ${scaleM * v.s} 0 L ${scaleM * v.s} -3`} />
            <text x={scaleM * v.s + 6} y={3}>{scaleM >= 1000 ? `${scaleM / 1000} km` : `${scaleM} m`}</text>
          </g>
        </svg>
        <div className="fp-tools">
          <button onClick={frameAll} title="Frame the whole path (A)" aria-label="Frame all"><Maximize size={13} /></button>
          <button onClick={frameSelected} title="Frame the selected keys (F)" aria-label="Frame selected"><Crosshair size={13} /></button>
          <button onClick={() => zoomBy(1.4)} title="Zoom in (+ or wheel)" aria-label="Zoom in"><Plus size={13} /></button>
          <button onClick={() => zoomBy(1 / 1.4)} title="Zoom out (−)" aria-label="Zoom out"><Minus size={13} /></button>
          <button className={follow ? 'on' : ''} onClick={() => setFollow(f => !f)} title="Keep the camera centred (L)" aria-label="Follow camera"><LocateFixed size={13} /></button>
          <button className={showProfile ? 'on' : ''} onClick={() => setShowProfile(s => !s)} title="Altitude profile" aria-label="Altitude profile"><Mountain size={13} /></button>
        </div>
        <div className="fp-readout">
          {hasPos && <span>{fmtDist(totalD)} path</span>}
          <span>{fmtSpeed(speed)}</span>
          <span>alt {fmtHeight(cam.alt, 1)}{groundNow != null ? ` · ${fmtHeight(cam.alt - groundNow)} AGL` : ''}</span>
        </div>
        <div className="fp-attrib">{net == null ? 'map appears when roads load · ' : ''}Map data © <a href="https://www.openstreetmap.org/copyright" onClick={e => { e.preventDefault(); openLink(e.currentTarget.href) }}>OpenStreetMap</a> contributors</div>
        {!hasPos && <p className="fp-empty">{camKeys.length === 0 ? 'No camera keys yet.' : 'The camera stays in one place.'} Double-click the map to key the camera there at the playhead, press K, or record a flight.</p>}
      </div>

      {showProfile && (
        <div className="fp-profile" ref={profRef}>
          <svg width={PW} height={PH} onPointerDown={onProfDown} role="group" aria-label="Altitude profile">
            {altTicks.map(a => <g key={a}><line x1={PL} x2={PW - PR} y1={pY(a)} y2={pY(a)} className="grid" /><text x={PL - 4} y={pY(a) + 3} textAnchor="end" className="axis">{a.toFixed(0)}</text></g>)}
            {ground.length > 1 && useDist && <path className="fp-ground" d={`M ${pX(ground[0].d / totalD)} ${PH - PB} ${ground.map(g => `L ${pX(g.d / totalD).toFixed(1)} ${pY(g.alt).toFixed(1)}`).join(' ')} L ${pX(ground[ground.length - 1].d / totalD)} ${PH - PB} Z`} />}
            <polyline points={profLine.join(' ')} className="flight-route" />
            <polyline points={profLine.slice(0, doneN + 1).join(' ')} className="flight-route done" />
            <line x1={pX(profX(cam))} x2={pX(profX(cam))} y1={PT - 4} y2={PH - PB} className="fp-phead" />
            <circle cx={pX(profX(cam))} cy={pY(cam.alt)} r={4} className="fp-pdot" />
            {curveHandles(['alt']).map(h => {
              const kx = pX(profX(sampleAt(h.k.t))), hx = pX(profX(sampleAt(h.t))), hy = pY(h.at.alt)
              return <g key={h.side + h.k.t} className={`fp-curve${h.corner ? ' corner' : ''}`} onDoubleClick={e => { e.stopPropagation(); joinCurve(h) }}>
                <line x1={kx} y1={pY(h.k.alt)} x2={hx} y2={hy} />
                <circle cx={hx} cy={hy} r={8} className="hit" onPointerDown={e => { const m = (range.hi - range.lo) / Math.max(10, PH - PT - PB); onCurveDown(e, h, (_, dy, fine) => ({ alt: h.at.alt - dy * m * (fine ? 0.1 : 1) })) }}>
                  <title>{`Drag up or down to shape the climb (Shift: fine) · ${CURVE_HINT}${h.corner ? ' · double-click: both sides in line again' : ''}`}</title>
                </circle>
                <circle cx={hx} cy={hy} r={3.5} className="dot" />
              </g>
            })}
            {camKeys.map(k => {
              const s = sampleAt(k.t), x = pX(profX(s)), y = pY(k.alt), cls = selState(k)
              return <rect key={k.t} x={x - 5} y={y - 5} width={10} height={10} transform={k.interp === 'hold' ? undefined : `rotate(45 ${x} ${y})`}
                className={`ckey ${cls}`} onPointerDown={e => onProfKeyDown(e, k)} onContextMenu={e => onContext(e, k)}>
                <title>{`${fmt(k.t)} · ${fmtHeight(k.alt, 1)} · drag up/down (Shift: fine)`}</title>
              </rect>
            })}
            <text x={PW - PR} y={PH - 5} textAnchor="end" className="axis">{useDist ? `distance · ${fmtDist(totalD)}` : 'time'}</text>
            <text x={PL - 4} y={10} textAnchor="end" className="axis">alt m</text>
          </svg>
        </div>
      )}

      <div className="fp-inspector" onPointerDown={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
        {selected.length === 0 ? <>
          <header>Flight path</header>
          <dl>
            <dt>Keys</dt><dd>{camKeys.length}</dd>
            <dt>Length</dt><dd>{fmtDist(totalD)}</dd>
            <dt>Avg speed</dt><dd>{fmtSpeed(totalD / Math.max(1e-9, duration))}</dd>
            <dt>Alt range</dt><dd>{fmtHeight(Math.min(...path.map(q => q.alt)))} – {fmtHeight(Math.max(...path.map(q => q.alt)))}</dd>
          </dl>
          <p className="fp-hint">Double-click: key camera at playhead · drag keys to move, a selected key's dots to bend the path · wheel: zoom · Alt/middle-drag: pan · F frame · A all</p>
        </> : <>
          {one != null ? <>
            <header>Camera key</header>
            <Num label="Time" value={one.t} digits={2} unit="s" onCommit={t => retime(one, t)} title="Retime this key" />
            <Num label="Lat" value={one.lat} digits={6} unit="°" onCommit={x => writeCam(one, [['lat', x]])} />
            <Num label="Lon" value={one.lon} digits={6} unit="°" onCommit={x => writeCam(one, [['lon', x]])} />
            <Num label="Alt" value={one.alt} digits={1} unit="m" onCommit={x => writeCam(one, [['alt', x]])} title="Altitude above the ellipsoid" />
            {aimMode === 'free' && <Num label="Head" value={((one.heading % 360) + 360) % 360} digits={1} unit="°" onCommit={x => writeCam(one, [['heading', unwrapNear(x, one.heading)]])} />}
            {aimMode === 'free' && <Num label="Tilt" value={one.pitch} digits={1} unit="°" onCommit={x => writeCam(one, [['pitch', clamp(x, -90, 90)]])} />}
            {aimMode === 'target' && <div className="fp-note">Aimed at the target</div>}
          </> : <header>{selected.length} camera keys</header>}
          <label className="fp-field"><span>Ease</span>
            <select value={interpOf(selected)} onChange={e => setInterp(selRefs, e.target.value as Interp)}>
              {interpOf(selected) === '' && <option value="">Mixed</option>}
              {INTERPS.map(i => <option key={i.value} value={i.value}>{i.label}</option>)}
            </select>
          </label>
        </>}
      </div>

    </div>
  )
}
