// Project files, the way desktop apps handle documents:
//  - Save (Ctrl+S) writes over the file the project came from; only the first
//    save of a new project asks where to put it.
//  - Save As (Ctrl+Shift+S) picks a new file, which becomes the project's file.
//  - Open (Ctrl+O) / New (Ctrl+N) / Recent ask to save unsaved changes first.
// The file path is kept with the project (persisted), so Save still goes to the
// same file after the app restarts. In a plain browser (dev) there are no paths:
// Save downloads a copy.

import { isTauri, nativeOpenPath, nativeSaveAs, readBytes, writeBytes } from '../lib/native'
import { unpackProject } from '../lib/projectArchive'
import { currentProduction, newProduction, openProduction, parseProduction, serializeProduction, signature } from './production'
import { getState, useStore, type Production } from './store'

export interface RecentProject { key: string; label: string; path?: string; text?: string }
const RECENT_KEY = 'dclscape-recent-productions'
const RECENT_MAX = 8

export function loadRecent(): RecentProject[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as RecentProject[] } catch { return [] }
}

function remember(entry: RecentProject): void {
  // desktop: remember the file, not a copy of it (copies filled localStorage and went stale)
  const keyOf = (r: RecentProject): string => r.path ?? r.key
  const next = [entry, ...loadRecent().filter(r => keyOf(r) !== keyOf(entry))].slice(0, RECENT_MAX)
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* recent list is a convenience */ }
  window.dispatchEvent(new Event('dclscape-recent'))
}

export function isDirty(): boolean {
  return getState().savedSignature !== signature(currentProduction())
}

const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path
const safeName = (name: string): string => name.trim().replace(/[^\w-]+/g, '_') || 'Untitled'
const locked = (): boolean => { const ui = getState().ui; return ui.exporting || ui.recording }
const status = (text: string): void => getState().setUI({ status: text })
let busy = false

/** Save the project. Returns true when it was written (false if cancelled or failed). */
export async function saveProject(saveAs = false): Promise<boolean> {
  if (busy || locked()) return false
  busy = true
  try {
    const current = currentProduction()
    const text = serializeProduction(current)
    const blob = new Blob([text], { type: 'application/json' })
    let path = getState().filePath
    if (isTauri()) {
      if (saveAs || path == null) path = await nativeSaveAs(blob, path != null ? fileName(path) : `${safeName(current.name)}.dclscape.json`, { name: 'DCLScape project', extensions: ['json'] })
      else await writeBytes(path, blob)
      useStore.setState({ savedSignature: signature(current), filePath: path })
      remember({ key: current.id, label: current.name, path })
      status(`Saved ${fileName(path)}`)
    } else {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${safeName(current.name)}.dclscape.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
      useStore.setState({ savedSignature: signature(current) })
      remember({ key: current.id, label: current.name, text })
      status(`Saved ${current.name} (downloaded: browsers can't overwrite files)`)
    }
    return true
  } catch (e) {
    if ((e as Error)?.name !== 'AbortError') status(`Could not save: ${(e as Error)?.message ?? String(e)}`)
    return false
  } finally { busy = false }
}

/**
 * Unsaved changes: ask Save / Don't Save / Cancel. Resolves true when it's fine
 * to go on (saved or discarded).
 */
export async function confirmDiscard(doing: string): Promise<boolean> {
  if (!isDirty()) return true
  const name = currentProduction().name || 'Untitled Project'
  if (isTauri()) {
    const { message } = await import('@tauri-apps/plugin-dialog')
    const r = await message(`Do you want to save the changes to “${name}” before ${doing}?`, {
      title: 'DCLScape', kind: 'warning', buttons: { yes: 'Save', no: "Don't Save", cancel: 'Cancel' },
    })
    if (r === 'Yes' || r === 'Save') return saveProject()
    return r === 'No' || r === "Don't Save"
  }
  return confirm(`“${name}” has unsaved changes. Discard them and go on ${doing}?`)
}

function adopt(next: Production, path: string | null, label: string): void {
  openProduction(next, signature(next), path)
  remember(path != null ? { key: next.id, label: next.name, path } : { key: next.id, label: next.name, text: serializeProduction(next) })
  status(`Opened ${label}`)
}

async function parseFile(bytes: Uint8Array, name: string): Promise<Production> {
  return name.toLowerCase().endsWith('.dclscape') ? unpackProject(new Blob([bytes as BlobPart])) : parseProduction(new TextDecoder().decode(bytes))
}

/** Open a project file from disk (by path in the desktop app). */
export async function openProjectPath(path: string): Promise<void> {
  try {
    const next = await parseFile(await readBytes(path), path)
    // a portable .dclscape archive is opened as a copy: Save must not overwrite the archive with plain JSON
    adopt(next, path.toLowerCase().endsWith('.dclscape') ? null : path, fileName(path))
  } catch (e) {
    status(`Could not open ${fileName(path)}: ${(e as Error).message}`)
  }
}

/** File › Open (Ctrl+O). */
export async function openProject(): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('opening another project'))) return
  if (isTauri()) {
    let path: string
    try {
      path = await nativeOpenPath('Open project', [{ name: 'DCLScape project', extensions: ['json', 'dclscape'] }])
    } catch { return }
    await openProjectPath(path)
    return
  }
  const input = document.createElement('input')
  input.type = 'file'; input.accept = '.json,.dclscape'
  input.onchange = () => {
    const f = input.files?.[0]
    if (f == null) return
    void f.arrayBuffer().then(b => parseFile(new Uint8Array(b), f.name)).then(next => adopt(next, null, f.name), (e: Error) => status(`Could not open: ${e.message}`))
  }
  input.click()
}

/** Open an entry of the Recent list. */
export async function openRecent(entry: RecentProject): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('opening another project'))) return
  if (entry.path != null) { await openProjectPath(entry.path); return }
  if (entry.text != null) {
    try { adopt(parseProduction(entry.text), null, entry.label) } catch (e) { status(`Could not open: ${(e as Error).message}`) }
  }
}

/** File › New (Ctrl+N). */
export async function newProject(): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('starting a new project'))) return
  newProduction()
  status('New project')
}

/** Window title: project, file and an unsaved-changes mark, like other desktop apps. */
export function windowTitle(): string {
  const path = getState().filePath
  const name = currentProduction().name || 'Untitled Project'
  return `${path != null ? fileName(path) : name}${isDirty() ? ' *' : ''} — DCLScape`
}

let closeHooked = false
/** Desktop: closing the window with unsaved changes asks first. */
export async function hookWindowClose(): Promise<void> {
  if (!isTauri() || closeHooked) return
  closeHooked = true
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().onCloseRequested(async e => {
    try {
      if (locked() || !isDirty()) return
      if (!(await confirmDiscard('closing'))) e.preventDefault()
    } catch {
      // never trap the user in the app because a dialog failed
    }
  })
}
