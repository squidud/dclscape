// A project as it was read from a file, with whatever is missing or damaged in
// it put back to its default. One bad value would otherwise take the whole
// window down, and the project kept for the next start would do so again.

import type { Annotation, OutlineLook } from '../render/annotations'
import type { ExportOptions } from '../render/exporter'
import { SPHERICAL_BASE, type LensSpec } from '../lib/lenses'
import type { Interp, Keyframe, Tracks } from '../lib/timeline'
import type { PlacedLife } from '../sim/traffic'
import type { Project, SearchArea } from './store'

type Loose = Record<string, unknown>
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const numbers = (o: Loose, names: string[]): boolean => names.every(n => isNumber(o[n]))

const WAYS: Record<Interp, true> = { smooth: true, linear: true, ease: true, easeIn: true, easeOut: true, hold: true, bezier: true }

/** Settings that are one of a few words: another word has no picture. */
const WORDS: { [K in keyof Project]?: Project[K] extends string ? Record<Project[K], true> : never } = {
  exposureMode: { auto: true, aperture: true, shutter: true, manual: true },
  focusMode: { auto: true, manual: true, target: true, infinity: true },
  aimMode: { free: true, target: true },
  lighting: { physical: true, baked: true },
  displayTransform: { camera: true, agx: true, aces: true, 'filmic-soft': true },
  monitor: { display: true, log: true },
  dirt: { clean: true, light: true, dusty: true, smudged: true, fingerprint: true, droplets: true, raindrops: true },
  cloudType: { cumulus: true, stratus: true, cumulonimbus: true, cirrus: true },
  showGuides: { none: true, thirds: true, center: true, safe: true },
}

/** What parts that may be left out are, where they are there. */
type Kinds<T> = { [K in keyof T]?: 'string' | 'number' | 'boolean' }
const LOOK: Kinds<OutlineLook> = { color: 'string', width: 'number', opacity: 'number', under: 'boolean', dash: 'string', glow: 'number', fill: 'number' }
const EXPORT: Kinds<ExportOptions> = { format: 'string', start: 'number', end: 'number', motionSamples: 'number', waitForTiles: 'boolean', tileQuality: 'number', warmup: 'number' }
const LABEL: Kinds<Annotation> = { outline: 'string', wireAngle: 'number', fade: 'number', textSize: 'number' }
const LENS: Kinds<LensSpec> = { coverage: 'number', coating: 'string', tiltMax: 'number', shiftMax: 'number', housing: 'string', distortionTele: 'number', basis: 'string' }
function parts(o: Loose, kinds: Record<string, string | undefined>, bad: () => void): void {
  for (const k in kinds) if (o[k] !== undefined && (typeof o[k] !== kinds[k] || (kinds[k] === 'number' && !isNumber(o[k])))) { bad(); delete o[k] }
}

/** `v` where it is of the same kind as `like`, which stands in for it otherwise; objects part by part */
function fit<T>(v: unknown, like: T, bad: () => void): T {
  if (v === undefined) return like
  if (isObject(like) && isObject(v)) {
    const out: Loose = { ...v }
    for (const k in like) out[k] = fit(v[k], (like as Loose)[k], bad)
    return out as T
  }
  if (isNumber(like) ? isNumber(v) : typeof v === typeof like && !isObject(like) && !Array.isArray(like)) return v as T
  bad()
  return like
}

function keys(list: unknown, bad: () => void): Keyframe[] {
  if (!Array.isArray(list)) { bad(); return [] }
  const ids = new Set<string>(), out: Keyframe[] = []
  for (const k of list as unknown[]) {
    if (!isObject(k) || !numbers(k, ['t', 'v']) || typeof k.id !== 'string' || ids.has(k.id)) { bad(); continue }
    ids.add(k.id)
    const key = { ...k } as unknown as Keyframe
    if (!(key.interp in WAYS)) { bad(); key.interp = 'smooth' }
    for (const side of ['hi', 'ho'] as const) if (key[side] !== undefined && !(Array.isArray(key[side]) && key[side].length === 2 && key[side].every(isNumber))) { bad(); delete key[side] }
    out.push(key)
  }
  return out.sort((a, b) => a.t - b.t)
}

const isPoint = (p: unknown): boolean => Array.isArray(p) && p.length === 2 && p.every(isNumber)
const isBox = (b: unknown): boolean => isObject(b) && numbers(b, ['base', 'top']) && Array.isArray(b.corners) && b.corners.length >= 3 && b.corners.every(isPoint)

function label(a: Loose, bad: () => void): Annotation | null {
  if (typeof a.id !== 'string' || !numbers(a, ['lon', 'lat', 'alt'])) { bad(); return null }
  const out = { ...a, ...fit(a, { text: '', sub: '', style: 'pin' }, bad) } as unknown as Annotation
  for (const t of ['t0', 't1'] as const) if (!isNumber(out[t])) { if (out[t] != null) bad(); out[t] = null }
  if (a.box != null && !isBox(a.box)) { bad(); delete out.box }
  parts(out as unknown as Loose, LABEL, bad)
  if (a.look !== undefined) if (isObject(a.look)) { const look = { ...a.look }; parts(look, LOOK, bad); out.look = look } else { bad(); delete out.look }
  return out
}

const each = <T>(list: unknown, one: (o: Loose) => T | null, bad: () => void): T[] => {
  if (!Array.isArray(list)) { if (list !== undefined) bad(); return [] }
  return (list as unknown[]).flatMap(o => { if (!isObject(o)) { bad(); return [] } const r = one(o); return r == null ? [] : [r] })
}

/** `defaults`: a new project. `bad` is called for each part that was there but could not be used. */
export function sound(read: Partial<Project>, defaults: Project, bad: () => void = () => {}): Project {
  const { tracks, annotations, placedLife, customLenses, searchArea, afPoint, values, ...plain } = read
  const like: Partial<Project> = { ...defaults }
  for (const k of ['tracks', 'annotations', 'placedLife', 'customLenses', 'searchArea', 'afPoint', 'values'] as const) delete like[k]
  const out = fit(plain, like, bad) as Project
  if (!['google', 'ion', 'url', 'splat'].includes(out.source.type)) { bad(); out.source.type = defaults.source.type }
  for (const [k, words] of Object.entries(WORDS) as [keyof Project, Loose][]) if (!((out[k] as string) in words)) { bad(); (out as unknown as Loose)[k] = defaults[k] }
  // (settings with no default of their own)
  if (out.outlineLook !== undefined) if (isObject(out.outlineLook)) { out.outlineLook = { ...out.outlineLook }; parts(out.outlineLook as Loose, LOOK, bad) } else { bad(); delete out.outlineLook }
  if (out.exportSettings !== undefined) {
    let ok = isObject(out.exportSettings) && typeof out.exportSettings.format === 'string'
    if (ok) parts({ ...out.exportSettings } as Loose, EXPORT, () => { ok = false })
    if (!ok) { bad(); delete out.exportSettings }
  }
  if (!(out.duration > 0)) { bad(); out.duration = defaults.duration }
  if (!(out.fps > 0)) { bad(); out.fps = defaults.fps }
  out.duration = Math.min(3600, out.duration); out.fps = Math.min(240, out.fps)

  out.values = { ...defaults.values }
  for (const [k, v] of Object.entries(isObject(values) ? values : {})) if (isNumber(v)) out.values[k] = v; else bad()
  if (values !== undefined && !isObject(values)) bad()

  out.tracks = {}
  if (tracks !== undefined && !isObject(tracks)) bad()
  for (const [id, list] of Object.entries(isObject(tracks) ? tracks as Tracks : {})) { const k = keys(list, bad); if (k.length > 0) out.tracks[id] = k }

  out.annotations = each(annotations, a => label(a, bad), bad)
  out.placedLife = each(placedLife, l => {
    if (isNumber(l.id) && typeof l.type === 'string' && (l.kind === 'birds' || l.kind === 'aircraft') && numbers(l, ['lon', 'lat', 'groundAlt', 'height', 'heading', 't0'])) return l as unknown as PlacedLife
    bad(); return null
  }, bad)
  out.customLenses = each(customLenses, l => {
    if (typeof l.id === 'string' && typeof l.name === 'string' && numbers(l, ['focalMin', 'focalMax'])) { const lens = fit(l, SPHERICAL_BASE as unknown as Loose, bad); parts(lens, LENS, bad); return lens as unknown as LensSpec }
    bad(); return null
  }, bad)
  out.searchArea = null
  if (searchArea != null) {
    const a = searchArea as unknown
    if (isObject(a) && typeof a.name === 'string' && numbers(a, ['lon', 'lat']) && Array.isArray(a.rings) && a.rings.every(r => Array.isArray(r) && r.every(isPoint))) out.searchArea = a as unknown as SearchArea
    else bad()
  }
  out.afPoint = defaults.afPoint
  if (afPoint !== undefined) if (isPoint(afPoint)) out.afPoint = afPoint; else bad()
  // (always in one order: what counts as unsaved is told from the text)
  return Object.fromEntries(Object.keys({ ...defaults, ...out }).map(k => [k, out[k as keyof Project]])) as unknown as Project
}
