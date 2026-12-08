import { useEffect, useState, type FC } from 'react'
import { getState, useStore } from '../state/store'
import { isTauri, nativeSaveAs } from '../lib/native'
import { currentProduction, signature } from '../state/production'
import { loadRecent, newProject, openProject, openRecent, saveProject, windowTitle } from '../state/projectFile'
import { ProjectsDialog } from './ProjectsDialog'
import { packProject } from '../lib/projectArchive'
import { CircleHelp, FolderOpen, MapPin, Save, Settings } from 'lucide-react'
import { SettingsDialog } from './SettingsDialog'
import { ContextMenuHost } from './ContextMenu'
import { ConfirmHost } from './confirm'
import { applyUiScale, getSettings } from '../state/settings'
import { useAutosave } from '../state/autosave'

export const TopBar: FC<{ onTour: () => void }> = ({ onTour }) => {
  const name = useStore(s => s.project.name)
  const location = useStore(s => s.project.locationName)
  const canUndo = useStore(s => s.past.length > 0)
  const canRedo = useStore(s => s.future.length > 0)
  const status = useStore(s => s.ui.status)
  const set = useStore(s => s.set)
  const filePath = useStore(s => s.filePath)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [recent, setRecent] = useState(loadRecent)
  const [saving, setSaving] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  useAutosave()

  // Ctrl+, opens Settings (anywhere, like other desktop apps)
  useEffect(() => {
    void applyUiScale(getSettings().uiScale)
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key !== ',') return
      e.preventDefault(); e.stopPropagation()
      setSettingsOpen(o => !o)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  useStore(s => s.production)
  useStore(s => s.project)
  const savedSignature = useStore(s => s.savedSignature)
  const locked = useStore(s => s.ui.exporting || s.ui.recording)
  const production = currentProduction()
  const dirty = savedSignature !== signature(production)

  useEffect(() => {
    const on = (): void => setRecent(loadRecent())
    window.addEventListener('dclscape-recent', on)
    return () => window.removeEventListener('dclscape-recent', on)
  }, [])
  // window title: "file.dclscape.json * — DCLScape"
  const title = windowTitle()
  useEffect(() => {
    document.title = title
    if (isTauri()) void import('@tauri-apps/api/window').then(m => m.getCurrentWindow().setTitle(title)).catch(() => {})
  }, [title])

  const save = async (saveAs = false): Promise<void> => { setSaving(true); try { await saveProject(saveAs) } finally { setSaving(false) } }

  async function savePortable(): Promise<void> {
    const snapshot = currentProduction()
    setSaving(true)
    try {
      const name = snapshot.name.trim().replace(/[^\w-]+/g, '_') || 'Untitled'
      await nativeSaveAs(await packProject(snapshot), `${name}.dclscape`, { name: 'Portable DCLScape project', extensions: ['dclscape'] })
      getState().setUI({ status: `Saved portable project ${snapshot.name}` })
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') getState().setUI({ status: `Could not save archive: ${String(e)}` })
    } finally { setSaving(false) }
  }

  return (
    <>
    <header className="topbar">
      <div className="brand">
        <img src="/favicon.svg" width="22" height="22" alt="" draggable={false} />
        <b>DCLScape</b>
        <span className="version" title="DCLScape version">v{__APP_VERSION__}</span>
      </div>
      <div className="menu">
        <button onClick={() => setProjectsOpen(true)}><FolderOpen size={15} /> Project & Shots</button>
        <button disabled={locked || saving} onClick={() => void save()} title={filePath != null ? `Save to ${filePath} (Ctrl+S)` : 'Save (Ctrl+S) · Save As: Ctrl+Shift+S'}><Save size={14} /> Save{dirty && <i className="dirty-dot" aria-label="unsaved changes" />}</button>
        <span className="sep" />
        <button disabled={!canUndo} onClick={() => getState().undo()} title="Ctrl+Z">Undo</button>
        <button disabled={!canRedo} onClick={() => getState().redo()} title="Ctrl+Shift+Z">Redo</button>
      </div>
      <input className="shot-name" value={name} onChange={e => set(() => ({ name: e.target.value }), false)} />
      <span className="loc-name"><MapPin size={13} strokeWidth={1.8} />{location}</span>
      <div className="spacer" />
      {status !== '' && <span className="status" onClick={() => getState().setUI({ status: '' })}>{status}</span>}
      <button className="top-tool icon-only" aria-label="Settings" title="Settings (Ctrl+,)" onClick={() => setSettingsOpen(true)}><Settings size={17} /></button>
      <button className="top-tool icon-only" aria-label="Workspace walkthrough" title="Workspace walkthrough" onClick={onTour}><CircleHelp size={17} /></button>
      <button onClick={() => getState().setUI({ exportOpen: true, exportStill: true, playing: false })} title="Render the frame at the playhead to an image">Still</button>
      <button className="primary" onClick={() => getState().setUI({ exportOpen: true, exportStill: false })}>Export</button>
    </header>
    {projectsOpen && <ProjectsDialog onClose={() => setProjectsOpen(false)} onNew={() => void newProject()} onOpen={() => void openProject()} onSave={() => void save()} onSaveAs={() => void save(true)}
      onPortable={isTauri() && !saving ? () => void savePortable() : undefined} filePath={filePath}
      recent={recent.map((r, i) => ({ key: String(i), label: r.path != null ? `${r.label} — ${r.path}` : r.label }))} onRecent={i => { const match = recent[Number(i)]; if (match != null) void openRecent(match) }} />}
    {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    <ContextMenuHost />
    <ConfirmHost />
    </>
  )
}
