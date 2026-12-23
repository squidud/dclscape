// Context-menu contents for the timeline, viewport, placed items and presets.
// Every edit goes through the project store, so Ctrl+Z undoes it.

import {
  Bird, ClipboardPaste, Copy, CopyPlus, Crosshair, Diamond, Focus, MapPin, Move, Orbit, Plane, Play, RotateCcw, Trash2,
  Clock, Spline, Eraser, ListChecks, Eye, EyeOff, LineChart, Tag, Box,
} from 'lucide-react'
import { Raycaster, Vector2 } from 'three'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { PARAM_MAP, evaluateTrack, type Interp, type Keyframe } from '../lib/timeline'
import { ecefToGeo, offsetGeo } from '../lib/geo'
import { addShot } from '../state/production'
import { fmtDistance, fmtHeight } from '../state/settings'
import type { QuickPreset } from '../lib/presets'
import type { PlacedLife } from '../sim/traffic'
import { openContextMenu } from './ContextMenu'
import { confirmDelete } from './confirm'
import { cancelPlacing, placeLifeAt, startPlacing, typeLabel } from './lifePlacement'
import { applyPreset, goToLocation } from './LeftPanel'
import type { Location } from '../lib/locations'
import { keyCameraPose } from './RightPanel'
import { addLabelAt, outlineBuildingAt } from './annotationActions'
import { viewNdc } from '../render/AnnotationLayer'

type Pt = { clientX: number; clientY: number; target?: EventTarget | null; preventDefault?: () => void; stopPropagation?: () => void }

export const INTERPS: { value: Interp; label: string }[] = [
  { value: 'smooth', label: 'Smooth' }, { value: 'linear', label: 'Linear' }, { value: 'ease', label: 'Ease In/Out' },
  { value: 'easeIn', label: 'Ease In' }, { value: 'easeOut', label: 'Ease Out' }, { value: 'hold', label: 'Hold' },
  { value: 'bezier', label: 'Curve Handles' },
]

const fmtT = (t: number): string => `${t.toFixed(2)} s`

// ---- keyframe clipboard -------------------------------------------------------

/** copied keys, times relative to the earliest */
let clip: { param: string; dt: number; key: Omit<Keyframe, 'id' | 't'> }[] = []

const lookup = (ref: string): { param: string; key: Keyframe } | null => {
  const [param, id] = ref.split(':')
  const key = getState().project.tracks[param]?.find(k => k.id === id)
  return key != null ? { param, key } : null
}

export function copyKeys(refs = getState().ui.selectedKeys): number {
  const found = refs.map(lookup).filter(x => x != null)
  if (found.length === 0) return 0
  const t0 = Math.min(...found.map(f => f.key.t))
  clip = found.map(({ param, key: { id: _, t, ...key } }) => ({ param, dt: t - t0, key }))
  getState().setUI({ status: `Copied ${clip.length} key${clip.length > 1 ? 's' : ''}` })
  return clip.length
}

export const canPaste = (): boolean => clip.length > 0

/** Paste the copied keys with the earliest at `t` (default: the playhead). One undo step. */
export function pasteKeys(t = getState().ui.time): void {
  if (clip.length === 0) return
  const st = getState()
  const d = st.project.duration
  st.insertKeys(clip.map(c => ({ ...c.key, param: c.param, t: Math.min(d, t + c.dt) })))
  st.setUI({ status: `Pasted ${clip.length} key${clip.length > 1 ? 's' : ''} at ${fmtT(t)}` })
}

// ---- timeline -----------------------------------------------------------------

/** Right-click on a key (or a summary diamond standing for `refs`). */
export function keyMenu(e: Pt, refs: string[], opts: { param?: string } = {}): void {
  const st = getState()
  // right-clicking outside the selection selects what was clicked (like a file browser)
  let sel = st.ui.selectedKeys
  if (!refs.every(r => sel.includes(r))) { sel = refs; st.setUI({ selectedKeys: refs, ...(opts.param != null ? { selectedParam: opts.param } : {}) }) }
  const keys = sel.map(lookup).filter(x => x != null)
  if (keys.length === 0) return
  const t = keys[0].key.t
  const interps = new Set(keys.map(k => k.key.interp))
  const one = keys.length === 1 ? keys[0] : null
  const def = one != null ? PARAM_MAP[one.param] : undefined
  const tracks = st.project.tracks
  const eps = 0.5 / st.project.fps
  const column = Object.entries(tracks).flatMap(([p, list]) => list.filter(k => Math.abs(k.t - t) < eps).map(k => `${p}:${k.id}`))
  openContextMenu(e, [
    { label: `Go to ${fmtT(t)}`, icon: Clock, onSelect: () => getState().setUI({ time: t, playing: false }) },
    { label: 'Interpolation', icon: Spline, submenu: INTERPS.map(i => ({ label: i.label, checked: interps.size === 1 && interps.has(i.value), onSelect: () => getState().patchKeys(sel, { interp: i.value }) })) },
    'sep',
    { label: 'Copy', icon: Copy, shortcut: 'Ctrl+C', onSelect: () => copyKeys(sel) },
    { label: 'Paste at playhead', icon: ClipboardPaste, shortcut: 'Ctrl+V', disabled: !canPaste(), onSelect: () => pasteKeys() },
    { label: 'Duplicate at playhead', icon: CopyPlus, onSelect: () => { copyKeys(sel); pasteKeys() } },
    'sep',
    opts.param != null && { label: 'Select track', icon: ListChecks, onSelect: () => getState().setUI({ selectedKeys: (tracks[opts.param!] ?? []).map(k => `${opts.param}:${k.id}`) }) },
    { label: 'Select all at this time', icon: ListChecks, disabled: column.length <= sel.length, onSelect: () => getState().setUI({ selectedKeys: column }) },
    opts.param != null && { label: 'Show in curves', icon: LineChart, onSelect: () => getState().setUI({ timelineView: 'curves', selectedParam: opts.param! }) },
    'sep',
    { label: keys.length > 1 ? `Delete ${keys.length} keys` : 'Delete key', icon: Trash2, shortcut: 'Del', danger: true, onSelect: () => getState().removeKeys(sel) },
  ], one != null ? `${def?.label ?? one.param} · ${one.key.v.toFixed(Math.abs(one.key.v) < 10 ? 3 : 1)}${def?.unit ?? ''}` : `${keys.length} keys`)
}

/** Right-click on an empty stretch of a track lane at time t. */
export function laneMenu(e: Pt, t: number, param?: string): void {
  const st = getState()
  const def = param != null ? PARAM_MAP[param] : undefined
  const tf = Math.round(t * st.project.fps) / st.project.fps
  openContextMenu(e, [
    param != null && {
      label: `Add key at ${fmtT(tf)}`, icon: Diamond, onSelect: () => {
        const s = getState(), list = s.project.tracks[param] ?? []
        const v = evaluateTrack(list, tf, def?.angle === true) ?? s.project.values[param] ?? 0
        s.insertKeys([{ param, t: tf, v, interp: 'smooth' }])
      },
    },
    { label: `Paste at ${fmtT(tf)}`, icon: ClipboardPaste, disabled: !canPaste(), onSelect: () => pasteKeys(tf) },
    { label: 'Move playhead here', icon: Clock, onSelect: () => getState().setUI({ time: tf, playing: false }) },
    'sep',
    { label: 'Key camera at playhead', icon: Diamond, shortcut: 'K', onSelect: keyCameraPose },
    { label: 'Select all keys', icon: ListChecks, shortcut: 'Ctrl+A', onSelect: () => selectAllKeys() },
  ])
}

export function selectAllKeys(): void {
  const tracks = getState().project.tracks
  getState().setUI({ selectedKeys: Object.entries(tracks).flatMap(([p, list]) => list.map(k => `${p}:${k.id}`)) })
}

/** Right-click on a track's name. */
export function trackMenu(e: Pt, param: string): void {
  const def = PARAM_MAP[param]
  const tracks = getState().project.tracks
  const n = tracks[param]?.length ?? 0
  openContextMenu(e, [
    { label: 'Select all keys', icon: ListChecks, onSelect: () => getState().setUI({ selectedKeys: (getState().project.tracks[param] ?? []).map(k => `${param}:${k.id}`), selectedParam: param }) },
    { label: 'Show in curves', icon: LineChart, onSelect: () => getState().setUI({ timelineView: 'curves', selectedParam: param }) },
    'sep',
    { label: 'Interpolation', icon: Spline, submenu: INTERPS.map(i => ({ label: i.label, onSelect: () => getState().patchKeys((getState().project.tracks[param] ?? []).map(k => `${param}:${k.id}`), { interp: i.value }) })) },
    'sep',
    { label: 'Clear track', icon: Eraser, danger: true, onSelect: () => confirmDelete(`Clear all ${n} keys on ${def?.label ?? param}?`, () => getState().clearTrack(param), 'Clear') },
  ], def?.label ?? param)
}

// ---- viewport -----------------------------------------------------------------

const rc = new Raycaster()
let rightDown: { x: number; y: number } | null = null
/** remember where the right button went down, so a right-drag (orbit pan) doesn't open the menu */
export function noteViewportPointer(e: React.PointerEvent): void { if (e.button === 2) rightDown = { x: e.clientX, y: e.clientY } }

function ndcOf(el: HTMLElement, x: number, y: number): Vector2 {
  const r = el.getBoundingClientRect()
  // through the lens: the camera's NDC of what is drawn under the cursor
  return viewNdc(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1)
}

export function viewportMenu(e: React.MouseEvent<HTMLElement>): void {
  const st = getState()
  if (rightDown != null && Math.hypot(e.clientX - rightDown.x, e.clientY - rightDown.y) > 4) { e.preventDefault(); rightDown = null; return }
  rightDown = null
  if (st.ui.pointerLocked || st.ui.exporting) { e.preventDefault(); return }
  const el = e.currentTarget
  const { clientX, clientY } = e
  const ndc = ndcOf(el, clientX, clientY)
  const cam = runtime.camera ?? runtime.rig
  // what's under the cursor
  let dist = runtime.pickDistance(ndc.x, ndc.y)
  let hitGeo: { lon: number; lat: number; alt: number } | null = null
  if (cam != null && runtime.tiles != null) {
    rc.setFromCamera(ndc, cam)
    const hit = rc.intersectObject(runtime.tiles.group, true)[0]
    if (hit != null) { hitGeo = ecefToGeo(hit.point); dist ??= hit.distance }
  }
  const hasDist = dist != null && Number.isFinite(dist)
  const p = st.project
  const camKeys = ['lon', 'lat', 'alt', 'heading', 'pitch'].some(id => (p.tracks[id]?.length ?? 0) > 0)
  openContextMenu(e, [
    { label: 'Place flock here', icon: Bird, onSelect: () => placeLifeAt(el, clientX, clientY, 'birds') },
    { label: 'Place aircraft here', icon: Plane, onSelect: () => placeLifeAt(el, clientX, clientY, 'aircraft') },
    'sep',
    { label: 'Add label here', icon: Tag, disabled: hitGeo == null, onSelect: () => { if (hitGeo != null) addLabelAt(hitGeo) } },
    { label: 'Outline this building', icon: Box, disabled: hitGeo == null, onSelect: () => { if (hitGeo != null) void outlineBuildingAt(hitGeo) } },
    'sep',
    {
      label: hasDist ? `Focus here · ${fmtDistance(dist!)}` : 'Focus here', icon: Focus, shortcut: 'Ctrl+click', disabled: !hasDist, onSelect: () => {
        const s = getState()
        if (s.project.focusMode !== 'manual') s.set(() => ({ focusMode: 'manual' }), false)
        s.setValue('focus', dist!)
        s.setUI({ status: `Focused at ${fmtDistance(dist!)}` })
      },
    },
    p.focusMode === 'auto' && {
      label: 'Move AF point here', icon: Crosshair, onSelect: () => {
        getState().set(() => ({ afPoint: [Math.max(-0.95, Math.min(0.95, ndc.x)), Math.max(-0.95, Math.min(0.95, ndc.y))] }))
      },
    },
    {
      label: 'Set subject here', icon: MapPin, shortcut: 'Alt+click', disabled: hitGeo == null, onSelect: () => {
        const g = hitGeo!
        getState().set(q => ({ subject: { lon: g.lon, lat: g.lat, alt: g.alt }, values: { ...q.values, tLon: g.lon, tLat: g.lat, tAlt: g.alt } }))
        getState().setUI({ status: `Subject set · ${fmtHeight(g.alt)}` })
      },
    },
    'sep',
    { label: 'Key camera', icon: Diamond, shortcut: 'K', onSelect: keyCameraPose },
    { label: 'Return to timeline camera', icon: RotateCcw, disabled: !camKeys && !runtime.poseOffKey, onSelect: () => { runtime.forceApply = true; getState().setUI({}) } },
    { label: st.ui.viewMode === 'orbit' ? 'First-person view' : 'Orbit view', icon: st.ui.viewMode === 'orbit' ? Plane : Orbit, onSelect: () => getState().setUI({ viewMode: st.ui.viewMode === 'orbit' ? 'fpv' : 'orbit' }) },
    {
      label: 'Preview quality', icon: Eye, submenu: [1, 0.75, 0.5, 0.35].map(s => ({ label: `${Math.round(s * 100)}%`, checked: st.ui.previewScale === s, onSelect: () => getState().setUI({ previewScale: s }) })),
    },
    { label: st.ui.showLifeMarkers ? 'Hide placed markers' : 'Show placed markers', icon: st.ui.showLifeMarkers ? EyeOff : Eye, disabled: (p.placedLife ?? []).length === 0, onSelect: () => getState().setUI({ showLifeMarkers: !st.ui.showLifeMarkers }) },
  ])
}

// ---- placed flocks and aircraft -----------------------------------------------

export function removePlacedLife(id: number): void {
  const l = getState().project.placedLife?.find(x => x.id === id)
  if (l == null) return
  confirmDelete(`Remove ${typeLabel(l.kind, l.type).toLowerCase()}?`, () => {
    const st = getState()
    st.set(q => ({ placedLife: (q.placedLife ?? []).filter(x => x.id !== id) }))
    if (st.ui.lifeFocus === id) st.setUI({ lifeFocus: null })
    if (st.ui.placeLifeId === id) cancelPlacing()
  }, 'Remove')
}

export function duplicatePlacedLife(id: number): void {
  const st = getState()
  const l = st.project.placedLife?.find(x => x.id === id)
  if (l == null) return
  // beside the original (across its track for aircraft), so both stay visible
  const side = l.kind === 'aircraft' ? ((l.heading + 90) * Math.PI) / 180 : Math.PI / 4
  const d = l.kind === 'aircraft' ? Math.max(150, l.height * 0.3) : 120
  const g = offsetGeo(l.lon, l.lat, Math.sin(side) * d, Math.cos(side) * d)
  const copy: PlacedLife = { ...l, id: 1 + Math.floor(Math.random() * 2_000_000_000), lon: g.lon, lat: g.lat }
  st.set(q => {
    const list = q.placedLife ?? []
    const at = list.findIndex(x => x.id === id)
    return { placedLife: [...list.slice(0, at + 1), copy, ...list.slice(at + 1)] }
  })
  st.setUI({ status: `Duplicated ${typeLabel(l.kind, l.type).toLowerCase()}` })
}

export function placedLifeMenu(e: Pt, id: number): void {
  const st = getState()
  const l = st.project.placedLife?.find(x => x.id === id)
  if (l == null) return
  const moving = st.ui.placeLifeId === id
  openContextMenu(e, [
    { label: moving ? 'Cancel move' : 'Move', icon: Move, onSelect: () => (moving ? cancelPlacing() : startPlacing(l.kind, l.id)) },
    { label: 'Duplicate', icon: CopyPlus, onSelect: () => duplicatePlacedLife(id) },
    l.kind === 'aircraft' && { label: 'Overhead at playhead', icon: Clock, onSelect: () => getState().set(q => ({ placedLife: (q.placedLife ?? []).map(x => (x.id === id ? { ...x, t0: getState().ui.time } : x)) })) },
    'sep',
    { label: 'Remove', icon: Trash2, danger: true, onSelect: () => removePlacedLife(id) },
  ], `${typeLabel(l.kind, l.type)} · ${fmtHeight(l.height)}`)
}

// ---- presets ------------------------------------------------------------------

export function presetMenu(e: Pt, preset: QuickPreset): void {
  openContextMenu(e, [
    { label: 'Apply', icon: Play, onSelect: () => applyPreset(preset) },
    { label: 'Apply in a new shot', icon: CopyPlus, disabled: getState().ui.exporting || getState().ui.recording, onSelect: () => { addShot(true); applyPreset(preset) } },
  ], preset.name)
}


// ---- locations ------------------------------------------------------------------

export function locationMenu(e: Pt, loc: Location): void {
  const busy = getState().ui.exporting || getState().ui.recording
  openContextMenu(e, [
    { label: 'Go here', icon: MapPin, onSelect: () => goToLocation(loc) },
    { label: 'Go here in a new shot', icon: CopyPlus, disabled: busy, onSelect: () => { addShot(false); goToLocation(loc) } },
  ], loc.name)
}
