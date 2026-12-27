import { create } from 'zustand'
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware'

// The project autosave used to serialize and rewrite the whole project to
// localStorage on almost every change (every frame while flying). Coalesce
// writes: stringify and store at most every 400 ms, and always flush when the
// page hides or closes.
let flushPending: () => void = () => {}
/** Put changes still waiting for the throttle into localStorage now. */
export const flushStore = (): void => flushPending()

function throttledStorage<S>(): PersistStorage<S> {
  const pending = new Map<string, StorageValue<S>>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let full = false
  const flush = (): void => {
    timer = null
    const was = full
    full = false
    // no room: the last copy that fitted stays
    for (const [k, v] of pending) { try { localStorage.setItem(k, JSON.stringify(v)) } catch { full = true } }
    pending.clear()
    if (full && !was) getState().setUI({ status: 'This project is too big to be kept without a file. Save it: ' + kbd('Ctrl+S') })
  }
  flushPending = flush
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
  }
  return {
    getItem: k => {
      const hit = pending.get(k)
      if (hit != null) return hit
      const text = localStorage.getItem(k)
      return text == null ? null : JSON.parse(text) as StorageValue<S>
    },
    setItem: (k, v) => { pending.set(k, v); if (timer == null) timer = setTimeout(flush, 400) },
    removeItem: k => { pending.delete(k); localStorage.removeItem(k) },
  }
}

import { kbd } from '../lib/keys'
import type { LensSpec } from '../lib/lenses'
import type { Interp, Keyframe, ParamValues, Tracks } from '../lib/timeline'
import { inRange, sortKeys, upsertKey, newKeyId, toHandles, placeKey, mateOf, PARAM_MAP } from '../lib/timeline'
import { LOCATIONS } from '../lib/locations'
import { LEGACY_SHAKE_TO_RIG } from '../sim/rigs'
import type { ExportOptions } from '../render/exporter'
import type { PlacedLife } from '../sim/traffic'
import type { Annotation, OutlineLook } from '../render/annotations'
import { getSettings } from './settings'
import { sound } from './sound'

export type SourceType = 'google' | 'ion' | 'url'
export type ExposureMode = 'auto' | 'aperture' | 'shutter' | 'manual'
export type FocusMode = 'auto' | 'manual' | 'target' | 'infinity'
export type AimMode = 'free' | 'target'
export type LightingModel = 'physical' | 'baked'
export type MonitorMode = 'display' | 'log'
/** 'camera': the chosen camera's own measured colour (lib/looks.ts), AgX when it has none */
export type DisplayTransform = 'camera' | 'agx' | 'aces' | 'filmic-soft'
export type DirtPreset = 'clean' | 'light' | 'dusty' | 'smudged' | 'fingerprint' | 'droplets' | 'raindrops'
export type PreviewMode = 'final' | 'fast' | 'unlit' | 'normals' | 'depth' | 'wire'
export type Overlay = 'none' | 'falsecolor' | 'zebra' | 'peaking'
export type ViewMode = 'fpv' | 'orbit'
export interface SearchArea { name: string; lon: number; lat: number; rings: [number, number][][] }

export interface Project {
  name: string
  exportSettings?: Omit<ExportOptions, 'directory' | 'outputName'>
  source: { type: SourceType; googleKey: string; ionToken: string; ionAsset: string; url: string }
  locationName: string
  subject: { lon: number; lat: number; alt: number }
  bodyId: string
  lensId: string
  customLenses: LensSpec[]
  exposureMode: ExposureMode
  shutterAngle: number
  wbAuto: boolean
  tint: number
  focusMode: FocusMode
  aimMode: AimMode
  presetClearance: boolean
  shakeId: string
  shakeMix: { drift: number; sway: number; buzz: number }
  shakeSeed: number
  dayOfYear: number
  year: number
  stars: boolean
  cloudType: 'cumulus' | 'stratus' | 'cumulonimbus' | 'cirrus'
  lighting: LightingModel
  displayTransform: DisplayTransform
  monitor: MonitorMode
  logFormat: string
  bloom: number // lens scatter (veiling halo)
  dirt: DirtPreset
  dirtAmount: number
  /** Raindrops lens dirt: how many drops are on the glass, 0..1 */
  dropAmount: number
  /** raindrops on the lens: how fast they land and run (1 = real time) */
  dropSpeed?: number
  glare: number // diffraction glare strength multiplier
  /** artificial light at night (street lights, windows, sky glow): 0 off, 1 physical */
  cityLights?: number
  /** cast sun shadows from the 3D tiles (default on) */
  sunShadows?: boolean
  /** animated, reflective water on the tiles' water (default on) */
  liveWater?: boolean
  grain: number
  sharpen: number
  // base (un-keyed) values of every animatable parameter
  values: ParamValues
  tracks: Tracks
  duration: number
  fps: number
  resolutionId: string
  showGuides: 'none' | 'thirds' | 'center' | 'safe'
  burnAttribution: boolean
  rigId: string
  /** simulate the body's in-camera processing & codec (consumer cameras) */
  codecSim: boolean
  searchArea: SearchArea | null
  showOutline: boolean
  birdSpecies: string
  /** bird flocks and aircraft placed by hand; they fly on by themselves */
  placedLife: PlacedLife[]
  /** labels, callouts, titles and building boxes anchored in the scene (drawn into renders) */
  annotations: Annotation[]
  /** how building outlines are drawn unless an outline sets its own */
  outlineLook?: Partial<OutlineLook>
  /** draw the labels into MP4 / 8-bit PNG / JPEG renders */
  labelsBurn: boolean
  /** image sequences: also write the labels as a transparent PNG pass (EXR and log always get one instead of burning) */
  labelsPass: boolean
  /** export 2D track data (JSON + CSV) of the labels */
  labelsTrack?: boolean
  contrails: boolean
  trafficSeed: number
  /** navigation speed multiplier while flying (not physical) */
  flySpeed: number
  /** autofocus point in NDC (-1..1), set by tapping the view */
  afPoint: [number, number]
}

export const DEFAULT_VALUES: ParamValues = {
  lon: LOCATIONS[0].pose.lon, lat: LOCATIONS[0].pose.lat, alt: LOCATIONS[0].pose.alt,
  heading: LOCATIONS[0].pose.heading, pitch: LOCATIONS[0].pose.pitch, roll: 0,
  tLon: LOCATIONS[0].subject.lon, tLat: LOCATIONS[0].subject.lat, tAlt: LOCATIONS[0].subject.alt,
  focal: 12.3, tstop: 2.8, focus: 1000, lensTilt: 0, lensShift: 0, tsRotate: 0, evComp: 0, iso: 100, nd: 0, kelvin: 5600,
  timeOfDay: 16.5, coverage: 0.3, haze: 0.15, fog: 0, rain: 0, snow: 0, snowVis: 1, snowFlakes: 1, snowCover: 0, lightning: 0, wind: 0.3, shake: 1, bounce: 1, cloudSpeed: 1, waveHeight: 1, waveDir: 90, waveSpeed: 1, waterReflect: 1, glassReflect: 1, glassGlint: 1, glassMirror: 1, glassFar: 1, groundSpeed: 1, airSpeed: 1, birds: 0.35, aircraft: 0.5, cars: 0.5, transit: 0.6, freight: 0.5,
}

/** Projects from before 0.7.10 may show a 3D scan instead of a map; what the file says about the scan stays in it, unused. */
export const mapSource = (s: Project['source']): Project['source'] =>
  (s.type as string) !== 'splat' ? s : { ...s, type: s.googleKey === '' && s.ionToken !== '' ? 'ion' : 'google' }

/** no map can load yet: the chosen source has no key or address */
export const needsMap = (s: Project['source']): boolean =>
  s.type === 'google' ? s.googleKey === '' : s.type === 'ion' ? s.ionToken === '' : s.url === ''

export const defaultProject = (): Project => ({
  name: 'Untitled Shot',
  source: { type: 'google', googleKey: '', ionToken: '', ionAsset: '2275207', url: '' },
  locationName: LOCATIONS[0].name,
  subject: { ...LOCATIONS[0].subject },
  bodyId: 'dji-mavic3-pro',
  lensId: 'dji-mavic3-24',
  customLenses: [],
  exposureMode: 'auto',
  shutterAngle: 180,
  wbAuto: false,
  tint: 0,
  focusMode: 'auto',
  aimMode: 'free',
  presetClearance: false,
  shakeId: 'drone-pro',
  shakeMix: { drift: 1, sway: 1, buzz: 1 },
  shakeSeed: 7,
  dayOfYear: 172,
  year: 2026,
  stars: true,
  cloudType: 'cumulus',
  lighting: 'physical',
  displayTransform: 'camera',
  monitor: 'display',
  logFormat: 'slog3',
  bloom: 0.5,
  dirt: 'clean',
  dirtAmount: 0.5,
  dropAmount: 0.5,
  dropSpeed: 1,
  glare: 1,
  cityLights: 1,
  grain: 0.5,
  sharpen: 0.3,
  values: { ...DEFAULT_VALUES },
  tracks: {},
  duration: getSettings().defaultDuration,
  fps: getSettings().defaultFps,
  resolutionId: getSettings().defaultResolutionId,
  showGuides: 'none',
  burnAttribution: true,
  rigId: 'gimbal-pro',
  codecSim: true,
  searchArea: null,
  showOutline: true,
  birdSpecies: 'auto',
  placedLife: [],
  annotations: [],
  labelsBurn: true,
  labelsPass: false,
  contrails: true,
  trafficSeed: 1,
  flySpeed: 1,
  afPoint: [0, 0],
})

export type RightTab = 'camera' | 'lens' | 'motion' | 'environment' | 'output'
export type LeftTab = 'presets' | 'locations' | 'source'

export interface ShotEntry {
  id: string
  time: number
  project: Project
}

export interface Production {
  id: string
  name: string
  active: string
  shots: ShotEntry[]
}

interface UIState {
  time: number
  playing: boolean
  loop: boolean
  selectedKeys: string[] // `${param}:${keyId}`
  selectedParam: string | null
  timelineView: 'dopesheet' | 'curves' | 'path'
  rightTab: RightTab
  leftTab: LeftTab
  lensEditor: boolean
  cameraLibrary: boolean
  exportOpen: boolean
  pilot: boolean // WASD fly mode
  autoKey: boolean
  status: string
  /** 3D tiles still to load (downloading + parsing + queued); 0 = loaded */
  tilesPending: number
  /** most tiles pending during the current load, for its progress bar */
  tilesPeak: number
  exporting: boolean
  previewMode: PreviewMode
  overlay: Overlay
  previewScale: number // 0.35..1 render scale while editing
  viewMode: ViewMode
  recording: boolean // flight recording into keyframes
  pointerLocked: boolean
  /** click-to-focus tool active */
  focusPick: boolean
  /** export dialog opens on the still-image tab */
  exportStill: boolean
  /** next click in the view places a bird flock or aircraft */
  placeLife: null | 'birds' | 'aircraft'
  /** placing moves this existing item instead of adding one */
  placeLifeId: number | null
  /** placed item highlighted in the view (list row hovered) */
  lifeFocus: number | null
  /** draw markers for placed flocks/aircraft over the view (never rendered) */
  showLifeMarkers: boolean
  /** label / building box selected in the Labels list (highlighted in the view) */
  selectedAnnotation: string | null
  /** what the label tools are doing ("Finding the building…") or the last problem, shown in the Labels list */
  annotationStatus: string
}

interface Store {
  project: Project
  production: Production | null
  savedSignature: string | null
  /** the project file on disk that Save (Ctrl+S) writes to; null until saved or opened from a file (desktop app only) */
  filePath: string | null
  ui: UIState
  past: Project[]
  future: Project[]
  set: (fn: (p: Project) => Partial<Project>, history?: boolean) => void
  setValue: (id: string, v: number, history?: boolean) => void
  setUI: (patch: Partial<UIState>) => void
  undo: () => void
  redo: () => void
  addKey: (param: string, t: number, v: number, interp?: Interp) => void
  /** several keys in one undo step; `eps` = how close an existing key must be to be replaced */
  addKeys: (entries: { param: string; v: number }[], t: number, eps?: number) => void
  removeKeys: (refs: string[]) => void
  moveKeys: (refs: string[], dt: number) => void
  setKey: (param: string, keyId: string, patch: Partial<Keyframe>) => void
  /** patch several keys ("param:id") in one undo step */
  patchKeys: (refs: string[], patch: Partial<Omit<Keyframe, 'id'>>) => void
  /** add keys (replacing any within half a frame on the same track) in one undo step; selects them */
  insertKeys: (keys: ({ param: string } & Omit<Keyframe, 'id'>)[]) => void
  clearTrack: (param: string) => void
  replaceTracks: (tracks: Tracks, history?: boolean) => void
  loadProject: (p: Project) => void
}

const MAX_HISTORY = 120

/** choosing what is already chosen is nothing to undo */
const same = (a: Project, b: Project): boolean =>
  (Object.keys(b) as (keyof Project)[]).every(k => a[k] === b[k] || JSON.stringify(a[k]) === JSON.stringify(b[k]))

// A gesture is one undo step: its first change records history, the rest update
// in place. It lasts until the pointer is let go (dragging a slider), the key is
// (holding an arrow key), or the field is left (typing, picking a colour).
let gesture: 'off' | 'open' | 'taken' = 'off'
let ending: AbortController | null = null
export function beginGesture(until: 'pointerup' | 'keyup' | 'focusout' = 'pointerup'): void {
  ending?.abort()
  const mine = ending = new AbortController()
  gesture = 'open'
  const end = (): void => { if (!mine.signal.aborted) { gesture = 'off'; mine.abort() } }
  // (a slider settles on its last value just after the pointer is let go)
  const later = (): void => { setTimeout(end) }
  if (until === 'pointerup') for (const e of ['pointerup', 'pointercancel']) window.addEventListener(e, later, { signal: mine.signal, capture: true })
  else window.addEventListener(until, end, { signal: mine.signal, capture: true })
}

/** after an undo in the middle of a gesture, its next change is a step again: it would be lost otherwise */
const again = (): void => { if (gesture === 'taken') gesture = 'open' }

/** Everything `change` does is one undo step of its own. */
export function oneStep(change: () => void): void {
  const was = gesture
  gesture = 'open'
  try { change() } finally { gesture = was }
}

export const useStore = create<Store>()(
  persist(
    (set, get) => {
      const commit = (next: Project, history = true): void => {
        const { project, past } = get()
        if (history && (gesture === 'taken' || same(project, next))) history = false
        else if (history && gesture === 'open') gesture = 'taken'
        if (history) set({ project: next, past: [...past.slice(-MAX_HISTORY), project], future: [] })
        else set({ project: next })
      }
      return {
        project: defaultProject(),
        production: null,
        savedSignature: null,
        filePath: null,
        ui: {
          time: 0, playing: false, loop: true, selectedKeys: [], selectedParam: null, timelineView: 'dopesheet',
          rightTab: 'camera', leftTab: 'presets', lensEditor: false, cameraLibrary: false, exportOpen: false,
          pilot: false, autoKey: false, status: '', tilesPending: 0, tilesPeak: 0, exporting: false,
          previewMode: 'final', overlay: 'none', previewScale: getSettings().previewScale, viewMode: 'fpv', recording: false, pointerLocked: false, focusPick: false, exportStill: false, placeLife: null, placeLifeId: null, lifeFocus: null, showLifeMarkers: true, selectedAnnotation: null, annotationStatus: '',
        },
        past: [],
        future: [],
        set: (fn, history = true) => commit({ ...get().project, ...fn(get().project) }, history),
        setValue: (id, v, history = true) => {
          const { project, ui } = get()
          // With auto-key on, or when the param already animates, write a key.
          if (ui.autoKey || (project.tracks[id]?.length ?? 0) > 0) {
            commit({ ...project, values: { ...project.values, [id]: v }, tracks: { ...project.tracks, [id]: upsertKey(project.tracks[id], ui.time, v, undefined, undefined, PARAM_MAP[id]?.angle === true) } }, history)
          } else {
            commit({ ...project, values: { ...project.values, [id]: v } }, history)
          }
        },
        setUI: patch => set({ ui: { ...get().ui, ...patch } }),
        undo: () => {
          const { past, project, future } = get()
          if (past.length === 0) return
          again()
          set({ project: past[past.length - 1], past: past.slice(0, -1), future: [project, ...future] })
        },
        redo: () => {
          const { past, project, future } = get()
          if (future.length === 0) return
          again()
          set({ project: future[0], future: future.slice(1), past: [...past, project] })
        },
        addKey: (param, t, v, interp) => {
          const p = get().project
          commit({ ...p, tracks: { ...p.tracks, [param]: upsertKey(p.tracks[param], t, v, interp, undefined, PARAM_MAP[param]?.angle === true) } })
        },
        addKeys: (entries, t, eps) => {
          const p = get().project
          const tracks: Tracks = { ...p.tracks }
          for (const { param, v } of entries) {
            const list = tracks[param] ?? []
            // replace the nearest key within eps (keeps its time and easing)
            let best = -1, bd = Infinity
            list.forEach((k, i) => { const d = Math.abs(k.t - t); if (d < bd) { bd = d; best = i } })
            if (best >= 0 && bd <= (eps ?? 1 / 120)) tracks[param] = list.map((k, i) => (i === best ? { ...k, v } : k))
            else tracks[param] = upsertKey(list, t, v, undefined, undefined, PARAM_MAP[param]?.angle === true)
          }
          commit({ ...p, tracks })
        },
        removeKeys: refs => {
          const p = get().project
          const tracks: Tracks = { ...p.tracks }
          for (const ref of refs) {
            const [param, id] = ref.split(':')
            tracks[param] = (tracks[param] ?? []).filter(k => k.id !== id)
            if (tracks[param].length === 0) delete tracks[param]
          }
          commit({ ...p, tracks })
          set({ ui: { ...get().ui, selectedKeys: [] } })
        },
        moveKeys: (refs, dt) => {
          const p = get().project
          const tracks: Tracks = { ...p.tracks }
          const byParam = new Map<string, Set<string>>()
          refs.forEach(r => {
            const [param, id] = r.split(':')
            if (!byParam.has(param)) byParam.set(param, new Set())
            byParam.get(param)!.add(id)
          })
          byParam.forEach((ids, param) => {
            tracks[param] = sortKeys((tracks[param] ?? []).map(k => (ids.has(k.id) ? { ...k, t: Math.max(0, k.t + dt) } : k)))
          })
          commit({ ...p, tracks })
        },
        setKey: (param, keyId, patch) => {
          const p = get().project
          if (patch.v != null) patch = { ...patch, v: inRange(param, patch.v) }
          commit({ ...p, tracks: { ...p.tracks, [param]: sortKeys((p.tracks[param] ?? []).map(k => (k.id === keyId ? { ...k, ...patch } : k))) } })
        },
        patchKeys: (refs, patch) => {
          const p = get().project
          const tracks: Tracks = { ...p.tracks }
          const byParam = new Map<string, Set<string>>()
          for (const r of refs) { const [param, id] = r.split(':'); if (!byParam.has(param)) byParam.set(param, new Set()); byParam.get(param)!.add(id) }
          byParam.forEach((ids, param) => {
            if (tracks[param] == null) return
            // curve handles start from the shape the segment has now
            if (patch.interp === 'bezier') tracks[param] = toHandles(tracks[param], ids, PARAM_MAP[param]?.angle === true, mateOf(p.tracks, param))
            tracks[param] = sortKeys(tracks[param].map(k => (ids.has(k.id) ? { ...k, ...patch } : k)))
          })
          commit({ ...p, tracks })
        },
        insertKeys: keys => {
          const p = get().project
          const tracks: Tracks = { ...p.tracks }
          const eps = 0.5 / p.fps
          const refs: string[] = []
          for (const { param, ...k } of keys) {
            const t = Math.max(0, k.t)
            const id = newKeyId()
            tracks[param] = placeKey((tracks[param] ?? []).filter(q => Math.abs(q.t - t) >= eps), { ...k, id, t }, PARAM_MAP[param]?.angle === true)
            refs.push(`${param}:${id}`)
          }
          commit({ ...p, tracks })
          set({ ui: { ...get().ui, selectedKeys: refs } })
        },
        clearTrack: param => {
          const p = get().project
          const tracks = { ...p.tracks }
          delete tracks[param]
          commit({ ...p, tracks })
        },
        replaceTracks: (tracks, history = true) => {
          const p = get().project
          // re-id to keep keys unique
          const fresh: Tracks = {}
          for (const [k, v] of Object.entries(tracks)) fresh[k] = sortKeys(v.map(x => ({ ...x, id: newKeyId() })))
          commit({ ...p, tracks: fresh }, history)
        },
        loadProject: proj => {
          commit(sound(proj, defaultProject()))
        },
      }
    },
    {
      // dev: ?sandbox keeps a throwaway project in its own storage slot so
      // testing never touches the real one
      name: import.meta.env.DEV && new URLSearchParams(location.search).has('sandbox') ? 'dclscape-sandbox' : 'dclscape-project',
      version: 1,
      storage: throttledStorage(),
      partialize: s => ({
        project: s.project, production: s.production, savedSignature: s.savedSignature, filePath: s.filePath,
        playhead: s.ui.time,
      }),
      merge: (persisted, current) => {
        const recovery = persisted as { project?: Partial<Project>; production?: Production; savedSignature?: string; filePath?: string | null; playhead?: number } | undefined
        const p = recovery?.project
        if (p == null) return current
        const project = sound(p, defaultProject())
        if (p.rigId == null && p.shakeId != null) project.rigId = LEGACY_SHAKE_TO_RIG[p.shakeId] ?? 'gimbal-pro'
        project.source = mapSource(project.source)
        const kept = recovery?.production
        const production = kept != null && Array.isArray(kept.shots) && kept.shots.every(s => s?.project?.source != null) && kept.shots.some(s => s.id === kept.active) ? kept : null
        return {
          ...current, project, production, savedSignature: recovery?.savedSignature ?? null, filePath: recovery?.filePath ?? null,
          ui: { ...current.ui, time: Math.min(project.duration, recovery?.playhead ?? 0) },
        }
      },
    },
  ),
)

export const getState = useStore.getState
