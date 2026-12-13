// Permanent store for OpenStreetMap data. The public Overpass servers are
// shared, overloaded, and ban connections that ask too much, so every answer
// is kept for good and an area is never downloaded twice:
//  - desktop app: one file per entry in the app's data folder (osm/), via Tauri
//  - dev server: the repo's .osm-cache/ folder (vite.config.ts osmDevStore),
//    shared by every browser profile, the sandbox and the capture tools
//  - anywhere else: the browser's Cache Storage
// Entries never expire on their own and survive app updates.

import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './native'

interface Backend {
  names(): Promise<string[]>
  read(name: string): Promise<string | null>
  write(name: string, text: string): Promise<void>
}

const tauriBackend: Backend = {
  names: () => invoke<string[]>('osm_names'),
  read: name => invoke<string | null>('osm_read', { name }),
  write: (name, text) => invoke<void>('osm_write', { name, text }),
}

const devBackend: Backend = {
  async names() {
    const r = await fetch('/__osm/')
    if (!r.ok) throw new Error(`osm store: HTTP ${r.status}`)
    return await r.json() as string[]
  },
  async read(name) {
    const r = await fetch(`/__osm/${encodeURIComponent(name)}`)
    if (r.status === 404) return null
    if (!r.ok) throw new Error(`osm store: HTTP ${r.status}`)
    return await r.text()
  },
  async write(name, text) {
    const r = await fetch(`/__osm/${encodeURIComponent(name)}`, { method: 'PUT', body: text })
    if (!r.ok) throw new Error(`osm store: HTTP ${r.status}`)
  },
}

const CACHE_NAME = 'dclscape-osm-store'
const cacheUrl = (name: string): string => `https://osm-store.dclscape.local/${encodeURIComponent(name)}`
const cacheBackend: Backend = {
  async names() {
    if (typeof caches === 'undefined') return []
    const c = await caches.open(CACHE_NAME)
    return (await c.keys()).map(r => decodeURIComponent(new URL(r.url).pathname.slice(1)))
  },
  async read(name) {
    if (typeof caches === 'undefined') return null
    const hit = await (await caches.open(CACHE_NAME)).match(cacheUrl(name))
    return hit != null ? await hit.text() : null
  },
  async write(name, text) {
    if (typeof caches === 'undefined') return
    await (await caches.open(CACHE_NAME)).put(cacheUrl(name), new Response(text, { headers: { 'content-type': 'application/json' } }))
  },
}

let chosen: Promise<Backend> | null = null
function backend(): Promise<Backend> {
  chosen ??= (async () => {
    if (isTauri()) return tauriBackend
    if (import.meta.env.DEV) {
      try { await devBackend.names(); return devBackend } catch { /* no dev store: fall back */ }
    }
    return cacheBackend
  })()
  return chosen
}

let nameList: Promise<Set<string>> | null = null

/** names of everything stored */
export async function storedNames(): Promise<Set<string>> {
  nameList ??= backend().then(b => b.names()).then(n => new Set(n)).catch(() => { nameList = null; return new Set<string>() })
  return nameList
}

export async function readStored<T>(name: string): Promise<T | null> {
  try {
    const text = await (await backend()).read(name)
    return text == null ? null : JSON.parse(text) as T
  } catch { return null }
}

export async function writeStored(name: string, value: unknown): Promise<void> {
  try {
    await (await backend()).write(name, JSON.stringify(value))
    ;(await storedNames()).add(name)
  } catch (e) {
    console.warn('Could not store OpenStreetMap data:', e)
  }
}

/** a store name for an arbitrary key (a query): letters, digits and a hash */
export async function hashedName(prefix: string, key: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return `${prefix}_${Array.from(new Uint8Array(d).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('')}.json`
}
