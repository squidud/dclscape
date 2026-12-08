import { X } from 'lucide-react'
import { presetIcon } from './presetIcons'
import { useEffect, useState, type FC } from 'react'

import { getState, useStore, type SourceType } from '../state/store'
import { runtime } from '../state/runtime'
import { LOCATIONS, type Location } from '../lib/locations'
import { PRESET_CATEGORIES, QUICK_PRESETS, type QuickPreset } from '../lib/presets'
import { evaluateAll, evaluateTrack, type Tracks } from '../lib/timeline'
import { distanceMeters, ecefToGeo, offsetGeo, readPose } from '../lib/geo'
import { groundAlt, PRESET_CLEARANCE } from '../render/terrain'
import { alignScanWithMap, matchScanColors } from '../render/scanFit'
import { Euler, Vector3 } from 'three'
import { Row, Section, Segmented, Slider, Toggle } from './controls'
import { CaptureSection } from './CaptureSection'
import { isTauri } from '../lib/native'
import { currentProduction } from '../state/production'

const POSE = ['lon', 'lat', 'alt', 'heading', 'pitch', 'roll', 'tLon', 'tLat', 'tAlt']

export function applyPreset(preset: QuickPreset): void {
  const st = getState()
  const p = st.project
  const v = evaluateAll(p.tracks, st.ui.time, p.values)
  // a subject below the surface (e.g. a searched place with a guessed height)
  // would send every generated move underground: lift it onto the surface
  const subject = { lon: v.tLon, lat: v.tLat, alt: v.tAlt }
  const gSub = groundAlt(subject.lon, subject.lat)
  if (gSub != null && subject.alt < gSub - 1) subject.alt = gSub
  const values = runtime.rig != null ? { ...v, ...readPose(runtime.rig) } : v
  const ctx = { subject, values, duration: p.duration }
  const r = preset.build(ctx)
  if (r.clearPose && r.tracks) {
    // Start the move exactly where the camera is now (no snap to a designed
    // start). Moves that aim with the target or a fixed heading are shifted
    // whole. Pilot flights already start here (presets.ts fromHere); any
    // remainder, e.g. from route scaling, fades out over the first 40% of the
    // move, so the baked operator aim at the subject stays right later on.
    const pilotMove = preset.category === 'Pilot'
    for (const axis of ['lon', 'lat', 'alt']) {
      const keys = r.tracks[axis]
      if (!keys?.length) continue
      const offset = values[axis] - keys[0].v
      const end = keys[keys.length - 1].t || 1
      for (const key of keys) {
        const u = Math.min(1, key.t / (0.4 * end))
        key.v += pilotMove ? offset * (1 - u * u * (3 - 2 * u)) : offset
      }
    }
    clampAboveGround(r.tracks, values)
  }
  const tracks: Tracks = { ...p.tracks }
  if (r.clearPose === true) POSE.forEach(id => delete tracks[id])
  Object.assign(tracks, r.tracks ?? {})
  st.set(pr => ({
    ...(r.project ?? {}),
    presetClearance: r.clearPose ? r.tracks?.alt != null : pr.presetClearance,
    aimMode: r.aimMode ?? pr.aimMode,
    duration: r.duration ?? pr.duration,
    values: { ...pr.values, ...(r.values as Record<string, number> | undefined) },
  }))
  // values given by a preset win over existing animation on those params
  for (const id of Object.keys(r.values ?? {})) if (r.tracks?.[id] == null) delete tracks[id]
  st.replaceTracks(tracks, false)
  st.setUI({ time: 0, playing: r.tracks != null && Object.keys(r.tracks).some(k => POSE.includes(k)), status: `Applied “${preset.name}”` })
  runtime.forceApply = true
}

/** Lift any camera key that would sit below the terrain (or a roof) to 8 m above it. */
function clampAboveGround(tracks: Tracks, values: Record<string, number>): void {
  const alt = tracks.alt, lon = tracks.lon, lat = tracks.lat
  if (alt == null || runtime.tiles == null) return
  const step = Math.max(1, Math.ceil(alt.length / 150)) // bound the raycasts
  let lifted = 0
  for (let i = 1; i < alt.length; i++) {
    const k = alt[i]
    const lo = lon != null ? evaluateTrack(lon, k.t, false) : values.lon
    const la = lat != null ? evaluateTrack(lat, k.t, false) : values.lat
    if (lo == null || la == null) continue
    if (i % step !== 0 && i !== alt.length - 1) continue
    const g = groundAlt(lo, la)
    if (g != null && k.v < g + PRESET_CLEARANCE) { alt[i] = { ...k, v: g + PRESET_CLEARANCE }; lifted++ }
  }
  if (lifted > 0) getState().setUI({ status: `Lifted ${lifted} key${lifted > 1 ? 's' : ''} clear of the ground` })
}

/**
 * After jumping somewhere with an unknown height, wait for the map to stream
 * in, then put the subject on the actual surface and the camera a sensible
 * height above the ground (heights are ellipsoidal — a city can sit 100s of
 * metres above or below 0).
 */
function snapToGroundWhenLoaded(lon: number, lat: number, camAboveGround: number): void {
  let tries = 0
  const tick = (): void => {
    const st = getState()
    if (st.project.values.tLon !== lon || st.project.values.tLat !== lat) return // user moved on
    const g = groundAlt(lon, lat)
    const busy = runtime.tilesBusy?.() ?? false
    if (g == null || (busy && tries < 12)) { if (tries++ < 40) setTimeout(tick, 500); return }
    const v = st.project.values
    const cg = groundAlt(v.lon, v.lat) ?? g
    st.set(p => ({ subject: { lon, lat, alt: g }, values: { ...p.values, tAlt: g, alt: Math.max(p.values.alt, cg + camAboveGround) } }), false)
    runtime.forceApply = true
    st.setUI({ status: `Ground found · ${g.toFixed(0)} m` })
  }
  setTimeout(tick, 600)
}

export function goToLocation(loc: Location): void {
  const st = getState()
  const tracks = { ...st.project.tracks }
  POSE.forEach(id => delete tracks[id])
  st.set(p => ({
    locationName: loc.name,
    presetClearance: false,
    searchArea: null,
    subject: { ...loc.subject },
    values: { ...p.values, ...loc.pose, roll: 0, tLon: loc.subject.lon, tLat: loc.subject.lat, tAlt: loc.subject.alt },
    tracks,
  }))
  st.setUI({ time: 0, playing: false })
  runtime.forceApply = true
}

const PresetsTab: FC = () => {
  const [cat, setCat] = useState<string>('Motion')
  return (
    <div className="presets">
      <div className="chips">
        {PRESET_CATEGORIES.map(c => <button key={c} className={c === cat ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>)}
      </div>
      <p className="hint">Shots are generated around the current subject (Alt+click the view to set it) from where the camera is now.</p>
      <div className="preset-grid">
        {QUICK_PRESETS.filter(p => p.category === cat).map(p => (
          <button key={p.id} className="preset-card" onClick={() => applyPreset(p)} title={p.description}>
            <span className="preset-icon">{(() => { const I = presetIcon(p.id); return <I size={18} strokeWidth={1.6} /> })()}</span>
            <span className="preset-name">{p.name}</span>
            <span className="preset-desc">{p.description}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

interface SearchResult {
  display_name: string; lat: string; lon: string
  geojson?: { type: string; coordinates: unknown }
}

/** One place from the geocoder (Photon / OpenStreetMap). */
interface Place {
  name: string
  detail: string
  kind: string
  lon: number
  lat: number
  /** [minLon, maxLat, maxLon, minLat] when the place has an extent */
  extent?: [number, number, number, number]
  osm?: string // e.g. "W123456" for the footprint lookup
  showcaseId?: string
}

/** Outer rings of a Nominatim GeoJSON footprint; points get a ~25 m circle. */
function footprint(r: SearchResult): [number, number][][] {
  const g = r.geojson
  const ring = (c: unknown): [number, number][] => (c as number[][]).map(p => [p[0], p[1]] as [number, number])
  if (g?.type === 'Polygon') return [ring((g.coordinates as unknown[])[0])]
  if (g?.type === 'MultiPolygon') return (g.coordinates as unknown[][]).map(poly => ring(poly[0]))
  if (g?.type === 'LineString') return [ring(g.coordinates)]
  if (g?.type === 'MultiLineString') return (g.coordinates as unknown[]).map(ring)
  const lon = parseFloat(r.lon), lat = parseFloat(r.lat)
  const R = 25, mLat = 111320, mLon = 111320 * Math.cos(lat * Math.PI / 180)
  return [Array.from({ length: 33 }, (_, i) => { const a = (i / 32) * Math.PI * 2; return [lon + (Math.cos(a) * R) / mLon, lat + (Math.sin(a) * R) / mLat] as [number, number] })]
}

interface PhotonFeature {
  geometry: { coordinates: [number, number] }
  properties: {
    name?: string; housenumber?: string; street?: string; city?: string; district?: string; state?: string; country?: string; countrycode?: string
    osm_type?: string; osm_id?: number; osm_key?: string; osm_value?: string; type?: string; extent?: [number, number, number, number]
  }
}

const KIND: Record<string, string> = {
  city: 'City', town: 'Town', village: 'Village', suburb: 'Neighbourhood', neighbourhood: 'Neighbourhood', district: 'District',
  attraction: 'Landmark', museum: 'Museum', stadium: 'Stadium', park: 'Park', bridge: 'Bridge', tower: 'Tower', station: 'Station',
  aerodrome: 'Airport', peak: 'Mountain', water: 'Water', river: 'River', lake: 'Lake', beach: 'Beach', island: 'Island',
  building: 'Building', house: 'Address', street: 'Street', university: 'University', castle: 'Castle', monument: 'Monument',
}

// countries that write the house number before the street ("14 East Jackson Blvd")
const NUMBER_FIRST = new Set(['US', 'CA', 'GB', 'AU', 'NZ', 'IE', 'FR', 'ZA', 'SG', 'MY', 'PH', 'IN'])
const streetAddress = (num: string | undefined, street: string | undefined, cc: string | undefined): string | undefined =>
  street == null ? undefined : num == null ? street : NUMBER_FIRST.has((cc ?? '').toUpperCase()) ? `${num} ${street}` : `${street} ${num}`

function toPlace(f: PhotonFeature): Place {
  const p = f.properties
  const address = streetAddress(p.housenumber, p.street, p.countrycode)
  const name = p.name ?? address ?? 'Unnamed place'
  // a named building still shows its street address underneath
  const detail = [p.name != null ? address : undefined, p.district, p.city !== p.name ? p.city : undefined, p.state, p.country].filter(x => x != null && x !== '').join(', ')
  // named buildings come back as building=yes, type "house": call them buildings, not addresses
  const raw = KIND[p.osm_value ?? '']
    ?? (p.osm_key === 'building' && p.name != null ? 'Building' : undefined)
    ?? (p.osm_key === 'amenity' || p.osm_key === 'shop' || p.osm_key === 'office' ? (p.osm_value ?? '').replace(/_/g, ' ') : undefined)
    ?? KIND[p.type ?? ''] ?? (p.osm_value ?? p.type ?? '').replace(/_/g, ' ')
  const kind = raw === 'yes' ? '' : raw.charAt(0).toUpperCase() + raw.slice(1)
  return {
    name, detail, kind, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], extent: p.extent,
    osm: p.osm_type != null && p.osm_id != null ? `${p.osm_type}${p.osm_id}` : undefined,
  }
}

/**
 * Tidy a typed query for the geocoders. People type "14e jackson" or
 * "1600n lake shore": both geocoders miss an address when the house number
 * and the direction letter run together.
 */
export function normalizeQuery(q: string): string {
  return q.trim()
    .replace(/#\s*/g, ' ')
    .replace(/\b(\d+)([NSEW]|NE|NW|SE|SW)\b\.?/gi, '$1 $2')
    .replace(/\s+/g, ' ')
}

/** The leading house number of an address query, if any ("14 e jackson" → "14"). */
const houseNumber = (q: string): string | null => q.match(/^(\d+[a-z]?)\b/i)?.[1] ?? null

/** Results whose house number matches the query's come first (stable). */
const hasNumber = (p: Place, n: string): boolean => p.name.startsWith(n + ' ') || p.name.endsWith(' ' + n) || p.detail.startsWith(n + ' ')
function rankForAddress(places: Place[], q: string): Place[] {
  const n = houseNumber(q)
  if (n == null) return places
  return [...places.filter(p => hasNumber(p, n)), ...places.filter(p => !hasNumber(p, n))]
}

interface NominatimResult {
  lat: string; lon: string; name?: string; display_name: string; osm_type?: string; osm_id?: number; type?: string; category?: string
  boundingbox?: [string, string, string, string]
  address?: { house_number?: string; road?: string; city?: string; town?: string; village?: string; suburb?: string; state?: string; country?: string; country_code?: string }
}

/** Second opinion from Nominatim: only on Enter, never per keystroke (its usage policy). */
async function nominatimSearch(q: string, signal: AbortSignal): Promise<Place[]> {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`, { signal })
  if (!r.ok) throw Error(String(r.status))
  const list = await r.json() as NominatimResult[]
  return list.map(n => {
    const a = n.address ?? {}
    const address = streetAddress(a.house_number, a.road, a.country_code)
    const city = a.city ?? a.town ?? a.village
    const name = n.name != null && n.name !== '' ? n.name : address ?? n.display_name.split(',')[0]
    const detail = [n.name != null && n.name !== '' ? address : undefined, a.suburb, city, a.state, a.country].filter(x => x != null && x !== '').join(', ')
    const bb = n.boundingbox?.map(Number)
    const kindRaw = a.house_number != null && (n.name == null || n.name === '') ? 'Address' : KIND[n.type ?? ''] ?? (n.type ?? '').replace(/_/g, ' ')
    return {
      name, detail, kind: kindRaw === 'yes' ? '' : kindRaw.charAt(0).toUpperCase() + kindRaw.slice(1),
      lon: parseFloat(n.lon), lat: parseFloat(n.lat),
      extent: bb != null && bb.length === 4 ? [bb[2], bb[1], bb[3], bb[0]] as [number, number, number, number] : undefined,
      osm: n.osm_type != null && n.osm_id != null ? `${n.osm_type[0].toUpperCase()}${n.osm_id}` : undefined,
    }
  })
}

/** "41.8789, -87.6359" or "41.8789 -87.6359" → a place at those coordinates. */
function parseCoords(q: string): Place | null {
  const m = q.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/)
  if (m == null) return null
  const lat = parseFloat(m[1]), lon = parseFloat(m[2])
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  return { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, detail: 'Coordinates', kind: 'Point', lon, lat }
}

const RECENT_KEY = 'dclscape-recent-places'
const loadRecent = (): Place[] => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as Place[] } catch { return [] } }
const saveRecent = (p: Place): void => {
  const list = [p, ...loadRecent().filter(r => !(Math.abs(r.lon - p.lon) < 1e-6 && Math.abs(r.lat - p.lat) < 1e-6))].slice(0, 8)
  localStorage.setItem(RECENT_KEY, JSON.stringify(list))
}

/** Distance (m) to stand back so a place of this extent fills the frame. */
function standoff(p: Place): number {
  if (p.extent == null) return 450
  const [x0, y1, x1, y0] = p.extent
  const size = distanceMeters(x0, y0, x1, y1)
  return Math.max(250, Math.min(25000, size * 0.9))
}

const LocationsTab: FC = () => {
  const [q, setQ] = useState('')
  const [response, setResponse] = useState<{ query: string; places: Place[]; failed?: boolean } | null>(null)
  const [hi, setHi] = useState(0)
  const [recent, setRecent] = useState<Place[]>(loadRecent)
  const current = useStore(s => s.project.locationName)
  const area = useStore(s => s.project.searchArea)
  const showOutline = useStore(s => s.project.showOutline)
  const query = q.trim()
  const coords = parseCoords(query)
  const searching = query.length >= 2
  const terms = query.toLowerCase().split(/\s+/)
  const matches = (name: string): boolean => terms.every(term => name.toLowerCase().includes(term))
  const local = searching ? LOCATIONS.filter(l => matches(l.name + ' ' + l.region)).map(l => ({
    name: l.name, detail: l.region, kind: 'Showcase', ...l.subject, showcaseId: l.id,
  })) : []
  const suggestions = [...local, ...recent.filter(r => searching && matches(r.name + ' ' + r.detail)),
    ...(response?.query === query ? response.places : [])]
  const results = coords != null ? [coords] : suggestions.filter((p, i) => suggestions.findIndex(r => r.lon === p.lon && r.lat === p.lat) === i)
  const busy = searching && coords == null && response?.query !== query

  // search as you type (debounced), biased toward where the camera is
  useEffect(() => {
    if (query.length < 2 || parseCoords(query) != null) return
    const request = new AbortController()
    const t = setTimeout(() => {
      const v = runtime.values
      const bias = v.tLon != null ? `&lon=${v.tLon.toFixed(3)}&lat=${v.tLat.toFixed(3)}&location_bias_scale=0.3` : ''
      const nq = normalizeQuery(query)
      fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(nq)}&limit=10${bias}`, { signal: request.signal })
        .then(r => { if (!r.ok) throw Error(String(r.status)); return r.json() as Promise<{ features: PhotonFeature[] }> })
        .then(j => { if (!request.signal.aborted) setResponse({ query, places: rankForAddress(j.features.map(toPlace), nq) }) })
        .catch(() => { if (!request.signal.aborted) setResponse({ query, places: [], failed: true }) })
    }, 280)
    return () => { clearTimeout(t); request.abort() }
  }, [query])

  const go = (pl: Place): void => {
    saveRecent(pl); setRecent(loadRecent()); setQ(''); setHi(0)
    const showcase = LOCATIONS.find(l => l.id === pl.showcaseId)
    if (showcase != null) { goToLocation(showcase); return }
    const back = standoff(pl)
    const cam = offsetGeo(pl.lon, pl.lat, 0, -back)
    const camUp = Math.max(120, back * 0.45)
    // heights are unknown until the map streams in: start high, then snap
    goToLocation({
      id: 'search', name: pl.name, region: pl.detail,
      subject: { lon: pl.lon, lat: pl.lat, alt: runtime.values.tAlt ?? 0 },
      pose: { lon: cam.lon, lat: cam.lat, alt: (runtime.values.tAlt ?? 0) + camUp + 300, heading: 0, pitch: -Math.atan2(camUp, back) * 180 / Math.PI },
    })
    snapToGroundWhenLoaded(pl.lon, pl.lat, camUp)
    const st = getState()
    st.set(() => ({ searchArea: { name: pl.name, lon: pl.lon, lat: pl.lat, rings: footprint({ display_name: pl.name, lon: String(pl.lon), lat: String(pl.lat) }) } }), false)
    // the real footprint outline (one lookup, not per keystroke)
    if (pl.osm != null) {
      fetch(`https://nominatim.openstreetmap.org/lookup?format=json&polygon_geojson=1&polygon_threshold=0.000005&osm_ids=${pl.osm}`)
        .then(r => r.json() as Promise<SearchResult[]>)
        .then(j => {
          const area = getState().project.searchArea
          if (j[0]?.geojson != null && area?.lon === pl.lon && area.lat === pl.lat && area.name === pl.name)
            getState().set(() => ({ searchArea: { ...area, rings: footprint(j[0]) } }), false)
        })
        .catch(() => {})
    }
  }

  // Enter: take the highlighted result, unless this looks like a street
  // address that the as-you-type geocoder didn't find; then ask Nominatim.
  const submit = async (): Promise<void> => {
    const nq = normalizeQuery(query)
    const n = houseNumber(nq)
    const found = n != null && results.some(r => hasNumber(r, n))
    if (coords != null || (results[hi] != null && (n == null || found || hi > 0))) { if (results[hi] != null) go(results[hi]); return }
    if (nq.length < 2) return
    try {
      const extra = await nominatimSearch(nq, AbortSignal.timeout(10000))
      const merged = rankForAddress([...extra, ...(response?.query === query ? response.places : [])], nq)
      setResponse({ query, places: merged })
      setHi(0)
      // jump straight there when the address was found; otherwise leave the list to pick from
      const best = rankForAddress(extra, nq)[0]
      if (best != null && n != null && hasNumber(best, n)) go(best)
    } catch {
      if (results[hi] != null) go(results[hi])
    }
  }

  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') { setQ(''); setHi(0); return }
    if (results.length === 0) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(results.length - 1, h + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(0, h - 1)) }
  }
  return (
    <div className="locations">
      <form className="search" onSubmit={e => { e.preventDefault(); void submit() }}>
        <input aria-label="Search locations" placeholder="Search a place, address or lat, lon…" value={q} onChange={e => { setQ(e.target.value); setHi(0) }} onKeyDown={onKey} autoFocus />
        {busy && <span className="search-spin" />}
      </form>
      {results.length > 0 && (
        <div className="loc-list results">
          {results.map((r, i) => (
            <button key={`${r.lon},${r.lat},${i}`} className={`loc ${i === hi ? 'hi' : ''}`} onMouseEnter={() => setHi(i)} onClick={() => go(r)}>
              <b>{r.name}{r.kind !== '' && <em className="kind">{r.kind}</em>}</b><span>{r.detail}</span>
            </button>
          ))}
        </div>
      )}
      {response?.query === query && response.failed && <p className="hint" role="status">Online search is unavailable. You can still search showcase locations, recent places, or enter coordinates.</p>}
      {searching && !busy && !response?.failed && results.length === 0 && <p className="hint">No matches — try a landmark, street address or “lat, lon”.</p>}
      {area != null && (
        <div className="outline-row">
          <Toggle value={showOutline} onChange={v => getState().set(() => ({ showOutline: v }), false)} label="Outline searched place" />
          <span className="muted">{area.name}</span>
          <div className="spacer" />
          <button className="x-btn" title="Forget searched place" aria-label="Forget searched place" onClick={() => getState().set(() => ({ searchArea: null }), false)}><X size={14} /></button>
        </div>
      )}
      {!searching && recent.length > 0 && (
        <>
          <h4 className="loc-h">Recent</h4>
          <div className="loc-list">
            {recent.map(r => (
              <button key={`${r.lon},${r.lat}`} className={`loc ${current === r.name ? 'on' : ''}`} onClick={() => go(r)}>
                <b>{r.name}</b><span>{r.detail}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {!searching && <>
        <h4 className="loc-h">Showcase locations</h4>
        <div className="loc-list">
          {LOCATIONS.map(l => (
            <button key={l.id} className={`loc ${current === l.name ? 'on' : ''}`} onClick={() => goToLocation(l)}>
              <b>{l.name}</b><span>{l.region}</span>
            </button>
          ))}
        </div>
      </>}
    </div>
  )
}

// Public sample captures (object-scale scenes from common research datasets),
// handy for trying splat placement. Large files stream from their hosts.
const SPLAT_SAMPLES = [
  { name: 'Butterfly (Spark demo)', url: 'https://sparkjs.dev/assets/splats/butterfly.spz', size: '4 MB', scale: 2, flipY: false },
  { name: 'Train (Tanks & Temples)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/train.splat', size: '33 MB', scale: 3, flipY: true },
  { name: 'Truck (Tanks & Temples)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/truck.splat', size: '81 MB', scale: 2, flipY: true },
  { name: 'Garden (Mip-NeRF 360)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/garden.splat', size: '187 MB', scale: 3, flipY: true },
]

/** Put the splat's lowest point on the ground below it. */
function sitSplatOnGround(): void {
  const st = getState()
  const sp = st.project.source.splat
  if (sp == null) return
  const g = groundAlt(sp.lon, sp.lat)
  if (g == null) { st.setUI({ status: 'No ground under the splat yet (tiles still loading?)' }); return }
  const b = runtime.splat.box
  const bottom = b == null ? 0 : Math.min(...[b.min.x, b.max.x].flatMap(x => [b.min.y, b.max.y].flatMap(y =>
    [b.min.z, b.max.z].map(z => {
      const point = new Vector3(x, sp.flipY ? -y : y, sp.flipY ? -z : z)
      const rad = Math.PI / 180
      return point.applyEuler(new Euler((sp.tilt ?? 0) * rad, 0, (sp.roll ?? 0) * rad)).y * sp.scale
    }))))
  st.set(p => ({ source: { ...p.source, splat: { ...sp, alt: g - bottom } } }))
  st.setUI({ status: `Splat placed on the ground · ${g.toFixed(1)} m` })
}

/** Called from the viewport: place the splat at a clicked surface point. */
export function placeSplatAt(point: Vector3): void {
  const st = getState()
  const sp = st.project.source.splat
  if (sp == null) return
  const g = ecefToGeo(point)
  st.set(p => ({ source: { ...p.source, splat: { ...sp, lon: g.lon, lat: g.lat, alt: g.alt } } }))
  st.setUI({ placeSplat: false })
  sitSplatOnGround()
}

const SourceTab: FC<{ tab: 'source' | 'splats' }> = ({ tab }) => {
  const source = useStore(s => s.project.source)
  const set = useStore(s => s.set)
  const setSource = (patch: Partial<typeof source>): void => set(p => ({ source: { ...p.source, ...patch } }))
  const [keyDraft, setKeyDraft] = useState(source.googleKey)
  const splat = source.splat
  const v = runtime.values
  const placing = useStore(s => s.ui.placeSplat)
  useStore(s => s.ui.status) // re-render when the splat load status changes
  const splatState = runtime.splat.state
  return (
    <div className="source">
      {tab === 'splats' && <CaptureSection />}
      {tab === 'source' && <>
      <Segmented
        value={source.type}
        onChange={t => setSource({ type: t as SourceType })}
        options={[
          { value: 'google', label: 'Google 3D', title: 'Google Photorealistic 3D Tiles' },
          { value: 'ion', label: 'Cesium ion' },
          { value: 'url', label: '3D Tiles URL' },
          { value: 'splat', label: 'Splat' },
        ]}
      />
      {source.type === 'google' && (
        <Section title="Google Photorealistic 3D Tiles">
          <p className="hint">The widest high-detail photogrammetry coverage available: 2,500+ cities in 49 countries plus global terrain. Needs a Google Cloud API key with the <b>Map Tiles API</b> enabled. The key is stored only in this browser.</p>
          <form className="search" onSubmit={e => {
            e.preventDefault()
            const k = keyDraft.trim()
            // Cesium ion tokens are JWTs ("eyJ…"); Google keys start with "AIza"
            if (k.startsWith('eyJ')) { setSource({ type: 'ion', ionToken: k, googleKey: '' }); setKeyDraft(''); getState().setUI({ status: 'That was a Cesium ion token — switched source to Cesium ion' }) }
            else setSource({ googleKey: k })
          }}>
            <input type="password" placeholder="Paste API key" value={keyDraft} onChange={e => setKeyDraft(e.target.value)} autoComplete="off" />
            <button type="submit">Load</button>
          </form>
          {source.googleKey !== '' && <p className="ok">Key set · {source.googleKey.slice(0, 4)}••••</p>}
        </Section>
      )}
      {source.type === 'ion' && (
        <Section title="Cesium ion">
          <p className="hint">Stream any 3D Tiles asset from your ion account. Asset 2275207 is Google Photorealistic 3D Tiles via ion; 96188 is Cesium OSM Buildings.</p>
          <Row label="Access token"><input type="password" value={source.ionToken} onChange={e => setSource({ ionToken: e.target.value.trim() })} /></Row>
          <Row label="Asset ID"><input value={source.ionAsset} onChange={e => setSource({ ionAsset: e.target.value.trim() })} /></Row>
        </Section>
      )}
      {source.type === 'url' && (
        <Section title="Custom 3D Tiles">
          <p className="hint">Any georeferenced tileset.json: your own drone photogrammetry (RealityCapture, Metashape, Pix4D, ODM exports), city open data, etc.</p>
          <Row label="tileset.json"><input value={source.url} placeholder="https://…/tileset.json" onChange={e => setSource({ url: e.target.value.trim() })} /></Row>
        </Section>
      )}
      </>}
      {tab === 'splats' && <Section title="Scan Placement & Import">
        <p className="hint">Load a .ply / .spz / .splat / .ksplat capture and place it on the globe. Splats keep their captured lighting and get the physical atmosphere, haze and clouds around them.</p>
        <input
          type="file" accept=".ply,.spz,.splat,.ksplat,.sog"
          onChange={async e => {
            const f = e.target.files?.[0]
            if (f == null) return
            e.target.value = ''
            const placement = { name: f.name, lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: 1, flipY: true }
            if (isTauri() && f.name.toLowerCase().endsWith('.ply')) {
              const initial = currentProduction()
              try {
                const { invoke } = await import('@tauri-apps/api/core')
                const captureId = crypto.randomUUID()
                await invoke('store_capture', await f.arrayBuffer(), { headers: { 'x-capture-id': captureId } })
                const production = currentProduction()
                if (initial.id !== production.id) throw new Error('The project changed during import')
                const splat = { ...placement, url: '', captureId }
                useStore.setState({ production: { ...production, captures: [...(production.captures ?? []), splat] } })
                if (initial.active === production.active) setSource({ splat })
              } catch (e) { getState().setUI({ status: `Could not import scan: ${String(e)}` }) }
            } else setSource({ splat: { ...placement, url: URL.createObjectURL(f) } })
          }}
        />
        <div className="splat-lib">
          {SPLAT_SAMPLES.map(s => (
            <button key={s.url} className={splat?.url === s.url ? 'on' : ''} title={s.url} onClick={() => setSource({ splat: { url: s.url, name: s.name, lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: s.scale, flipY: s.flipY } })}>
              <b>{s.name}</b><span>{s.size}</span>
            </button>
          ))}
        </div>
        <Row label="or URL"><input placeholder="https://…/scene.spz" onKeyDown={e => {
          if (e.key !== 'Enter') return
          const url = (e.target as HTMLInputElement).value.trim()
          if (url !== '') setSource({ splat: { url, name: url.split('/').pop() ?? 'splat', lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: 1, flipY: true } })
        }} /></Row>
        {splat != null && (
          <>
            <p className={splatState === 'error' ? 'hint warn' : 'ok'}>{splat.name}{splatState === 'loading' ? ' · loading…' : splatState === 'ready' ? ` · ${(runtime.splat.count / 1e6).toFixed(2)} M splats` : splatState === 'error' ? ` · failed: ${runtime.splat.error}` : ''}</p>
            <div className="btnrow">
              <button className={placing ? 'on' : ''} onClick={() => getState().setUI({ placeSplat: !placing })}>{placing ? 'Click the view…' : 'Place by clicking'}</button>
              <button onClick={sitSplatOnGround} title="Drop the splat so its lowest point sits on the map surface">Sit on ground</button>
              <button onClick={() => set(p => ({ subject: { lon: splat.lon, lat: splat.lat, alt: splat.alt }, values: { ...p.values, tLon: splat.lon, tLat: splat.lat, tAlt: splat.alt } }))} title="Make the splat the subject, so presets and Track focus use it">Make subject</button>
            </div>
            <Row label="Heading"><Slider value={splat.heading} min={-180} max={180} step={0.5} onChange={h => setSource({ splat: { ...splat, heading: h } })} /></Row>
            <Row label="Scale"><Slider value={splat.scale} min={0.01} max={100} log step={0.001} onChange={s => setSource({ splat: { ...splat, scale: s } })} /></Row>
            <Row label="Altitude"><Slider value={splat.alt} min={splat.alt - 200} max={splat.alt + 200} step={0.1} onChange={a => setSource({ splat: { ...splat, alt: a } })} /></Row>
            <Row label="Tilt"><Slider value={splat.tilt ?? 0} min={-180} max={180} step={0.5} onChange={a => setSource({ splat: { ...splat, tilt: a } })} /></Row>
            <Row label="Roll"><Slider value={splat.roll ?? 0} min={-180} max={180} step={0.5} onChange={a => setSource({ splat: { ...splat, roll: a } })} /></Row>
            <Row label="Splat opacity"><Slider value={splat.opacity ?? 1} min={0} max={1} step={0.01} onChange={opacity => setSource({ splat: { ...splat, opacity } })} /></Row>
            <Row label="Feather edges"><Slider value={splat.feather ?? 0} min={0} max={0.5} step={0.01} onChange={feather => setSource({ splat: { ...splat, feather } })} /></Row>
            {(['Red', 'Green', 'Blue'] as const).map((channel, i) => (
              <Row key={channel} label={channel + ' gain'}>
                <Slider value={splat.colorGain?.[i] ?? 1} min={0.5} max={2} step={0.01} onChange={value => {
                  const colorGain: [number, number, number] = [...(splat.colorGain ?? [1, 1, 1])]
                  colorGain[i] = value
                  setSource({ splat: { ...splat, colorGain } })
                }} />
              </Row>
            ))}
            <div className="btn-row">
              <button onClick={() => alignScanWithMap()}>Align to map</button>
              <button onClick={matchScanColors}>Match map colors</button>
              {splat.captureId && <button onClick={() => {
                const production = currentProduction()
                const captures = production.captures ?? []
                useStore.setState({ production: { ...production, captures: [...captures.filter(c => c.captureId !== splat.captureId), splat] } })
                getState().setUI({ status: 'Scan placement and blend saved to the capture library' })
              }}>Update library</button>}
              <button disabled={splat.registration == null} onClick={() => getState().undo()}>Undo last edit</button>
            </div>
            <Row label="Flip Y"><Toggle value={splat.flipY} onChange={f => setSource({ splat: { ...splat, flipY: f } })} /></Row>
            <Row label="Show map tiles"><Toggle value={source.showTilesWithSplat} onChange={b => setSource({ showTilesWithSplat: b })} /></Row>
            <div className="btnrow">
              <button onClick={() => setSource({ splat: { ...splat, lon: v.tLon, lat: v.tLat, alt: v.tAlt } })}>Move to subject</button>
              <button className="danger" onClick={() => setSource({ splat: null })}>Remove</button>
            </div>
          </>
        )}
      </Section>}
      {tab === 'source' && <Section title="Credits" collapsed>
        <p className="hint">Map data providers require their attribution to remain visible. DCLScape burns a small, unobtrusive credit line into exports when using Google tiles (toggle in Output). No DCLScape watermark is ever added.</p>
      </Section>}
    </div>
  )
}

export const LeftPanel: FC = () => {
  const tab = useStore(s => s.ui.leftTab)
  const setUI = useStore(s => s.setUI)
  return (
    <aside className="panel left">
      <nav className="tabs">
        {(['presets', 'locations', 'splats', 'source'] as const).map(t => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setUI({ leftTab: t })}>
            {t === 'presets' ? 'Presets' : t === 'locations' ? 'Locations' : t === 'splats' ? 'Splats' : 'Source'}
          </button>
        ))}
      </nav>
      <div className="panel-scroll">
        {tab === 'presets' && <PresetsTab />}
        {tab === 'locations' && <LocationsTab />}
        <div hidden={tab !== 'source'}><SourceTab tab="source" /></div>
        <div hidden={tab !== 'splats'}><SourceTab tab="splats" /></div>
      </div>
    </aside>
  )
}

