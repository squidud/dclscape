import { UpdateNotice } from './ui/UpdateNotice'
import { useEffect, useState, type FC } from 'react'
import { hookWindowClose, newProject, openProject, saveProject } from './state/projectFile'

import { Viewport } from './render/Viewport'
import { LeftPanel } from './ui/LeftPanel'
import { RightPanel } from './ui/RightPanel'
import { Timeline } from './ui/Timeline'
import { DEFAULT_SIZES, Splitter, usePanelSizes } from './ui/Splitter'
import { TopBar } from './ui/TopBar'
import { Hud } from './ui/Hud'
import { ViewportToolbar } from './ui/ViewportToolbar'
import { LensEditor } from './ui/LensEditor'
import { ExportDialog } from './ui/ExportDialog'
import { getState, useStore } from './state/store'
import { jumpToKey, keyCameraPose } from './ui/RightPanel'
import { Onboarding, onboardingKey } from './ui/Onboarding'

const App: FC = () => {
  const lensEditor = useStore(s => s.ui.lensEditor)
  const exportOpen = useStore(s => s.ui.exportOpen)
  const [sizes, setSizes] = usePanelSizes()
  const [tourOpen, setTourOpen] = useState(() => {
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('sandbox')) return false
    try { return localStorage.getItem(onboardingKey) == null } catch { return false }
  })
  const closeTour = (): void => {
    try { localStorage.setItem(onboardingKey, '1') } catch { /* The tour can still be dismissed. */ }
    setTourOpen(false)
  }

  // File shortcuts work everywhere, even while typing in a field or with a
  // dialog open, like any desktop app (and keep WebView2's own Ctrl+S / Ctrl+O
  // "save page" / "open file" from firing)
  useEffect(() => {
    void hookWindowClose()
    const onFileKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const k = e.key.toLowerCase()
      if (k === 's') { e.preventDefault(); e.stopPropagation(); void saveProject(e.shiftKey) }
      else if (k === 'o' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); void openProject() }
      else if (k === 'n' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); void newProject() }
    }
    window.addEventListener('keydown', onFileKey, true)
    return () => window.removeEventListener('keydown', onFileKey, true)
  }, [])

  // global shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (document.querySelector('[aria-modal="true"]') != null) return
      const st = getState()
      const mod = e.ctrlKey || e.metaKey
      // Undo/redo work everywhere except while typing: a slider or dropdown keeps
      // focus after you use it, and Ctrl+Z there should undo that change.
      const typing = e.target instanceof HTMLElement && (e.target.closest('textarea,[contenteditable]') != null ||
        (e.target instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button', 'color'].includes(e.target.type)))
      if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); (e.target as HTMLElement).blur?.(); if (e.shiftKey) st.redo(); else st.undo(); return }
      if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); (e.target as HTMLElement).blur?.(); st.redo(); return }
      if (e.target instanceof HTMLElement && e.target.closest('input,textarea,select,[contenteditable]') != null) return
      if (st.ui.viewMode !== 'orbit' && 'wasdqe123r'.includes(e.key.toLowerCase())) return
      if (e.key.toLowerCase() === 'f' && !mod) { st.setUI({ focusPick: !st.ui.focusPick }); return }
      if (e.key === 'Escape' && (st.ui.focusPick || st.ui.placeSplat || st.ui.placeLife != null)) { st.setUI({ focusPick: false, placeSplat: false, placeLife: null, placeLifeId: null }); return }
      if (e.key === ' ') { e.preventDefault(); st.setUI({ playing: !st.ui.playing }); return }
      if (e.key.toLowerCase() === 'k') { keyCameraPose(); return }
      if (e.key === 'Delete' || e.key === 'Backspace') { if (st.ui.selectedKeys.length > 0) st.removeKeys(st.ui.selectedKeys); return }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); jumpToKey(e.key === 'ArrowUp' ? 1 : -1); return }
      if (e.key === 'Home') { st.setUI({ time: 0 }); return }
      if (e.key === 'End') { st.setUI({ time: st.project.duration }); return }
      if (e.key === ',' || e.key === '.') {
        const step = 1 / st.project.fps * (e.key === ',' ? -1 : 1)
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
      if (st.ui.playing && !st.ui.exporting) {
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
    <div className="app" style={{ '--left-w': `${sizes.left}px`, '--right-w': `${sizes.right}px`, '--tl-h': `${sizes.timeline}px` } as React.CSSProperties}>
      <TopBar onTour={() => setTourOpen(true)} />
      <div className="main">
        <LeftPanel />
        <Splitter axis="x" sign={1} value={sizes.left} onChange={v => setSizes({ left: v })} onReset={() => setSizes({ left: DEFAULT_SIZES.left })} />
        <div className="center">
          <ViewportToolbar />
          <Viewport><Hud /></Viewport>
          <Splitter axis="y" sign={-1} value={sizes.timeline} onChange={v => setSizes({ timeline: v })} onReset={() => setSizes({ timeline: DEFAULT_SIZES.timeline })} />
          <Timeline />
        </div>
        <Splitter axis="x" sign={-1} value={sizes.right} onChange={v => setSizes({ right: v })} onReset={() => setSizes({ right: DEFAULT_SIZES.right })} />
        <RightPanel />
      </div>
      {lensEditor && <LensEditor />}
      {exportOpen && <ExportDialog />}
      {tourOpen && <Onboarding onClose={closeTour} />}
      <UpdateNotice />
    </div>
  )
}

export default App
