// Project files, the way Adobe apps handle documents:
//  - A project is one .dclscape file (registered with the system: double-click
//    opens it in DCLScape, in the running window if there is one).
//  - Save (Ctrl+S) writes over the project's file; only the first save of a
//    new project asks where. Save As (Ctrl+Shift+S) moves the project to a new
//    file. Save a Copy (Ctrl+Alt+S) writes a copy and stays on the current file.
//  - Revert reloads the last saved version. Close (Ctrl+W), Open (Ctrl+O),
//    New (Ctrl+N) and Open Recent ask to save unsaved changes first.
//  - Package Project writes a .dclpack: the project plus the street map it uses,
//    to move it to another computer. Opening one opens a copy.
//  - Projects from before 0.6.8 (.dclscape.json) open as before; saving one
//    asks once where to write it in the .dclscape format (the old file stays).
// The file path is kept with the project (persisted), so Save still goes to the
// same file after the app restarts. In a plain browser (dev) there are no paths:
// Save downloads a copy.

import { flushDurableStorage } from '../lib/durableStorage'
import { isTauri, nativeOpenPath, nativeSaveAs, readBytes, writeBytes } from '../lib/native'
import { packProject, unpackProject } from '../lib/projectArchive'
import { currentProduction, newProduction, openProduction, parseProduction, serializeProduction, signature } from './production'
import { flushStore, getState, useStore, type Production } from './store'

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

export const PROJECT_EXT = 'dclscape'
export const PACKAGE_EXT = 'dclpack'
const PROJECT_FILTER = { name: 'DCLScape Project', extensions: [PROJECT_EXT] }
const OPEN_FILTERS = [{ name: 'DCLScape Project', extensions: [PROJECT_EXT, PACKAGE_EXT, 'json'] }, { name: 'Packaged project', extensions: [PACKAGE_EXT] }]

const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path
/** a project file written before the .dclscape format (plain .json) */
const isLegacy = (path: string): boolean => path.toLowerCase().endsWith('.json')
/** the file name without .dclscape / .dclscape.json / .json / .dclpack */
export const baseName = (path: string): string => fileName(path).replace(/(\.dclscape)?\.json$|\.dclscape$|\.dclpack$/i, '')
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
      const legacy = path != null && isLegacy(path)
      if (saveAs || path == null || legacy) path = await nativeSaveAs(blob, `${path != null ? baseName(path) : safeName(current.name)}.${PROJECT_EXT}`, PROJECT_FILTER)
      else await writeBytes(path, blob)
      useStore.setState({ savedSignature: signature(current), filePath: path })
      remember({ key: current.id, label: current.name, path })
      status(legacy ? `Saved ${fileName(path)} in the new .${PROJECT_EXT} format (the old file is unchanged)` : `Saved ${fileName(path)}`)
    } else {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${safeName(current.name)}.${PROJECT_EXT}`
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

/** `hurt`: how many damaged parts of it had to be put back to their defaults */
function adopt({ next, hurt }: Read, path: string | null, label: string): void {
  openProduction(next, signature(next), path)
  remember(path != null ? { key: next.id, label: next.name, path } : { key: next.id, label: next.name, text: serializeProduction(next) })
  const scan = next.shots.some(s => (s.project.source as { splat?: unknown }).splat != null)
  status(`Opened ${label}${hurt > 0 ? `. ${hurt} damaged ${hurt === 1 ? 'part was' : 'parts were'} left out or reset` : scan ? '. Its 3D scan is not shown: DCLScape no longer supports scans' : ''}`)
}

/** a packaged project: starts with the archive's magic, whatever its extension */
const isPackage = (bytes: Uint8Array): boolean => new TextDecoder().decode(bytes.subarray(0, 8)) === 'DCLPACK1'

interface Read { next: Production; hurt: number }
async function read(file: Uint8Array | string): Promise<Read> {
  let hurt = 0
  const bad = (): void => { hurt++ }
  const next = typeof file === 'string' ? parseProduction(file, bad) : isPackage(file) ? await unpackProject(new Blob([file as BlobPart]), bad) : parseProduction(new TextDecoder().decode(file), bad)
  return { next, hurt }
}

/** Open a project file from disk (by path in the desktop app). */
export async function openProjectPath(path: string): Promise<void> {
  try {
    const bytes = await readBytes(path)
    const next = await read(bytes)
    // a package opens as a copy: Save must not overwrite the package with a plain project
    adopt(next, isPackage(bytes) ? null : path, fileName(path))
  } catch (e) {
    status(`Could not open ${fileName(path)}: ${(e as Error).message}`)
  }
}

/** A file handed to the app by the system (double-click, Open With, a second launch). */
export async function openFromSystem(path: string): Promise<void> {
  if (getState().filePath === path && !isDirty()) return
  if (busy || locked() || !(await confirmDiscard('opening another project'))) return
  await openProjectPath(path)
}

/** File › Save a Copy (Ctrl+Alt+S): write the project to another file and keep working on this one. */
export async function saveCopy(): Promise<void> {
  if (busy || locked() || !isTauri()) { if (!isTauri()) void saveProject(); return }
  busy = true
  try {
    const current = currentProduction()
    const path = getState().filePath
    const out = await nativeSaveAs(new Blob([serializeProduction(current)], { type: 'application/json' }), `${path != null ? baseName(path) : safeName(current.name)} copy.${PROJECT_EXT}`, PROJECT_FILTER)
    status(`Saved a copy: ${fileName(out)}`)
  } catch (e) {
    if ((e as Error)?.name !== 'AbortError') status(`Could not save a copy: ${(e as Error)?.message ?? String(e)}`)
  } finally { busy = false }
}

/** File › Package Project: the project plus the street map it uses, in one .dclpack to move between computers. */
export async function packageProject(): Promise<void> {
  if (busy || locked() || !isTauri()) return
  busy = true
  try {
    const current = currentProduction()
    const path = getState().filePath
    status('Packaging project…')
    const out = await nativeSaveAs(await packProject(current), `${path != null ? baseName(path) : safeName(current.name)}.${PACKAGE_EXT}`, { name: 'Packaged DCLScape project', extensions: [PACKAGE_EXT] })
    status(`Packaged ${fileName(out)}`)
  } catch (e) {
    status((e as Error)?.name === 'AbortError' ? '' : `Could not package: ${(e as Error)?.message ?? String(e)}`)
  } finally { busy = false }
}

/** File › Revert: back to the last saved version of the file. */
export async function revertProject(): Promise<void> {
  const path = getState().filePath
  if (busy || locked() || path == null || !isDirty()) return
  const ok = await confirmRevert(currentProduction().name || fileName(path))
  if (ok) await openProjectPath(path)
}

async function confirmRevert(name: string): Promise<boolean> {
  if (isTauri()) {
    const { ask } = await import('@tauri-apps/plugin-dialog')
    return ask(`Revert “${name}” to the last saved version? Changes since then are lost.`, { title: 'DCLScape', kind: 'warning', okLabel: 'Revert', cancelLabel: 'Cancel' })
  }
  return confirm(`Revert “${name}” to the last saved version?`)
}

export function clearRecent(): void {
  try { localStorage.removeItem(RECENT_KEY) } catch { /* convenience only */ }
  window.dispatchEvent(new Event('dclscape-recent'))
}

/** File › Open (Ctrl+O). */
export async function openProject(): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('opening another project'))) return
  if (isTauri()) {
    let path: string
    try {
      path = await nativeOpenPath('Open Project', OPEN_FILTERS)
    } catch { return }
    await openProjectPath(path)
    return
  }
  const input = document.createElement('input')
  input.type = 'file'; input.accept = `.${PROJECT_EXT},.${PACKAGE_EXT},.json`
  input.onchange = () => {
    const f = input.files?.[0]
    if (f == null) return
    void f.arrayBuffer().then(b => read(new Uint8Array(b))).then(next => adopt(next, null, f.name), (e: Error) => status(`Could not open: ${e.message}`))
  }
  input.click()
}

/** Open an entry of the Recent list. */
export async function openRecent(entry: RecentProject): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('opening another project'))) return
  if (entry.path != null) { await openProjectPath(entry.path); return }
  if (entry.text != null) {
    try { adopt(await read(entry.text), null, entry.label) } catch (e) { status(`Could not open: ${(e as Error).message}`) }
  }
}

/** File › New (Ctrl+N). */
export async function newProject(): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('starting a new project'))) return
  newProduction()
  status('New project')
}

/** File › Close Project (Ctrl+W): leaves an empty, untitled project. */
export async function closeProject(): Promise<void> {
  if (busy || locked() || !(await confirmDiscard('closing it'))) return
  newProduction()
  status('Project closed')
}

/** Window title: project, file and an unsaved-changes mark, like other desktop apps. */
export function windowTitle(dirty = isDirty()): string {
  const path = getState().filePath
  const name = currentProduction().name || 'Untitled Project'
  return `${path != null ? fileName(path) : name}${dirty ? ' *' : ''} — DCLScape`
}

let closeHooked = false
async function confirmEndRender(): Promise<boolean> {
  const { ask } = await import('@tauri-apps/plugin-dialog')
  return ask('A render is running. Closing DCLScape ends it. The frames finished so far are kept.', { title: 'DCLScape', kind: 'warning', okLabel: 'End Render and Close', cancelLabel: 'Keep Rendering' })
}

/** Desktop: closing the window during a render or with unsaved changes asks first. */
export async function hookWindowClose(): Promise<void> {
  if (!isTauri() || closeHooked) return
  closeHooked = true
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  await getCurrentWindow().onCloseRequested(async e => {
    try {
      if (getState().ui.exporting && !(await confirmEndRender())) { e.preventDefault(); return }
      if (!locked() && isDirty() && !(await confirmDiscard('closing'))) { e.preventDefault(); return }
      // the last second of changes, and the mark that the project was just saved, are still in memory
      flushStore()
      await Promise.race([flushDurableStorage(), new Promise(r => setTimeout(r, 2000))])
    } catch {
      // never trap the user in the app because a dialog failed
    }
  })
}
