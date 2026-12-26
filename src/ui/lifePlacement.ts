// Hand placement of bird flocks and aircraft in the view.
//
// While a placement mode is on, the point under the cursor is turned into a
// draft (where the item would go, how high, which way an aircraft flies) and
// drawn live by LifeMarkers, so what you click is what you get:
// - Birds: click. The flock circles the spot, lifted clear of the rooftops
//   it would circle over.
// - Aircraft: click, or click and drag to set the direction of flight.
// - Clicking the sky puts the item out along that line of sight, at that height.
// - Shift keeps the mode on to place several. Esc cancels.

import { Raycaster, Vector3 } from 'three'
import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { ecefToGeo, enu, geoToECEF, offsetGeo, readPose } from '../lib/geo'
import { SPECIES, type PlacedLife } from '../sim/traffic'
import { viewNdc } from '../render/AnnotationLayer'

export type LifeKind = 'birds' | 'aircraft'

export const AIRCRAFT_TYPES = [
  { value: 'light', label: 'Light aircraft', height: 300 },
  { value: 'heli', label: 'Helicopter', height: 150 },
  { value: 'approach', label: 'Airliner on approach', height: 600 },
  { value: 'airliner', label: 'Airliner at cruise', height: 10500 },
]

/** How far a placed flock wanders from its spot (m); matches placedFlock's loop. */
export const FLOCK_RADIUS = 85

export function typeLabel(kind: LifeKind, type: string): string {
  if (kind === 'aircraft') return AIRCRAFT_TYPES.find(a => a.value === type)?.label ?? 'Aircraft'
  return SPECIES.find(s => s.id === type)?.name ?? 'Birds'
}

export function defaultHeight(kind: LifeKind, type: string): number {
  if (kind === 'aircraft') return AIRCRAFT_TYPES.find(a => a.value === type)?.height ?? 300
  const sp = SPECIES.find(s => s.id === type)
  return sp == null ? 30 : Math.round((sp.agl[0] + sp.agl[1]) / 2)
}

const _rc = new Raycaster()
const _a = new Vector3(), _b = new Vector3()
/** Highest surface (m, ellipsoidal) within `radius` of a point: rooftops a flock or aircraft must clear. */
function highestAround(lon: number, lat: number, radius: number): number | null {
  if (runtime.tiles == null) return null
  let top: number | null = null
  for (const r of [0, radius * 0.3, radius * 0.6, radius]) {
    for (let k = 0; k < (r === 0 ? 1 : 8); k++) {
      const g = offsetGeo(lon, lat, r * Math.sin(k * Math.PI / 4), r * Math.cos(k * Math.PI / 4))
      geoToECEF(g.lon, g.lat, 9000, _a); geoToECEF(g.lon, g.lat, -600, _b)
      _rc.set(_a, _b.sub(_a).normalize()); _rc.far = 12000
      const hit = _rc.intersectObject(runtime.tiles.group, true)[0]
      if (hit != null) { const h = ecefToGeo(hit.point).alt; if (top == null || h > top) top = h }
    }
  }
  return top
}

// rooftop clearance is ~25 rays: cache it per 15 m cell so the live preview stays cheap
const clearCache = new Map<string, number | null>()
function roofTop(lon: number, lat: number, radius: number): number | null {
  const key = `${Math.round(lon * 7400)},${Math.round(lat * 7400)},${radius}`
  if (!clearCache.has(key)) {
    if (clearCache.size > 2000) clearCache.clear()
    clearCache.set(key, highestAround(lon, lat, radius))
  }
  return clearCache.get(key) ?? null
}

/** Default height above the clicked surface, raised to clear the rooftops the flock circles over (or the aircraft flies past). */
export function clearHeight(kind: LifeKind, type: string, lon: number, lat: number, alt: number): { height: number; raised: boolean } {
  const h = defaultHeight(kind, type)
  const top = roofTop(lon, lat, kind === 'birds' ? 170 : 600)
  if (top == null) return { height: h, raised: false }
  const need = Math.round(top - alt + (kind === 'birds' ? 15 : 150))
  return need > h ? { height: need, raised: true } : { height: h, raised: false }
}

export interface LifeDraft {
  kind: LifeKind
  type: string
  lon: number; lat: number
  groundAlt: number
  height: number
  heading: number
  /** placed on a surface (vs. out in the sky) */
  surface: boolean
  /** height was lifted to clear rooftops */
  raised: boolean
  /** aircraft: the user is dragging out its direction */
  aiming: boolean
  /** distance from the camera (m) */
  dist: number
  /** aircraft: the wanted height isn't reachable along this line of sight */
  limited?: boolean
}

/** The live draft under the cursor (read by LifeMarkers every frame). */
export const lifeDraft: { cur: LifeDraft | null } = { cur: null }

let drag: { x: number; y: number; moved: boolean } | null = null
/** height chosen with the scroll wheel while placing (null = the type's default) */
let heightOverride: number | null = null
let lastPointer: { el: HTMLElement; x: number; y: number } | null = null

function cameraHeading(): number {
  const cam = runtime.camera ?? runtime.rig
  return cam != null ? readPose(cam).heading : 0
}

function nextType(kind: LifeKind): string {
  const st = getState()
  const id = st.ui.placeLifeId
  const items = st.project.placedLife ?? []
  if (id != null) { const it = items.find(l => l.id === id); if (it != null) return it.type }
  const last = items.filter(l => l.kind === kind).at(-1)
  if (last != null) return last.type
  return kind === 'birds' ? (st.project.birdSpecies !== 'auto' ? st.project.birdSpecies : 'pigeon') : 'light'
}

function rayFrom(el: HTMLElement, clientX: number, clientY: number): boolean {
  const cam = runtime.camera ?? runtime.rig
  if (cam == null) return false
  const rect = el.getBoundingClientRect()
  _rc.setFromCamera(viewNdc(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), cam)
  _rc.far = Infinity
  return true
}

function groundUnder(lon: number, lat: number): number | null {
  if (runtime.tiles == null) return null
  geoToECEF(lon, lat, 9000, _a); geoToECEF(lon, lat, -600, _b)
  const rc = new Raycaster(_a.clone(), _b.sub(_a).normalize(), 0, 12000)
  rc.firstHitOnly = true
  const hit = rc.intersectObject(runtime.tiles.group, true)[0]
  return hit != null ? ecefToGeo(hit.point).alt : null
}

/**
 * Where the cursor points. Birds: the surface under the cursor (or the sky),
 * at their height above it. Aircraft: along the line of sight where it
 * reaches their flight height, so the aircraft passes exactly the clicked
 * point; if the ray never gets that high (looking down from below it), over
 * the surface instead.
 */
function draftAt(el: HTMLElement, clientX: number, clientY: number, kind: LifeKind): LifeDraft | null {
  lastPointer = { el, x: clientX, y: clientY }
  if (!rayFrom(el, clientX, clientY)) return null
  const cam = runtime.camera ?? runtime.rig!
  const hit = runtime.tiles != null ? _rc.intersectObject(runtime.tiles.group, true)[0] : undefined
  const type = nextType(kind)
  const prev = getState().project.placedLife?.find(l => l.id === getState().ui.placeLifeId)
  const heading = prev?.heading ?? (((cameraHeading() + 90) % 360) + 360) % 360
  const wanted = heightOverride ?? prev?.height ?? null
  const camGeo = ecefToGeo(cam.position)
  const camGround = camGeo.alt - Math.max(0, runtime.agl)

  if (kind === 'aircraft') {
    // an aircraft always sits on the clicked line of sight (so it is exactly
    // where you clicked); its height is limited to what that line can reach
    const base = camGround
    const camH = camGeo.alt - base
    const { up } = enu(cam.position)
    const dz = _rc.ray.direction.dot(up)
    const hitH = hit != null ? ecefToGeo(hit.point).alt - base : -Infinity
    let lo = 30, hi = 13000
    if (dz < -0.02) { hi = camH - 5; lo = Math.max(30, hitH + 20) } else if (dz > 0.02) lo = Math.max(30, camH + 5)
    if (lo <= hi || Math.abs(dz) <= 0.02) {
      const want = wanted ?? defaultHeight(kind, type)
      let H = Math.abs(dz) <= 0.02 ? camH : Math.min(hi, Math.max(lo, want))
      // looking down at something lower than the wanted height: halfway to the clicked point
      if (dz < -0.02 && want > hi) H = Math.max(lo, camH + dz * 0.5 * (hit?.distance ?? 3000))
      let t = Math.abs(dz) <= 0.02 ? 1500 : (base + H - camGeo.alt) / dz
      t = Math.min(60000, Math.max(30, t))
      const g = ecefToGeo(_rc.ray.at(t, new Vector3()))
      const gr = groundUnder(g.lon, g.lat) ?? base
      return { kind, type, lon: g.lon, lat: g.lat, groundAlt: gr, height: Math.max(10, g.alt - gr), heading, surface: false, raised: false, aiming: false, dist: t, limited: Math.abs(H - want) > 1 }
    }
  }
  if (hit != null) {
    const g = ecefToGeo(hit.point)
    const c = wanted != null ? { height: wanted, raised: false } : clearHeight(kind, type, g.lon, g.lat, g.alt)
    return { kind, type, lon: g.lon, lat: g.lat, groundAlt: g.alt, height: c.height, heading, surface: true, raised: c.raised, aiming: false, dist: hit.distance }
  }
  // the sky: out along the line of sight, at that height above the ground under the camera
  const dist = kind === 'birds' ? 150 : 1500
  const g = ecefToGeo(_rc.ray.at(dist, new Vector3()))
  const groundAlt = Math.min(g.alt, camGround)
  return { kind, type, lon: g.lon, lat: g.lat, groundAlt, height: Math.max(2, g.alt - groundAlt), heading, surface: false, raised: false, aiming: false, dist }
}

/** Heading from the draft's spot toward where the cursor meets the flight level. */
function aimAt(el: HTMLElement, clientX: number, clientY: number, d: LifeDraft): number | null {
  if (!rayFrom(el, clientX, clientY)) return null
  const centre = geoToECEF(d.lon, d.lat, d.groundAlt + d.height, new Vector3())
  const { east, north, up } = enu(centre)
  // intersect the ray with the horizontal plane through the flight point
  const denom = _rc.ray.direction.dot(up)
  let p: Vector3
  if (Math.abs(denom) > 1e-4) {
    const t = centre.clone().sub(_rc.ray.origin).dot(up) / denom
    p = t > 0 ? _rc.ray.at(t, new Vector3()) : _rc.ray.at(5000, new Vector3())
  } else p = _rc.ray.at(5000, new Vector3())
  const v = p.sub(centre)
  if (v.length() < 1) return null
  return ((Math.atan2(v.dot(east), v.dot(north)) * 180 / Math.PI) + 360) % 360
}

function commit(d: LifeDraft, keepMode: boolean): void {
  const st = getState()
  const id = st.ui.placeLifeId
  if (id != null) {
    st.set(p => ({ placedLife: (p.placedLife ?? []).map(l => (l.id === id ? { ...l, lon: d.lon, lat: d.lat, groundAlt: d.groundAlt, height: d.height, heading: d.heading } : l)) }))
  } else {
    const item: PlacedLife = {
      id: 1 + Math.floor(Math.random() * 2_000_000_000), kind: d.kind, type: d.type, lon: d.lon, lat: d.lat,
      groundAlt: d.groundAlt, height: d.height, heading: d.heading, t0: st.ui.time,
    }
    st.set(p => ({ placedLife: [...(p.placedLife ?? []), item] }))
  }
  runtime.ignoreClickUntil = performance.now() + 800
  if (!keepMode || id != null) { st.setUI({ placeLife: null, placeLifeId: null }); lifeDraft.cur = null }
}

/** Start placing (or moving, with an id). */
export function startPlacing(kind: LifeKind, id: number | null = null): void {
  lifeDraft.cur = null
  drag = null
  heightOverride = null
  getState().setUI({ placeLife: kind, placeLifeId: id, focusPick: false, })
}

export function cancelPlacing(): void {
  lifeDraft.cur = null
  drag = null
  getState().setUI({ placeLife: null, placeLifeId: null })
}

// --- pointer handlers on the viewport frame (capture phase) -----------------------

export function lifePointerDown(e: React.PointerEvent<HTMLElement>): boolean {
  const kind = getState().ui.placeLife
  if (kind == null || e.button !== 0) return false
  e.stopPropagation(); e.preventDefault()
  const d = draftAt(e.currentTarget, e.clientX, e.clientY, kind)
  if (d == null) return true
  lifeDraft.cur = d
  if (kind === 'aircraft') {
    drag = { x: e.clientX, y: e.clientY, moved: false }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  } else commit(d, e.shiftKey)
  return true
}

export function lifePointerMove(e: React.PointerEvent<HTMLElement>): void {
  const kind = getState().ui.placeLife
  if (kind == null) { lifeDraft.cur = null; return }
  if (drag != null && lifeDraft.cur != null) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 8) drag.moved = true
    if (drag.moved) {
      const h = aimAt(e.currentTarget, e.clientX, e.clientY, lifeDraft.cur)
      if (h != null) lifeDraft.cur = { ...lifeDraft.cur, heading: h, aiming: true }
    }
    e.stopPropagation()
    return
  }
  lifeDraft.cur = draftAt(e.currentTarget, e.clientX, e.clientY, kind)
}

export function lifePointerUp(e: React.PointerEvent<HTMLElement>): void {
  if (drag == null) return
  e.stopPropagation()
  e.currentTarget.releasePointerCapture?.(e.pointerId)
  drag = null
  const d = lifeDraft.cur
  if (d != null) commit({ ...d, aiming: false }, e.shiftKey)
}

/** Scroll wheel while placing: raise or lower the draft. */
export function lifeWheel(e: React.WheelEvent<HTMLElement>): void {
  const st = getState()
  const kind = st.ui.placeLife
  if (kind == null) return
  e.stopPropagation()
  const d = lifeDraft.cur
  const cur = heightOverride ?? d?.height ?? defaultHeight(kind, nextType(kind))
  const f = Math.exp(-Math.sign(e.deltaY) * (e.shiftKey ? 0.03 : 0.12))
  heightOverride = Math.min(kind === 'birds' ? 400 : 13000, Math.max(kind === 'birds' ? 2 : 30, cur * f))
  if (lastPointer != null) lifeDraft.cur = draftAt(lastPointer.el, lastPointer.x, lastPointer.y, kind)
}

export function lifePointerLeave(): void {
  if (drag == null) lifeDraft.cur = null
}

/** Place a new flock or aircraft at a point in the view in one step (context menu). */
export function placeLifeAt(el: HTMLElement, clientX: number, clientY: number, kind: LifeKind): boolean {
  const st = getState()
  if (st.ui.placeLifeId != null) st.setUI({ placeLifeId: null })
  heightOverride = null
  const d = draftAt(el, clientX, clientY, kind)
  if (d == null) return false
  commit(d, false)
  st.setUI({ status: `Placed ${typeLabel(kind, d.type).toLowerCase()}` })
  return true
}

/** Place a new flock or aircraft where the camera is now: the flock circles that spot, the aircraft flies through it the way the camera looks. */
export function placeLifeAtCamera(kind: LifeKind): boolean {
  const cam = runtime.camera ?? runtime.rig, st = getState()
  if (cam == null) return false
  if (st.ui.placeLifeId != null) st.setUI({ placeLifeId: null })
  const g = ecefToGeo(cam.position), type = nextType(kind)
  const groundAlt = Math.min(groundUnder(g.lon, g.lat) ?? g.alt - Math.max(0, runtime.agl), g.alt)
  const heading = ((cameraHeading() % 360) + 360) % 360
  commit({ kind, type, lon: g.lon, lat: g.lat, groundAlt, height: Math.max(2, g.alt - groundAlt), heading, surface: false, raised: false, aiming: false, dist: 0 }, false)
  st.setUI({ status: `Placed ${typeLabel(kind, type).toLowerCase()} at the camera` })
  return true
}
