import { findPlace } from './ui/LocationsTab'
import { UpdateNotice } from './ui/UpdateNotice'
import { CoverageNotice } from './ui/CoverageNotice'
import { useEffect, useState, type FC } from 'react'
import { closeProject, hookWindowClose, newProject, openFromSystem, openProject, saveCopy, saveProject } from './state/projectFile'
import { firstProduction } from './state/production'
import { selectAllKeys } from './ui/menus'
import { keyOf } from './lib/keys'
import { isTauri } from './lib/native'

import { Viewport } from './render/Viewport'
import { LeftPanel } from './ui/LeftPanel'
import { RightPanel } from './ui/RightPanel'
import { Timeline } from './ui/Timeline'
import { DEFAULT_SIZES, Splitter, usePanelSizes } from './ui/Splitter'
import { TopBar } from './ui/TopBar'
import { Hud } from './ui/Hud'
import { ViewportToolbar } from './ui/ViewportToolbar'
import { LensEditor } from './ui/LensEditor'
import { CameraLibrary } from './ui/CameraLibrary'
import { ExportDialog } from './ui/ExportDialog'
import { getState, needsMap, useStore } from './state/store'
import { runtime } from './state/runtime'
import { jumpToKey, keyCameraPose } from './ui/RightPanel'
import { Onboarding, onboardingKey } from './ui/Onboarding'
import { MapSetup, onConnectMap } from './ui/MapSetup'
import { Tutorial } from './ui/Tutorial'
import { Safe } from './ui/Safe'

// made once, so that they aren't redrawn whenever the window's own layout changes (dragging a panel's edge)
const LEFT = <Safe name="This panel"><LeftPanel /></Safe>, RIGHT = <Safe name="This panel"><RightPanel /></Safe>, TOOLS = <Safe name="The toolbar"><ViewportToolbar /></Safe>
const VIEW = <Safe name="The view"><Viewport><Safe name="The overlay"><Hud /><CoverageNotice /></Safe></Viewport></Safe>, TIMELINE = <Safe name="The timeline"><Timeline /></Safe>

const App: FC = () => {
  const lensEditor = useStore(s => s.ui.lensEditor)
  const cameraLibrary = useStore(s => s.ui.cameraLibrary)
  const exportOpen = useStore(s => s.ui.exportOpen)
  const [sizes, setSizes] = usePanelSizes()
  const [first] = useState(() => {
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('sandbox')) return false
    try { return localStorage.getItem(onboardingKey) == null } catch { return false }
  })
  // the first start: a map to fly over, then the walkthrough
  const noMap = (): boolean => needsMap(getState().project.source)
  const [setup, setSetup] = useState<{ then: 'tour' | 'tutorial' | null } | null>(() => first && noMap() ? { then: 'tour' } : null)
  const [tourOpen, setTourOpen] = useState(first && setup == null)
  useEffect(() => onConnectMap(() => { setTutorialOpen(false); setSetup(s => s ?? { then: null }) }), [])
  const seen = (): void => { try { localStorage.setItem(onboardingKey, '1') } catch { /* The tour can still be dismissed. */ } }
  const closeTour = (): void => { seen(); setTourOpen(false) }
  const [tutorialOpen, setTutorialOpen] = useState(false)
  // its first step is a flight to a place: that needs a map
  const startTutorial = (): void => { closeTour(); if (noMap()) setSetup({ then: 'tutorial' }); else setTutorialOpen(true) }

  // File shortcuts work everywhere, even while typing in a field or with a
  // dialog open, like any desktop app (and keep WebView2's own Ctrl+S / Ctrl+O
  // "save page" / "open file" from firing)
  useEffect(() => {
    firstProduction()
    void hookWindowClose()
    const onFileKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = keyOf(e)
      const stop = (): void => { e.preventDefault(); e.stopPropagation() }
      if (e.altKey) { if (k === 's') { stop(); void saveCopy() } return }
      if (k === 's') { stop(); void saveProject(e.shiftKey) }
      else if (k === 'o' && !e.shiftKey) { stop(); void openProject() }
      else if (k === 'n' && !e.shiftKey) { stop(); void newProject() }
      else if (k === 'w' && !e.shiftKey) { stop(); void closeProject() }
      else if (k === 'm' && !e.shiftKey) { stop(); getState().setUI({ exportOpen: true, exportStill: false, playing: false }) }
      else if (k === 'e' && e.shiftKey) { stop(); getState().setUI({ exportOpen: true, exportStill: true, playing: false }) }
    }
    window.addEventListener('keydown', onFileKey, true)
    return () => window.removeEventListener('keydown', onFileKey, true)
  }, [])

  // a project file opened from Explorer / Finder (double-click, Open With, or a
  // second launch while this window is open)
  useEffect(() => {
    if (!isTauri()) return
    let off: (() => void) | null = null
    let gone = false
    void (async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      const { listen } = await import('@tauri-apps/api/event')
      const take = async (): Promise<void> => {
        const path = await invoke<string | null>('take_pending_project').catch(() => null)
        if (path != null) await openFromSystem(path)
      }
      const un = await listen('open-project', () => { void take() })
      if (gone) un(); else off = un
      await take()
    })()
    return () => { gone = true; off?.() }
  }, [])

  // the web view's own keys: a reload would end a render, and there is nothing to print
  useEffect(() => {
    if (!isTauri()) return
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey, k = keyOf(e)
      const reload = k === 'f5' || (mod && k === 'r')
      if ((reload && (!import.meta.env.DEV || getState().ui.exporting)) || (mod && k === 'p')) e.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // global shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const modal = document.querySelector('[aria-modal="true"]')
      // the camera and lens windows change the shot: undo works there, no other shortcut does
      const gear = modal?.classList.contains('lens-editor') === true
      if (modal != null && !gear) return
      const st = getState()
      const mod = e.ctrlKey || e.metaKey, k = keyOf(e)
      // Ctrl+F: find a place, also from inside another field
      if (!gear && mod && !e.altKey && !e.shiftKey && k === 'f') { e.preventDefault(); findPlace(); return }
      // Undo/redo work everywhere except while typing: a slider or dropdown keeps
      // focus after you use it, and Ctrl+Z there should undo that change.
      const typing = e.target instanceof HTMLElement && (e.target.closest('textarea,[contenteditable]') != null ||
        (e.target instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button', 'color'].includes(e.target.type)))
      if (mod && !typing && k === 'z') { e.preventDefault(); (e.target as HTMLElement).blur?.(); if (e.shiftKey) st.redo(); else st.undo(); return }
      if (mod && !typing && k === 'y') { e.preventDefault(); (e.target as HTMLElement).blur?.(); st.redo(); return }
      if (gear) return
      if (e.target instanceof HTMLElement && e.target.closest('input,textarea,select,[contenteditable]') != null) return
      // Ctrl+A: every keyframe of the shot (dopesheet, curves and flight path share the selection)
      if (mod && k === 'a') {
        e.preventDefault()
        if (e.shiftKey) { st.setUI({ selectedKeys: [] }); return } // Ctrl+Shift+A: deselect all
        selectAllKeys()
        const n = getState().ui.selectedKeys.length
        st.setUI({ status: n > 0 ? `${n} keyframes selected` : 'No keyframes in this shot' })
        return
      }
      if (st.ui.viewMode !== 'orbit' && 'wasdqe123r'.includes(k)) return
      if (k === 'f' && !mod) { st.setUI({ focusPick: !st.ui.focusPick }); return }
      if (e.key === 'Escape' && (st.ui.focusPick || st.ui.placeLife != null)) { st.setUI({ focusPick: false, placeLife: null, placeLifeId: null }); return }
      if (e.key === ' ') { e.preventDefault(); st.setUI({ playing: !st.ui.playing }); return }
      if (k === 'k') { keyCameraPose(); return }
      if (e.key === 'Delete' || e.key === 'Backspace') { if (st.ui.selectedKeys.length > 0) st.removeKeys(st.ui.selectedKeys); return }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); jumpToKey(e.key === 'ArrowUp' ? 1 : -1); return }
      if (e.key === 'Home') { st.setUI({ time: 0 }); return }
      if (e.key === 'End') { st.setUI({ time: st.project.duration }); return }
      if (k === ',' || k === '.') {
        const step = 1 / st.project.fps * (k === ',' ? -1 : 1)
        st.setUI({ time: Math.max(0, Math.min(st.project.duration, st.ui.time + step)), playing: false })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // playback clock
  useEffect(() => {
    let raf = 0
    let last = performance.now()
    const tick = (now: number): void => {
      const dt = (now - last) / 1000
      last = now
      const st = getState()
      if (st.ui.playing && !st.ui.exporting && !runtime.externalClock) {
        let t = st.ui.time + dt
        if (t >= st.project.duration) {
          if (st.ui.loop && !st.ui.recording) t = 0
          else { t = st.project.duration; st.setUI({ playing: false }) }
        }
        st.setUI({ time: t })
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <div className="app">
      <TopBar onTour={() => setTourOpen(true)} onTutorial={startTutorial} />
      <div className="main">
        <div className="pane" style={{ width: sizes.left }}>{LEFT}</div>
        <Splitter axis="x" sign={1} value={sizes.left} onChange={v => setSizes({ left: v })} onReset={() => setSizes({ left: DEFAULT_SIZES.left })} />
        <div className="center">
          {TOOLS}
          {VIEW}
          <Splitter axis="y" sign={-1} value={sizes.timeline} onChange={v => setSizes({ timeline: v })} onReset={() => setSizes({ timeline: DEFAULT_SIZES.timeline })} />
          <div className="pane" style={{ height: sizes.timeline }}>{TIMELINE}</div>
        </div>
        <Splitter axis="x" sign={-1} value={sizes.right} onChange={v => setSizes({ right: v })} onReset={() => setSizes({ right: DEFAULT_SIZES.right })} />
        <div className="pane" style={{ width: sizes.right }}>{RIGHT}</div>
      </div>
      {lensEditor && <Safe name="The lens library" onClose={() => getState().setUI({ lensEditor: false })}><LensEditor /></Safe>}
      {cameraLibrary && <Safe name="The camera library" onClose={() => getState().setUI({ cameraLibrary: false })}><CameraLibrary /></Safe>}
      {exportOpen && <Safe name="The export window" onClose={() => getState().setUI({ exportOpen: false })}><ExportDialog /></Safe>}
      {setup != null && <MapSetup then={setup.then} onClose={() => { seen(); setSetup(null) }}
        onThen={() => { setSetup(null); if (setup.then === 'tour') setTourOpen(true); else if (!noMap()) setTutorialOpen(true) }} />}
      {tourOpen && <Onboarding onClose={closeTour} onTutorial={startTutorial} />}
      {tutorialOpen && <Tutorial onClose={() => setTutorialOpen(false)} />}
      <UpdateNotice />
    </div>
  )
}

export default App
