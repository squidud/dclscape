// The desktop app's webview batches and rate-limits localStorage writes, and
// anything not yet flushed is lost when the app quits or an installer replaces
// it. That silently reverted projects and dropped the world-source key. In the
// desktop app, localStorage is mirrored into a file in the app's data folder
// (written promptly by the Rust side) and restored from it on startup.
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './native'

const FLUSH_MS = 600

function snapshot(): string {
  const all: Record<string, string> = {}
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k != null) all[k] = localStorage.getItem(k) ?? ''
  }
  return JSON.stringify({ version: 1, items: all })
}

/** Restore the mirrored state into localStorage. Call before the store module loads. */
export async function restoreDurableStorage(): Promise<void> {
  if (!isTauri()) return
  try {
    const text = await invoke<string | null>('load_state')
    if (text == null) return
    const data = JSON.parse(text) as { items?: Record<string, string> }
    for (const [k, v] of Object.entries(data.items ?? {})) localStorage.setItem(k, v)
  } catch (e) {
    console.warn('Could not restore saved app state', e)
  }
}

let writeNow: () => Promise<void> = () => Promise.resolve()
/** Write what localStorage holds now and wait for it (before the window closes). */
export const flushDurableStorage = (): Promise<void> => writeNow()

/** Mirror every later localStorage change into the state file. */
export function mirrorDurableStorage(): void {
  if (!isTauri()) return
  let last = snapshot()
  let timer: number | null = null
  let writing = false
  const flush = (): void => {
    timer = null
    if (writing) { schedule(); return }
    const text = snapshot()
    if (text === last) return
    writing = true
    invoke('save_state', { text }).then(() => { last = text }, e => console.warn('Could not save app state', e)).finally(() => { writing = false })
  }
  const schedule = (): void => { if (timer == null) timer = window.setTimeout(flush, FLUSH_MS) }
  writeNow = async () => {
    while (writing) await new Promise(r => setTimeout(r, 20))
    const text = snapshot()
    if (text === last) return
    writing = true
    try { await invoke('save_state', { text }); last = text } finally { writing = false }
  }
  const { setItem, removeItem, clear } = Storage.prototype
  Storage.prototype.setItem = function (k: string, v: string) { setItem.call(this, k, v); if (this === localStorage) schedule() }
  Storage.prototype.removeItem = function (k: string) { removeItem.call(this, k); if (this === localStorage) schedule() }
  Storage.prototype.clear = function () { clear.call(this); if (this === localStorage) schedule() }
  // first run with this build: seed the file from what localStorage has now
  void invoke('save_state', { text: last }).catch(() => {})
  window.addEventListener('pagehide', flush)
}
