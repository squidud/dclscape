// Finding places: the as-you-type geocoder (Photon), Nominatim for street
// addresses, Wikipedia for photos and descriptions, and the lists kept on this
// computer (recent and saved places).
import { distanceMeters } from './geo'
import { LOCATIONS, licenseUrl, type Location, type Photo } from './locations'
import { readStored, writeStored } from './osmStore'

interface SearchResult {
  display_name: string; lat: string; lon: string
  geojson?: { type: string; coordinates: unknown }
}

/** One place: from a geocoder, Wikipedia, the hand-picked list or a saved view. */
export interface Place {
  name: string
  detail: string
  kind: string
  lon: number
  lat: number
  /** [minLon, maxLat, maxLon, minLat] when the place has an extent */
  extent?: [number, number, number, number]
  /** rough size in metres (Wikipedia), when there is no extent */
  size?: number
  osm?: string // e.g. "W123456" for the footprint lookup
  showcaseId?: string
  photo?: Photo
  /** a few words on what it is */
  about?: string
  /** its Wikipedia page */
  wiki?: string
  /** a saved view: the camera, and what it looks at */
  pose?: Location['pose']
  subject?: Location['subject']
}

/** Outer rings of a Nominatim GeoJSON footprint; points get a ~25 m circle. */
export function footprint(r: SearchResult): [number, number][][] {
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
  const detail = [p.name != null ? address : undefined, p.district, p.city !== p.name ? p.city : undefined, p.state, p.country].filter((x, i, all) => x != null && x !== '' && all.indexOf(x) === i).join(', ')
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
export const houseNumber = (q: string): string | null => q.match(/^(\d+[a-z]?)\b/i)?.[1] ?? null

/** Results whose house number matches the query's come first (stable). */
export const hasNumber = (p: Place, n: string): boolean => p.name.startsWith(n + ' ') || p.name.endsWith(' ' + n) || p.detail.startsWith(n + ' ')
export function rankForAddress(places: Place[], q: string): Place[] {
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
export async function nominatimSearch(q: string, signal: AbortSignal): Promise<Place[]> {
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

// 41.8789 · 41.8789° · 41°52'43.9", with N, S, E or W before or after both numbers
const ANGLE = `(-?\\d+(?:\\.\\d+)?)\\s*°?(?:\\s*(\\d+(?:\\.\\d+)?)\\s*['′’](?:\\s*(\\d+(?:\\.\\d+)?)\\s*(?:["″”]|''))?)?`, SIDE = '\\s*([NSEW])?\\s*'
const COORDS = [`${ANGLE}${SIDE}(?:[,;]\\s*|\\s)${ANGLE}${SIDE}`, `${SIDE}${ANGLE}(?:\\s*[,;]|\\s)${SIDE}${ANGLE}`].map(p => new RegExp(`^${p}$`, 'i'))
/** Coordinates as maps write them ("41.8789, -87.6359", 41°52'43.9"N 87°38'09.1"W), or a Google Maps link → a place there. */
export function parseCoords(q: string): Place | null {
  const text = q.trim()
  // the place a link is about, or else the middle of its map
  const link = /^https?:/i.test(text) ? text.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ?? text.match(/[@=](-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i) : null
  let lat: number, lon: number
  if (link != null) { lat = parseFloat(link[1]); lon = parseFloat(link[2]) }
  else {
    const after = text.match(COORDS[0]), m = after ?? text.match(COORDS[1])
    if (m == null) return null
    const angle = (i: number, s: number): { v: number; side: string } => {
      const side = (m[s] ?? '').toUpperCase(), v = Math.abs(parseFloat(m[i])) + (parseFloat(m[i + 1] ?? '0') + parseFloat(m[i + 2] ?? '0') / 60) / 60
      return { v: m[i].startsWith('-') || side === 'S' || side === 'W' ? -v : v, side }
    }
    let [a, b] = after != null ? [angle(1, 4), angle(5, 8)] : [angle(2, 1), angle(6, 5)]
    // both have a letter or neither ("14 E 23" is an address), and east-west may come first
    if (a.side !== '' || b.side !== '') {
      if (/[EW]/.test(a.side)) [a, b] = [b, a]
      if (!/[NS]/.test(a.side) || !/[EW]/.test(b.side)) return null
    }
    lat = a.v; lon = b.v
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  return { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, detail: 'Coordinates', kind: 'Point', lon, lat }
}

/** The real outline of a building or area on OpenStreetMap. */
export async function footprintOf(osm: string): Promise<[number, number][][] | null> {
  try {
    // asked for once per place: the answer is kept like every OpenStreetMap answer (lib/osmStore)
    const name = `foot_${osm}.json`
    let j = await readStored<SearchResult[]>(name)
    if (j == null) {
      const r = await fetch(`https://nominatim.openstreetmap.org/lookup?format=json&polygon_geojson=1&polygon_threshold=0.000005&osm_ids=${osm}`)
      if (!r.ok) return null
      j = await r.json() as SearchResult[]
      await writeStored(name, j)
    }
    return j[0]?.geojson != null ? footprint(j[0]) : null
  } catch { return null }
}

/** Leaves out the parts of an address in another script when the others can be read. */
function latin(detail: string): string {
  const parts = detail.split(', '), read = parts.filter(p => /[A-Za-z0-9]/.test(p))
  return (read.length > 0 ? read : parts).join(', ')
}

/** As-you-type search, biased toward where the camera is. */
export async function photonSearch(q: string, near: { lon: number; lat: number } | null, signal: AbortSignal): Promise<Place[]> {
  const bias = near != null ? `&lon=${near.lon.toFixed(3)}&lat=${near.lat.toFixed(3)}&location_bias_scale=0.3` : ''
  const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=10&lang=en${bias}`, { signal })
  if (!r.ok) throw Error(String(r.status))
  const found = (await r.json() as { features: PhotonFeature[] }).features.map(toPlace)
  // transmitters on a roof are listed under the address of their tower
  return rankForAddress(found.filter(p => !/^[A-Z]{3,4}-(FM|AM|TV|DT)\b/.test(p.name)).map(p => ({ ...p, detail: latin(p.detail) })), q)
}

/** Distance (m) to stand back so a place of this extent fills the frame. */
export function standoff(p: Place): number {
  if (p.extent != null) {
    const [x0, y1, x1, y0] = p.extent
    return Math.max(250, Math.min(25000, distanceMeters(x0, y0, x1, y1) * 0.9))
  }
  return p.size != null ? Math.max(450, Math.min(6000, p.size * 0.6)) : 450
}

// ---- Wikipedia ------------------------------------------------------------------
// Free, no key. Asked once per settled search, once per place the camera is taken
// to and once per preview, never in parallel for the same thing, and remembered for
// the session. Photos are Wikimedia Commons files: free licences that ask for the
// photographer's name, shown in the preview (`about`).

const WIKI = 'https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*'

interface WikiPage {
  title: string; index?: number; description?: string; extract?: string; pageimage?: string; missing?: boolean
  thumbnail?: { source: string; width: number; height: number }
  coordinates?: { lat: number; lon: number; type?: string | null; dim?: string | number | null; globe?: string }[]
  imageinfo?: { descriptionurl: string; extmetadata?: Record<string, { value: string } | undefined> }[]
}

let wikiPause = 0
async function wiki(query: string, signal?: AbortSignal): Promise<WikiPage[]> {
  // (an error, not an empty answer: that would be remembered)
  if (Date.now() < wikiPause) throw Error('waiting')
  const r = await fetch(WIKI + query, { signal })
  if (r.status === 429 || r.status === 503) { wikiPause = Date.now() + 1000 * Math.max(5, Number(r.headers.get('retry-after')) || 60); throw Error('waiting') }
  if (!r.ok) throw Error(String(r.status))
  const j = await r.json() as { query?: { pages?: WikiPage[] } }
  return (j.query?.pages ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
}

// things with coordinates that are not a sight
const NOT_A_PLACE = /\b(meteorite|murder|attack|shooting|bombing|battle|war|siege|crash|accident|disaster|earthquake|explosion|massacre|riot|revolution|treaty|festival|biennial|biennale|world's fair|exposition|exhibition|championships?|tournament|olympics|season|team|club|federation|association|organi[sz]ation|society|institut(e|ion) of|company|corporation|bank|brand|manufacturer|newspaper|magazine|publisher|broadcaster|radio|television station|tv station|record label|agency|ministry|department of|government|parliament of|court of|senate|assembly|union|party|embassy|consulate|school district|public schools|high school|law school|business school|former country|empire|republic|kingdom from|state from|film|album|novel|painting|band|songs?|demolished|defunct|proposed|cancelled|formation|police|fire department|think tank|academ\w* unit)\b/i
const PLACE_TYPES = new Set(['event', 'satellite', 'country'])
const base = (t: string): string => t.replace(/ \([^)]*\)$/, '').replace(/, [^,]+$/, m => (/^, (New York|Washington)$/.test(m) ? m : ''))

const WIKI_KIND: [RegExp, string][] = [
  [/skyscraper|tower\b/i, 'Tower'], [/bridge|viaduct/i, 'Bridge'], [/museum|gallery/i, 'Museum'], [/cathedral|church|basilica|abbey|chapel/i, 'Church'], [/mosque/i, 'Mosque'],
  [/temple|shrine|pagoda/i, 'Temple'], [/castle|fortress|citadel|\bfort\b/i, 'Castle'], [/palace|château/i, 'Palace'], [/stadium|arena|ballpark/i, 'Stadium'], [/airport/i, 'Airport'],
  [/national park/i, 'National park'], [/park|garden/i, 'Park'], [/mountain|peak|volcano|summit|butte|mesa|\bhill\b/i, 'Mountain'], [/waterfall|falls\b/i, 'Waterfall'], [/canyon|valley|gorge/i, 'Valley'],
  [/\blake|reservoir/i, 'Lake'], [/river|canal\b/i, 'River'], [/beach/i, 'Beach'], [/island|atoll/i, 'Island'], [/\bdam\b/i, 'Dam'], [/station/i, 'Station'], [/square|plaza/i, 'Square'],
  [/neighbou?rhood|district|ward|borough|quarter/i, 'District'], [/capital|city|municipality|metropolis/i, 'City'], [/town|commune/i, 'Town'], [/village/i, 'Village'],
  [/statue|monument|memorial/i, 'Monument'], [/building|house|hotel|library|theat(er|re)|opera/i, 'Building'],
]

function fromWiki(p: WikiPage): Place | null {
  const c = p.coordinates?.[0]
  const about = p.description ?? ''
  if (c == null || (c.globe != null && c.globe !== 'earth') || PLACE_TYPES.has((c.type ?? '').split(':')[0]) || NOT_A_PLACE.test(about)) return null
  const name = p.title.replace(/ \([^)]*\)$/, '')
  const size = Number(c.dim)
  // "Tower in Paris, France": what it is, then where
  const what = about.split(/ (?:in|of|on|near|at|from) /)[0]
  const where = about.match(/\b(?:in|of|on|near) ([A-Z].*)$/)?.[1] ?? ''
  return {
    name: base(name), detail: where !== '' ? where : about, about, wiki: p.title,
    kind: WIKI_KIND.find(([re]) => re.test(what))?.[1] ?? '',
    lon: c.lon, lat: c.lat, size: Number.isFinite(size) && size > 0 ? size : undefined,
    photo: photoOf(p),
  }
}

function photoOf(p: WikiPage): Photo | undefined {
  // logos, maps, flags and seals say nothing about the view (and are what PNGs mostly are)
  if (p.thumbnail == null || p.pageimage == null || /\.(svg|gif|png|tiff?)$|(^|_)(logo|map|flag|seal|coat_of_arms|locator|location)(_|\.|$)/i.test(p.pageimage)) return undefined
  return { src: p.thumbnail.source.split('?')[0], file: p.pageimage }
}

const PAGE = '&prop=pageimages|coordinates|description&piprop=thumbnail|name&pithumbsize=330&pilicense=free&pilimit=50&colimit=50&coprop=type|dim|globe'

const searched = new Map<string, Place[]>()
/** Places whose Wikipedia title starts with what was typed, best known first. */
export async function wikiSearch(q: string, signal: AbortSignal): Promise<Place[]> {
  const key = fold(q)
  const had = searched.get(key)
  if (had != null) return had
  let found = (await wiki(`&generator=prefixsearch&redirects=1&gpslimit=10&gpssearch=${encodeURIComponent(q)}${PAGE}`, signal)).map(fromWiki).filter(p => p != null)
  // "castle in bavaria" is no title: look in the articles instead
  if (found.length < 2 && q.length >= 5) {
    const pages = await wiki(`&generator=search&gsrlimit=20&gsrnamespace=0&gsrsearch=${encodeURIComponent(q)}${PAGE}`, signal).catch(() => null)
    if (pages == null) return found
    const more = pages.map(fromWiki).filter(p => p?.photo != null) as Place[]
    found = [...found, ...more.filter(m => !found.some(f => f.wiki === m.wiki))].slice(0, 8)
  }
  searched.set(key, found)
  return found
}

const near = new Map<string, Place[]>()
/** The best-known sights around a point, the most linked-to first. */
export async function placesNearby(lon: number, lat: number, signal: AbortSignal): Promise<Place[]> {
  const key = `${lon.toFixed(2)},${lat.toFixed(2)}`
  const had = near.get(key)
  if (had != null) return had
  let out: Place[] = []
  for (const km of [6, 40]) {
    const pages = await wiki(`&generator=search&gsrlimit=50&gsrsort=incoming_links_desc&gsrnamespace=0&gsrsearch=${encodeURIComponent(`nearcoord:${km}km,${lat.toFixed(4)},${lon.toFixed(4)}`)}${PAGE}`, signal)
    out = pages.map(fromWiki).filter(p => p?.photo != null && p.kind !== '' && !/^(City|Town|Station)$/.test(p.kind)) as Place[]
    if (out.length >= 5) break
  }
  near.set(key, out = out.slice(0, 14))
  return out
}

export interface Details { text?: string; credit?: Photo; nearby?: Place }
const known = new Map<string, Details>()
const plain = (html: string | undefined): string => {
  if (html == null) return ''
  return (new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** What the preview adds: two sentences, who took the photo, or a photo from close by for a bare address. */
export async function details(pl: Place, signal: AbortSignal): Promise<Details> {
  const key = `${pl.wiki ?? pl.name}|${pl.lon.toFixed(4)},${pl.lat.toFixed(4)}`
  const had = known.get(key)
  if (had != null) return had
  const out: Details = {}
  let photo = pl.photo
  if (photo == null && pl.wiki == null) {
    const c = (await wiki(`&generator=geosearch&ggscoord=${pl.lat}|${pl.lon}&ggsradius=250&ggslimit=12${PAGE}`, signal)).map(fromWiki)
    out.nearby = c.find(p => p?.photo != null) ?? undefined
    photo = out.nearby?.photo
  }
  const titles = [pl.wiki, photo?.artist == null && photo?.file != null ? `File:${photo.file}` : undefined].filter(t => t != null)
  if (titles.length > 0) {
    const pages = await wiki(`&redirects=1&prop=extracts|imageinfo&exintro=1&explaintext=1&exsentences=2&iiprop=url|extmetadata&iiextmetadatafilter=Artist|LicenseShortName|LicenseUrl&titles=${encodeURIComponent(titles.join('|'))}`, signal)
    // oxlint-disable-next-line no-control-regex
    out.text = pages.find(p => p.extract != null && p.extract !== '')?.extract?.replace(/\s+/g, ' ').replace(/ \([^)]*[^\x00-\u024F][^)]*\)/g, '')
    const info = pages.find(p => p.imageinfo != null)?.imageinfo?.[0]
    if (info != null && photo != null) {
      const m = info.extmetadata
      out.credit = { ...photo, page: info.descriptionurl, artist: plain(m?.Artist?.value).slice(0, 80) || 'Unknown', license: plain(m?.LicenseShortName?.value), licenseUrl: licenseUrl(plain(m?.LicenseShortName?.value)) }
    }
  }
  known.set(key, out)
  return out
}

/** A larger version of a Commons thumbnail (only standard widths are served). */
export const larger = (src: string): string => src.replace('/330px-', '/500px-')

// ---- one list -------------------------------------------------------------------

/** What it is and where, on one line. */
export const describe = (p: Place): string => [p.detail.toLowerCase().includes(p.kind.toLowerCase()) ? '' : p.kind, p.detail].filter(s => s !== '').join(' · ')

/** For comparing names: no accents, no case, no punctuation. */
export const fold = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const sizeOf = (p: Place): number => (p.extent != null ? distanceMeters(p.extent[0], p.extent[3], p.extent[2], p.extent[1]) : p.size ?? 0)
const AREA = /city|town|village|state|province|district|county|country|island|lake|region/i, SPOT = /station|stop|address|building|street|airport|shop|hotel|tower/i
function same(a: Place, b: Place): boolean {
  if ((AREA.test(a.kind) && SPOT.test(b.kind)) || (SPOT.test(a.kind) && AREA.test(b.kind))) return false
  const x = fold(a.name), y = fold(b.name)
  if (x === '' || y === '' || !(x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ') || x.endsWith(' ' + y) || y.endsWith(' ' + x))) return false
  const d = distanceMeters(a.lon, a.lat, b.lon, b.lat)
  return d < Math.max(350, Math.min(20000, Math.max(sizeOf(a), sizeOf(b)) * 0.6)) && (x === y || d < 800)
}

/**
 * The geocoder's and Wikipedia's answers as one list without doubles. A place both
 * know keeps the geocoder's outline and gains the photo; what is famous enough for
 * Wikipedia comes first, unless a street address was typed.
 */
export function mergePlaces(q: string, found: Place[], famous: Place[]): Place[] {
  const rows: { p: Place; rank: number }[] = []
  const address = houseNumber(q) != null
  found.forEach((p, i) => {
    const twin = rows.find(r => same(r.p, p))
    if (twin != null) { twin.p.extent ??= p.extent; twin.p.osm ??= p.osm; return }
    rows.push({ p: { ...p }, rank: address ? i : i + 4.5 })
  })
  famous.forEach((w, i) => {
    const r = rows.find(r => same(r.p, w))
    if (r == null) { rows.push({ p: w, rank: address ? 100 + i : w.photo != null ? i : i + 6 }); return }
    if (r.p.photo != null) return
    if (w.detail !== '' && w.detail !== w.about && w.detail.length < r.p.detail.length) r.p.detail = w.detail
    Object.assign(r.p, { photo: w.photo, about: w.about, wiki: w.wiki, size: w.size, kind: r.p.kind === '' || r.p.kind === 'Address' || r.p.kind === 'Building' ? (w.kind || r.p.kind) : r.p.kind })
    r.rank = Math.min(r.rank, address ? r.rank : i)
  })
  const list = rows.sort((a, b) => a.rank - b.rank).map(r => r.p)
  // streets and shops elsewhere that share the name of a sight only get in the way
  let bare = 0
  const crowded = !address && !/\d/.test(q) && list.filter(p => p.photo != null).length >= 3
  return list.filter(p => !crowded || p.photo != null || ++bare <= 3).slice(0, 12)
}

export const showcasePlace = (l: Location): Place => ({ name: l.name, detail: l.region, kind: '', ...l.subject, showcaseId: l.id, photo: l.photo, wiki: l.wiki })
/** the hand-picked place this is, also when the search found it (its opening view is better than a worked-out one) */
export function showcaseOf(p: Place): Location | undefined {
  if (p.showcaseId != null) return LOCATIONS.find(l => l.id === p.showcaseId)
  if (p.pose != null) return undefined
  const n = fold(p.name)
  return LOCATIONS.find(l => (n === fold(l.name) || n === fold(l.wiki)) &&
    Math.hypot((l.subject.lon - p.lon) * Math.cos(p.lat * Math.PI / 180), l.subject.lat - p.lat) * 111.32 < 3)
}

// ---- kept on this computer ------------------------------------------------------

const RECENT_KEY = 'dclscape-recent-places', SAVED_KEY = 'dclscape-saved-places'
export const samePlace = (a: Place, b: Place): boolean => Math.abs(a.lon - b.lon) < 1e-6 && Math.abs(a.lat - b.lat) < 1e-6 && (a.pose == null) === (b.pose == null) && (a.pose == null || Math.abs(a.pose.heading - b.pose!.heading) < 0.01)
const load = (key: string): Place[] => { try { const l = JSON.parse(localStorage.getItem(key) ?? '[]') as Place[]; return Array.isArray(l) ? l : [] } catch { return [] } }
const store = (key: string, list: Place[]): Place[] => { localStorage.setItem(key, JSON.stringify(list)); return list }
export const loadRecent = (): Place[] => load(RECENT_KEY)
export const addRecent = (p: Place): Place[] => store(RECENT_KEY, [p, ...loadRecent().filter(r => !samePlace(r, p))].slice(0, 12))
export const clearRecent = (): Place[] => store(RECENT_KEY, [])
export const loadSaved = (): Place[] => load(SAVED_KEY)
export const toggleSaved = (p: Place): Place[] => { const l = loadSaved(); return store(SAVED_KEY, l.some(r => samePlace(r, p)) ? l.filter(r => !samePlace(r, p)) : [p, ...l].slice(0, 200)) }
