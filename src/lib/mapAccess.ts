// Checks a map key, token or address before it is used, and says in plain words what is wrong with it.
// It asks the map services themselves, nobody else, and a key is never part of what it reports.
import { Matrix4, Vector3 } from 'three'
import { ecefToGeo } from './geo'

/** Google Photorealistic 3D Tiles on Cesium ion */
export const ION_GOOGLE_TILES = '2275207'

export type KeyKind = 'ion' | 'google' | 'url'
/** what a pasted text is: ion tokens are JWTs ("eyJ…"), Google keys start with "AIza" */
export function kindOfKey(text: string): KeyKind | null {
  const t = text.trim()
  return /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(t) ? 'ion' : /^AIza[\w-]{35}$/.test(t) ? 'google' : /^https?:\/\/[^\s/]+\/?\S*$/i.test(t) ? 'url' : null
}

/** `asset`: the key is fine, the map is not in the account yet. `unsure`: nobody could tell, so it may be used anyway. */
export type Check = { ok: true; place?: { lon: number; lat: number; size: number } | null } | { ok: false; why: 'key' | 'asset' | 'unsure'; text: string }
type Ask = (url: string, init?: RequestInit) => Promise<Response>
const ask: Ask = (url, init) => fetch(url, { signal: AbortSignal.timeout(15000), ...init })
const no = (why: 'key' | 'asset' | 'unsure', text: string): Check => ({ ok: false, why, text })
const busy = (who: string, status: number): Check => no('unsure', status === 429
  ? `${who} says this account has used up its requests for now. Check your usage there, or try again later.`
  : `${who} answered with an error (${status}). Try again in a moment.`)
const silent = (who: string): Check => no('unsure', `No answer from ${who}. Check your internet connection and try again.`)

export async function checkIon(token: string, asset = ION_GOOGLE_TILES, get = ask): Promise<Check> {
  const r = await get(`https://api.cesium.com/v1/assets/${encodeURIComponent(asset)}/endpoint?access_token=${encodeURIComponent(token)}`).catch(() => null)
  if (r == null) return silent('Cesium')
  if (r.ok) return { ok: true }
  if (r.status === 401) return no('key', 'Cesium did not accept this token. Copy it again with the copy button, so no part is missing. If it is a token you made yourself, use the Default Token instead.')
  if (r.status === 403 || r.status === 404) return no('asset', 'Your token works, but Google’s 3D map isn’t in your Cesium account yet. Go back one step and click Add to my assets.')
  return busy('Cesium', r.status)
}

export async function checkGoogle(key: string, get = ask): Promise<Check> {
  const r = await get(`https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(key)}`).catch(() => null)
  if (r == null) return silent('Google')
  if (r.ok) return { ok: true }
  const said = await r.text().catch(() => '')
  if (/API_KEY_INVALID/.test(said) || r.status === 401) return no('key', 'Google did not accept this key. Copy it again, so no part is missing.')
  if (/BILLING/i.test(said)) return no('asset', 'Your key works, but its Google Cloud project has no billing account. Turn on billing for it, then try again.')
  if (/SERVICE_DISABLED|has not been used|is disabled/i.test(said)) return no('asset', 'Your key works, but the Map Tiles API is off in its project. Go back one step and click Enable. It can take a few minutes to start working.')
  if (/API_KEY_\w*BLOCKED|referer|are blocked/i.test(said)) return no('key', 'This key is restricted. In Google Cloud, let it use the Map Tiles API and remove any website restriction.')
  if (r.status === 403) return no('key', 'Google refused this key for its 3D map. Accounts billed in the European Economic Area can’t use it: Cesium ion is the way there.')
  return busy('Google', r.status)
}

interface Volume { region?: number[]; box?: number[]; sphere?: number[] }
/** where on the globe a tileset stands, and its rough width in metres; null: it isn't placed on the globe */
export function placeOf(root: { boundingVolume?: Volume; transform?: number[] }): { lon: number; lat: number; size: number } | null {
  const v = root.boundingVolume
  if (v?.region != null) {
    const [west, south, east, north] = v.region
    const lat = (south + north) / 2, wide = (east < west ? east + 2 * Math.PI : east) - west
    const lon = west + wide / 2
    return { lon: (lon > Math.PI ? lon - 2 * Math.PI : lon) * 180 / Math.PI, lat: lat * 180 / Math.PI, size: 6.371e6 * Math.max(wide * Math.cos(lat), north - south) }
  }
  const c = v?.box ?? v?.sphere
  if (c == null) return null
  const m = new Matrix4()
  if (root.transform?.length === 16) m.fromArray(root.transform)
  const centre = new Vector3(c[0], c[1], c[2]).applyMatrix4(m)
  if (Math.abs(centre.length() - 6.371e6) > 60000) return null
  const half = v?.box != null ? Math.max(...[3, 6, 9].map(i => Math.hypot(c[i], c[i + 1], c[i + 2]))) : c[3]
  const at = ecefToGeo(centre)
  return { lon: at.lon, lat: at.lat, size: 2 * half * m.getMaxScaleOnAxis() }
}

export async function checkTiles(url: string, get = ask): Promise<Check> {
  const r = await get(url).catch(() => null)
  if (r == null) return no('unsure', 'No answer from this address. Check it for typing mistakes. The server also has to allow other apps to read its files (CORS).')
  if (r.status === 401 || r.status === 403) return no('key', 'The server refused access to this address. It has to work without signing in.')
  if (r.status === 404) return no('key', 'There is nothing at this address. It should end in the name of the main file, usually tileset.json.')
  if (!r.ok) return busy('The server', r.status)
  const j = await r.json().catch(() => null) as { asset?: unknown; root?: Parameters<typeof placeOf>[0] } | null
  if (j?.asset == null || j.root == null) return no('key', 'This isn’t a 3D Tiles file. The address should lead to the main file, usually tileset.json.')
  return { ok: true, place: placeOf(j.root) }
}
