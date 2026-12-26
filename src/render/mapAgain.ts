// Map tiles that could not be fetched are asked for again. The map library gives a tile up after one try, and its login
// after one renewal, so a short drop of the internet left holes in the view until the app was opened again.
import type { TilesRenderer } from '3d-tiles-renderer'

interface Tile { internal: { loadingState: number } }
/** what the library keeps to itself */
interface Inside {
  root: unknown
  rootLoadingState: number
  plugins: { auth?: { _tokenRefreshPromise?: unknown } }[]
  stats: { failed: number }
  lruCache: { remove(tile: Tile): boolean }
  addEventListener(type: string, run: (e: never) => void): void
  removeEventListener(type: string, run: (e: never) => void): void
  dispatchEvent(e: { type: string }): void
}
const FAILED = -1, UNLOADED = 0
const SOONEST = 1000, LATEST = 30000

/** Whether asking again can help: no answer at all, or a server that is busy or down. A refused key or a missing tile stays as it is. */
export function worthAgain(message: string): boolean {
  const code = Number(/(?:error code|status) (\d{3})\b/.exec(message)?.[1] ?? 0)
  return code > 0 ? code >= 500 || code === 429 || code === 408 : /fetch|network|load failed|connection|internet|offline|timed out/i.test(message)
}

/** Watches the map; `tell` gets a line for the user, or '' once the map answers again. */
export function askAgain(map: TilesRenderer, tell: (line: string) => void): { away: () => boolean; stop: () => void } {
  const tiles = map as unknown as Inside
  const lost = new Set<Tile>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let wait = SOONEST, rootLost = false, said = ''
  const say = (line: string): void => { if (line !== said) tell(said = line) }

  const again = (): void => {
    clearTimeout(timer); timer = undefined
    // a renewal that failed is kept, and would fail every tile after it
    for (const p of tiles.plugins) if (p.auth?._tokenRefreshPromise != null) p.auth._tokenRefreshPromise = null
    // out of the cache: a tile that is in it is never asked for
    for (const t of lost) if (t.internal.loadingState === FAILED) { tiles.stats.failed--; tiles.lruCache.remove(t) }
    if (rootLost && tiles.root == null) tiles.rootLoadingState = UNLOADED
    lost.clear(); rootLost = false
    tiles.dispatchEvent({ type: 'needs-update' })
  }
  const onError = (e: { tile: Tile | null; error?: Error }): void => {
    const message = e.error?.message ?? 'a tile could not be loaded'
    if (!worthAgain(message)) {
      say(e.tile == null && /(?:error code|status) 40[013]\b/.test(message) ? 'The map did not accept your key. Check it under Source' : `Map: ${message}`)
      return
    }
    if (e.tile != null) lost.add(e.tile); else rootLost = true
    if (timer != null) return
    // one lost tile is nothing to report: only when the next try fails too
    if (wait > SOONEST) say('No answer from the map. Trying again')
    timer = setTimeout(again, wait)
    wait = Math.min(LATEST, wait * 2)
  }
  const onLoad = (): void => { if (lost.size === 0 && !rootLost) { wait = SOONEST; say('') } }
  const onOnline = (): void => { if (timer != null) { wait = SOONEST; again() } }

  tiles.addEventListener('load-error', onError)
  tiles.addEventListener('load-tileset', onLoad)
  tiles.addEventListener('load-model', onLoad)
  window.addEventListener('online', onOnline)
  return {
    away: () => timer != null,
    stop: () => {
      clearTimeout(timer)
      tiles.removeEventListener('load-error', onError)
      tiles.removeEventListener('load-tileset', onLoad)
      tiles.removeEventListener('load-model', onLoad)
      window.removeEventListener('online', onOnline)
    },
  }
}
