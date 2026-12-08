// Settings › Autosave: in the desktop app, save to the project's file every
// few minutes when there are unsaved changes. Never asks where to save: a
// project that hasn't been saved to a file yet is left alone.

import { useEffect } from 'react'
import { isTauri } from '../lib/native'
import { useSettings } from './settings'
import { getState } from './store'
import { isDirty, saveProject } from './projectFile'

export function useAutosave(): void {
  const minutes = useSettings(s => s.autosaveMinutes)
  useEffect(() => {
    if (!isTauri() || minutes <= 0) return
    const id = window.setInterval(() => {
      const st = getState()
      if (st.filePath == null || st.ui.exporting || st.ui.recording || st.ui.playing || !isDirty()) return
      void saveProject(false)
    }, minutes * 60_000)
    return () => window.clearInterval(id)
  }, [minutes])
}
