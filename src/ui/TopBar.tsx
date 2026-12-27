import { findPlace } from './LocationsTab'
import { useEffect, useState, type FC } from 'react'
import { getState, useStore } from '../state/store'
import { isTauri } from '../lib/native'
import { addShot, currentProduction, deleteShot, selectShot } from '../state/production'
import { clearRecent, closeProject, isDirty, loadRecent, newProject, openProject, openProjectPath, openRecent, packageProject, revertProject, saveCopy, saveProject, windowTitle } from '../state/projectFile'
import { ProjectsDialog } from './ProjectsDialog'
import { Bug, CircleHelp, MapPin, Settings } from 'lucide-react'
import { openContextMenu, isContextMenuOpen, closeContextMenu, type MenuEntry } from './ContextMenu'
import { canPaste, copyKeys, pasteKeys, selectAllKeys } from './menus'
import { autosaveDir, autosaveNow } from '../state/autosave'
import { confirmDelete } from './confirm'
import { SettingsDialog } from './SettingsDialog'
import { connectMap } from './MapSetup'
import { ReportHost, reportBug } from './ReportDialog'
import { ContextMenuHost } from './ContextMenu'
import { ConfirmHost } from './confirm'
import { applyUiScale, getSettings } from '../state/settings'
import { useAutosave } from '../state/autosave'
import { kbd, keyOf } from '../lib/keys'

/** Unsaved changes? The check writes out the whole project, so it runs a moment after a change, not at every step of a drag. */
function useDirty(): boolean {
  const [dirty, setDirty] = useState(isDirty)
  useEffect(() => {
    let timer = 0
    const check = (): void => { timer = 0; setDirty(isDirty()) }
    const off = useStore.subscribe((s, p) => {
      if (timer === 0 && (s.project !== p.project || s.production !== p.production || s.savedSignature !== p.savedSignature)) timer = window.setTimeout(check, 250)
    })
    check()
    return () => { off(); clearTimeout(timer) }
  }, [])
  return dirty
}

export const TopBar: FC<{ onTour: () => void; onTutorial: () => void }> = ({ onTour, onTutorial }) => {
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
  const [openMenu, setOpenMenu] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  useAutosave()

  // Ctrl+, opens Settings (anywhere, like other desktop apps)
  useEffect(() => {
    void applyUiScale(getSettings().uiScale)
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || keyOf(e) !== ',') return
      e.preventDefault(); e.stopPropagation()
      setSettingsOpen(o => !o)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  useStore(s => s.production)
  const locked = useStore(s => s.ui.exporting || s.ui.recording)
  const dirty = useDirty()

  useEffect(() => {
    const on = (): void => setRecent(loadRecent())
    window.addEventListener('dclscape-recent', on)
    return () => window.removeEventListener('dclscape-recent', on)
  }, [])
  // window title: "file.dclscape.json * — DCLScape"
  const title = windowTitle(dirty)
  useEffect(() => {
    document.title = title
    if (isTauri()) void import('@tauri-apps/api/window').then(m => m.getCurrentWindow().setTitle(title)).catch(() => {})
  }, [title])

  const save = async (saveAs = false): Promise<void> => { setSaving(true); try { await saveProject(saveAs) } finally { setSaving(false) } }

  const desktop = isTauri()
  const ui = (): ReturnType<typeof getState>['ui'] => getState().ui
  // Adobe-style menu bar: built when opened, so every item reflects the moment
  const menus: Record<string, () => MenuEntry[]> = {
    File: () => [
      { label: 'New Project', shortcut: 'Ctrl+N', disabled: locked, onSelect: () => void newProject() },
      { label: 'Open Project…', shortcut: 'Ctrl+O', disabled: locked, onSelect: () => void openProject() },
      { label: 'Open Recent', disabled: locked || recent.length === 0, submenu: [
        ...recent.map(r => ({ label: r.path != null ? `${r.label} — ${r.path}` : r.label, onSelect: () => void openRecent(r) })),
        'sep', { label: 'Clear Recent', onSelect: () => clearRecent() },
      ] },
      { label: 'Close Project', shortcut: 'Ctrl+W', disabled: locked, onSelect: () => void closeProject() },
      'sep',
      { label: 'Save', shortcut: 'Ctrl+S', disabled: locked || saving, onSelect: () => void save() },
      { label: 'Save As…', shortcut: 'Ctrl+Shift+S', disabled: locked || saving, onSelect: () => void save(true) },
      { label: 'Save a Copy…', shortcut: 'Ctrl+Alt+S', disabled: locked || !desktop, onSelect: () => void saveCopy() },
      { label: 'Revert', disabled: locked || filePath == null || !isDirty(), onSelect: () => void revertProject() },
      'sep',
      { label: 'Package Project…', disabled: locked || !desktop, onSelect: () => void packageProject() },
      { label: 'Auto-Save Now', disabled: locked || !desktop, onSelect: () => void autosaveNow().then(f => getState().setUI({ status: f != null ? `Auto-saved to ${f}` : 'Nothing new to auto-save' })) },
      { label: 'Open Auto-Save…', disabled: locked || !desktop, onSelect: () => void openAutosave() },
      'sep',
      { label: 'Export', submenu: [
        { label: 'Render & Export…', shortcut: 'Ctrl+M', onSelect: () => getState().setUI({ exportOpen: true, exportStill: false, playing: false }) },
        { label: 'Export Frame…', shortcut: 'Ctrl+Shift+E', onSelect: () => getState().setUI({ exportOpen: true, exportStill: true, playing: false }) },
      ] },
      'sep',
      { label: 'Project & Shots…', onSelect: () => setProjectsOpen(true) },
      desktop && 'sep',
      desktop && { label: 'Exit', shortcut: 'Alt+F4', onSelect: () => void import('@tauri-apps/api/window').then(m => m.getCurrentWindow().close()) },
    ],
    Edit: () => {
      const sel = ui().selectedKeys
      return [
        { label: 'Undo', shortcut: 'Ctrl+Z', disabled: !canUndo, onSelect: () => getState().undo() },
        { label: 'Redo', shortcut: 'Ctrl+Shift+Z', disabled: !canRedo, onSelect: () => getState().redo() },
        'sep',
        { label: 'Copy Keyframes', shortcut: 'Ctrl+C', disabled: sel.length === 0, onSelect: () => { copyKeys() } },
        { label: 'Paste Keyframes at Playhead', shortcut: 'Ctrl+V', disabled: !canPaste(), onSelect: () => pasteKeys() },
        { label: 'Delete Keyframes', shortcut: 'Del', disabled: sel.length === 0, onSelect: () => getState().removeKeys(sel) },
        'sep',
        { label: 'Select All Keyframes', shortcut: 'Ctrl+A', onSelect: () => selectAllKeys() },
        { label: 'Deselect All', shortcut: 'Ctrl+Shift+A', disabled: sel.length === 0, onSelect: () => getState().setUI({ selectedKeys: [] }) },
        'sep',
        { label: 'Preferences…', shortcut: 'Ctrl+,', onSelect: () => setSettingsOpen(true) },
      ]
    },
    Shot: () => {
      const prod = currentProduction()
      const active = prod.shots.find(s => s.id === prod.active)
      return [
        { label: 'New Shot', disabled: locked, onSelect: () => addShot(false) },
        { label: 'Duplicate Shot', disabled: locked, onSelect: () => addShot(true) },
        { label: 'Delete Shot', disabled: locked || prod.shots.length < 2, danger: true, onSelect: () => { if (active != null) confirmDelete(`Delete the shot “${active.project.name}”?`, () => deleteShot(active.id)) } },
        'sep',
        ...prod.shots.map((s, i) => ({ label: `${i + 1}. ${s.project.name}`, checked: s.id === prod.active, disabled: locked, onSelect: () => selectShot(s.id) })),
        'sep',
        { label: 'Manage Shots…', onSelect: () => setProjectsOpen(true) },
      ]
    },
    View: () => {
      const u = ui()
      return [
        { label: 'Dopesheet', checked: u.timelineView === 'dopesheet', onSelect: () => getState().setUI({ timelineView: 'dopesheet' }) },
        { label: 'Curves', checked: u.timelineView === 'curves', onSelect: () => getState().setUI({ timelineView: 'curves' }) },
        { label: 'Flight Path', checked: u.timelineView === 'path', onSelect: () => getState().setUI({ timelineView: 'path' }) },
        'sep',
        { label: 'Frame Guides', submenu: (['none', 'thirds', 'center', 'safe'] as const).map(g => ({
          label: { none: 'None', thirds: 'Rule of Thirds', center: 'Centre Cross', safe: 'Title/Action Safe' }[g],
          checked: getState().project.showGuides === g, onSelect: () => getState().set(() => ({ showGuides: g })),
        })) },
        { label: 'Placed Markers', checked: u.showLifeMarkers, onSelect: () => getState().setUI({ showLifeMarkers: !u.showLifeMarkers }) },
      ]
    },
    Help: () => [
      { label: 'Connect a Map…', onSelect: () => connectMap() },
      { label: 'Workspace Walkthrough', onSelect: onTour },
      { label: 'First Shot Tutorial', onSelect: onTutorial },
      desktop && { label: 'Check for Updates…', onSelect: () => window.dispatchEvent(new Event('dclscape-check-updates')) },
      { label: 'Report a Bug…', onSelect: reportBug },
      'sep',
      { label: `About DCLScape ${__APP_VERSION__}`, onSelect: () => getState().setUI({ status: `DCLScape ${__APP_VERSION__} · Map data © Google, Cesium, OpenStreetMap contributors` }) },
    ],
  }
  const showMenu = (name: string, el: HTMLElement): void => {
    const r = el.getBoundingClientRect()
    setOpenMenu(name)
    openContextMenu({ clientX: r.left, clientY: r.bottom + 2 }, menus[name]())
    // the menu closes itself (pick, Esc, click away): clear the highlight then
    const watch = (): void => { if (isContextMenuOpen()) requestAnimationFrame(watch); else setOpenMenu(m => (m === name ? null : m)) }
    requestAnimationFrame(watch)
  }
  async function openAutosave(): Promise<void> {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const picked = await open({ title: 'Open Auto-Save', defaultPath: await autosaveDir(), multiple: false, directory: false, filters: [{ name: 'DCLScape Project', extensions: ['dclscape'] }] })
      if (typeof picked === 'string') await openProjectPath(picked)
    } catch (e) { getState().setUI({ status: `Could not open auto-save: ${String(e)}` }) }
  }

  return (
    <>
    <header className="topbar">
      <div className="brand">
        <img src="/favicon.svg" width="22" height="22" alt="" draggable={false} />
        <b>DCLScape</b>
        <span className="version" title="DCLScape version">v{__APP_VERSION__}</span>
      </div>
      <nav className="menu menubar" role="menubar" aria-label="Main menu">
        {Object.keys(menus).map(m => (
          <button key={m} role="menuitem" aria-haspopup="menu" aria-expanded={openMenu === m} className={openMenu === m ? 'on' : ''}
            onPointerDown={e => { e.preventDefault(); if (openMenu === m) { closeContextMenu(); setOpenMenu(null) } else showMenu(m, e.currentTarget) }}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); showMenu(m, e.currentTarget) } }}
            onPointerEnter={e => { if (openMenu != null && openMenu !== m && isContextMenuOpen()) { closeContextMenu(); showMenu(m, e.currentTarget) } }}>
            {m}{m === 'File' && dirty && <i className="dirty-dot" aria-label="unsaved changes" />}
          </button>
        ))}
      </nav>
      <input className="shot-name" aria-label="Shot name" value={name} onChange={e => set(() => ({ name: e.target.value }), false)} />
      <button className="loc-name" title={kbd('Find another place (Ctrl+F)')} onClick={findPlace}><MapPin size={13} strokeWidth={1.8} /><span>{location}</span></button>
      <div className="spacer" />
      {status !== '' && <span key={status} className="status" onClick={() => getState().setUI({ status: '' })}>{status}</span>}
      <button className="top-tool icon-only" aria-label="Settings" title={kbd('Settings (Ctrl+,)')} onClick={() => setSettingsOpen(true)}><Settings size={17} /></button>
      <button className="top-tool icon-only" aria-label="Workspace walkthrough" title="Workspace walkthrough" onClick={onTour}><CircleHelp size={17} /></button>
      <button className="top-tool icon-only" aria-label="Report a bug" title="Report a bug" onClick={reportBug}><Bug size={16} /></button>
      <button onClick={() => getState().setUI({ exportOpen: true, exportStill: true, playing: false })} title="Render the frame at the playhead to an image">Still</button>
      <button className="primary" onClick={() => getState().setUI({ exportOpen: true, exportStill: false })}>Export</button>
    </header>
    {projectsOpen && <ProjectsDialog onClose={() => setProjectsOpen(false)} onNew={() => void newProject()} onOpen={() => void openProject()} onSave={() => void save()} onSaveAs={() => void save(true)}
      onPortable={isTauri() && !saving ? () => void packageProject() : undefined} filePath={filePath}
      recent={recent.map((r, i) => ({ key: String(i), label: r.path != null ? `${r.label} — ${r.path}` : r.label }))} onRecent={i => { const match = recent[Number(i)]; if (match != null) void openRecent(match) }} />}
    {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    <ContextMenuHost />
    <ConfirmHost />
    <ReportHost />
    </>
  )
}
