import { LiquidBar, LiquidDrop } from './Liquid'
import { useEffect, useState, type FC } from 'react'
import { isTauri } from '../lib/native'
import { getSettings } from '../state/settings'
import { flushDurableStorage } from '../lib/durableStorage'
import { flushStore, getState } from '../state/store'

/** The version the user chose to skip; survives restarts (localStorage is mirrored to state.json). */
const SKIP_KEY = 'dclscape.update.skipVersion'

type Update = import('@tauri-apps/plugin-updater').Update

type Phase =
  | { kind: 'idle' }
  | { kind: 'available'; update: Update }
  | { kind: 'downloading'; update: Update; done: number; total: number | null }
  | { kind: 'waiting'; update: Update }
  | { kind: 'restarting'; update: Update }
  | { kind: 'error'; update: Update; message: string }

const readSkip = (): string | null => { try { return localStorage.getItem(SKIP_KEY) } catch { return null } }
const writeSkip = (v: string): void => { try { localStorage.setItem(SKIP_KEY, v) } catch { /* storage unavailable: skip only lasts this session */ } }

const rendering = (): boolean => { const { exporting, recording } = getState().ui; return exporting || recording }

/**
 * Checks GitHub releases once at startup (desktop app only). When a newer
 * version exists and the user hasn't skipped it, shows a small card with
 * Update, Skip this version, and Not now.
 */
export const UpdateNotice: FC = () => {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    const run = (manual: boolean): void => {
      void import('@tauri-apps/plugin-updater')
        .then(m => m.check())
        .then(update => {
          if (cancelled) return
          if (update == null) { if (manual) getState().setUI({ status: `DCLScape is up to date (v${__APP_VERSION__})` }); return }
          if (!manual && readSkip() === update.version) return
          setPhase({ kind: 'available', update })
        })
        .catch(e => { console.warn('update check failed', e); if (manual) getState().setUI({ status: 'Could not check for updates' }) })
    }
    // let the scene start loading before touching the network
    const timer = getSettings().checkUpdates ? window.setTimeout(() => run(false), 4000) : undefined
    const manual = (): void => run(true)
    window.addEventListener('dclscape-check-updates', manual)
    return () => { cancelled = true; window.clearTimeout(timer); window.removeEventListener('dclscape-check-updates', manual) }
  }, [])

  if (phase.kind === 'idle') return null
  const { update } = phase

  const install = async (): Promise<void> => {
    let done = 0
    let total: number | null = null
    setPhase({ kind: 'downloading', update, done, total })
    try {
      await update.download(ev => {
        if (ev.event === 'Started') total = ev.data.contentLength ?? null
        else if (ev.event === 'Progress') done += ev.data.chunkLength
        setPhase({ kind: 'downloading', update, done, total })
      })
      // installing ends the app: never under a render, and not before the last changes are on disk
      while (rendering()) { setPhase({ kind: 'waiting', update }); await new Promise(r => setTimeout(r, 1000)) }
      setPhase({ kind: 'restarting', update })
      flushStore()
      await Promise.race([flushDurableStorage(), new Promise(r => setTimeout(r, 2000))])
      await update.install()
      const { relaunch } = await import('@tauri-apps/plugin-process')
      await relaunch()
    } catch (e) {
      setPhase({ kind: 'error', update, message: String(e) })
    }
  }

  const skip = (): void => { writeSkip(update.version); setPhase({ kind: 'idle' }) }
  const later = (): void => setPhase({ kind: 'idle' })
  const notes = update.body?.trim() ?? ''

  return (
    <aside className="update-note" role="dialog" aria-label="Update available">
      <h3>DCLScape {update.version} is available</h3>
      {phase.kind === 'available' && <>
        <p>You have {update.currentVersion}. Updating restarts the app; your projects are kept.</p>
        {notes !== '' && <div className="notes">{notes}</div>}
        <div className="actions">
          <button className="primary" onClick={() => void install()}>Update</button>
          <button onClick={skip}>Skip this version</button>
          <span className="spacer" />
          <button className="quiet" onClick={later}>Not now</button>
        </div>
      </>}
      {phase.kind === 'downloading' && <>
        <p>Downloading{phase.total != null ? ` ${(phase.done / 1e6).toFixed(1)} of ${(phase.total / 1e6).toFixed(1)} MB` : ` ${(phase.done / 1e6).toFixed(1)} MB`}…</p>
        <LiquidBar label="Update download" value={phase.total != null && phase.total > 0 ? phase.done / phase.total : null} />
      </>}
      {phase.kind === 'waiting' && <p>Downloaded. It is installed when the render has finished.</p>}
      {phase.kind === 'restarting' && <p><LiquidDrop /> Installed. Restarting…</p>}
      {phase.kind === 'error' && <>
        <p>The update couldn't be installed: {phase.message}</p>
        <div className="actions">
          <button className="primary" onClick={() => void install()}>Try again</button>
          <span className="spacer" />
          <button className="quiet" onClick={later}>Not now</button>
        </div>
      </>}
    </aside>
  )
}
