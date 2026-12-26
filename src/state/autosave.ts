// Settings › Auto-save, the way Adobe apps do it: every few minutes with
// unsaved changes, write a timestamped copy into an "Auto-Save" folder next to
// the project (untitled projects: the app's data folder), keeping the latest
// 10 per project. The project's own file is never touched: only Save writes it.
// File › Open Auto-Save Folder… browses them; opening one opens it like any
// project file.

import { useEffect } from 'react'
import { isTauri, writeBytes } from '../lib/native'
import { safeName } from '../lib/safeName'
import { useSettings } from './settings'
import { getState } from './store'
import { baseName, isDirty, PROJECT_EXT } from './projectFile'
import { currentProduction, serializeProduction } from './production'

const KEEP = 10
export const AUTOSAVE_FOLDER = 'DCLScape Auto-Save'

/** where this project's auto-saves go */
export async function autosaveDir(): Promise<string> {
  const path = getState().filePath
  if (path != null) {
    const sep = path.includes('\\') ? '\\' : '/'
    return `${path.slice(0, path.lastIndexOf(sep))}${sep}${AUTOSAVE_FOLDER}`
  }
  const { appLocalDataDir, join } = await import('@tauri-apps/api/path')
  return join(await appLocalDataDir(), AUTOSAVE_FOLDER)
}

const stamp = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`
}

let lastSaved = ''

export async function autosaveNow(): Promise<string | null> {
  if (!isTauri()) return null
  const production = currentProduction()
  const text = serializeProduction(production)
  if (text === lastSaved) return null
  const path = getState().filePath
  const base = (path != null ? baseName(path) : safeName(production.name, 'Untitled')) || 'Untitled'
  const dir = await autosaveDir()
  const sep = dir.includes('\\') ? '\\' : '/'
  const file = `${dir}${sep}${base}-${stamp(new Date())}.${PROJECT_EXT}`
  await writeBytes(file, new Blob([text], { type: 'application/json' }))
  lastSaved = text
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('prune_autosaves', { dir, prefix: `${base}-`, ext: `.${PROJECT_EXT}`, keep: KEEP }).catch(() => {})
  return file
}

export function useAutosave(): void {
  const minutes = useSettings(s => s.autosaveMinutes)
  useEffect(() => {
    if (!isTauri() || minutes <= 0) return
    const id = window.setInterval(() => {
      const st = getState()
      if (st.ui.exporting || st.ui.recording || st.ui.playing || !isDirty()) return
      void autosaveNow().then(f => { if (f != null) st.setUI({ status: 'Auto-saved' }) }, () => {})
    }, minutes * 60_000)
    return () => window.clearInterval(id)
  }, [minutes])
}
