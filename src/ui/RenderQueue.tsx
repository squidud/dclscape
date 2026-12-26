import { LiquidFill } from './Liquid'
import { useRef, useState, type FC } from 'react'
import { canEncodeH264, formatEta, partialVideo, pickDirectory, runExport, type ExportFormat, type ExportProgress } from '../render/exporter'
import { engineSupport } from '../render/nativeExport'
import { RESOLUTIONS } from '../lib/bodies'
import { safeName } from '../lib/safeName'
import { noteProblem } from '../lib/problems'
import { reportBug } from './ReportDialog'
import { FORMATS, QUALITY, STILL_FORMATS } from './ExportDialog'
import { currentProduction, selectShot } from '../state/production'
import { getState, type ShotEntry } from '../state/store'
import { Section } from './controls'
import { openContextMenu } from './ContextMenu'
import { Clapperboard, FolderOpen, ListChecks, ListPlus, ListX } from 'lucide-react'

type JobState = { label: string; failed?: boolean; /** how far along it is while it renders, 0..1; null: no telling */ value?: number | null }
/** short name for a format, e.g. "MP4 · H.264" or "PNG 8-bit" */
const formatName = (f: ExportFormat): string => {
  const label = [...FORMATS, ...STILL_FORMATS].find(x => x.value === f)?.label ?? f
  return label.split(' · ').slice(0, 2).join(' · ')
}

export const RenderQueue: FC<{ shots: ShotEntry[]; locked: boolean; onRunning: (running: boolean) => void }> = ({ shots, locked, onRunning }) => {
  const [selected, setSelected] = useState<string[]>([])
  const [statuses, setStatuses] = useState<Record<string, JobState>>({})
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)
  const [now, setNow] = useState('')
  const abort = useRef<AbortController | null>(null)
  const directory = useRef<FileSystemDirectoryHandle | null>(null)
  const update = (id: string, status: JobState): void => setStatuses(prev => ({ ...prev, [id]: status }))

  async function render(ids: string[], retry = false): Promise<void> {
    if (abort.current != null || ids.length === 0) return
    const initial = currentProduction()
    const controller = new AbortController()
    abort.current = controller
    setRunning(true)
    onRunning(true)
    setError('')
    try {
      const output = retry && directory.current != null ? directory.current : await pickDirectory()
      directory.current = output
      for (const [index, shot] of initial.shots.entries()) {
        if (controller.signal.aborted) break
        if (!ids.includes(shot.id)) continue
        try {
          selectShot(shot.id)
          // Allow React and the viewport to adopt the next shot before taking over the render loop.
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          if (controller.signal.aborted) break
          const project = getState().project
          // shots never opened in Export get the Export dialog's own default: an MP4
          // (or a PNG sequence where this machine can't encode H.264 at that size)
          let options = project.exportSettings
          if (options == null) {
            const res = RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]
            const format: ExportFormat = await canEncodeH264(res.w, res.h) ? 'mp4' : 'png8'
            const { motionSamples, tileQuality, warmup } = QUALITY.high
            options = { format, start: 0, end: project.duration, still: false, motionSamples, waitForTiles: true, tileQuality, warmup }
          }
          const renderer = options.renderer !== 'browser' && engineSupport(options.format) == null ? 'engine' : 'browser'
          const start = Math.max(0, Math.min(options.still ? project.duration : Math.max(0, project.duration - 1 / project.fps), options.still || options.customRange ? options.start : 0))
          const end = options.still ? start : Math.min(project.duration, Math.max(start + 1 / project.fps, options.customRange ? options.end : project.duration))
          const turn = `Shot ${ids.indexOf(shot.id) + 1} of ${ids.length}`
          const progress = (p: ExportProgress): void => {
            update(shot.id, { label: p.total > 1 ? `Frame ${p.frame} of ${p.total}` : 'Rendering', value: p.frame > 0 ? p.frame / Math.max(1, p.total) : null })
            setNow(`${turn} · ${p.stage}${p.eta > 0 ? ` · ${formatEta(p.eta)}` : ''}`)
          }
          setNow(turn)
          update(shot.id, { label: 'Preparing', value: null })
          await runExport({ ...options, renderer, start, end, directory: output, outputName: `${String(index + 1).padStart(2, '0')}_${safeName(project.name, 'Shot')}` }, progress, controller.signal)
          update(shot.id, { label: 'Rendered' })
        } catch (e) {
          const cancelled = controller.signal.aborted
          if (!cancelled) noteProblem(e)
          const kept = partialVideo.path != null ? ' · the finished part is kept' : ''
          update(shot.id, { label: (cancelled ? 'Cancelled' : String((e as Error)?.message ?? e)) + kept, failed: !cancelled })
        }
      }
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') { noteProblem(e); setError(String(e)) }
    } finally {
      selectShot(initial.active)
      abort.current = null
      setRunning(false)
      onRunning(false)
    }
  }

  const queued = shots.filter(s => selected.includes(s.id)).map(s => s.id)
  const failed = shots.filter(s => statuses[s.id]?.failed).map(s => s.id)
  return (
    <Section title="Batch Render" collapsed>
      {shots.map(shot => <div key={shot.id} className="queue-row lq-row" onContextMenu={e => {
        const queuedOne = selected.includes(shot.id)
        const busy = locked || running
        openContextMenu(e, [
          { label: 'Render this shot…', icon: Clapperboard, disabled: busy, onSelect: () => void render([shot.id]) },
          { label: queuedOne ? 'Remove from queue' : 'Add to queue', icon: queuedOne ? ListX : ListPlus, disabled: busy, onSelect: () => setSelected(prev => queuedOne ? prev.filter(id => id !== shot.id) : [...prev, shot.id]) },
          'sep',
          { label: 'Open shot', icon: FolderOpen, disabled: busy || currentProduction().active === shot.id, onSelect: () => selectShot(shot.id) },
          'sep',
          { label: 'Queue all', icon: ListChecks, disabled: busy || selected.length === shots.length, onSelect: () => setSelected(shots.map(s => s.id)) },
          { label: 'Clear queue', icon: ListX, disabled: busy || selected.length === 0, onSelect: () => setSelected([]) },
        ], shot.project.name)
      }}>
        {statuses[shot.id]?.value !== undefined && <LiquidFill value={statuses[shot.id].value ?? null} />}
        <label><input type="checkbox" disabled={locked || running} checked={selected.includes(shot.id)}
          onChange={e => setSelected(prev => e.target.checked ? [...prev, shot.id] : prev.filter(id => id !== shot.id))} /><span>{shot.project.name}</span></label>
        <span className={statuses[shot.id]?.failed ? 'warn' : 'muted'}
          title={shot.project.exportSettings == null ? 'Default render settings. To change the format or range, open this shot and use Export → Save shot settings.' : 'Saved with Export → Save shot settings'}>
          {statuses[shot.id]?.label ?? (shot.project.exportSettings == null ? 'MP4 · default' : `${formatName(shot.project.exportSettings.format)}${shot.project.exportSettings.still ? ' · still' : ''}`)}
        </span>
      </div>)}
      <p className="hint">{running ? now : "Uses each shot's saved export settings (MP4 if none)."}</p>
      <div className="btn-row">
        {running ? <button onClick={() => abort.current?.abort()}>Cancel queue</button> : <>
          <button disabled={locked || queued.length === 0} onClick={() => void render(queued)}>Choose folder & render</button>
          {failed.length > 0 && <button disabled={locked} onClick={() => void render(failed, true)}>Retry failed shots</button>}
        </>}
      </div>
      {error && <p className="hint warn" role="alert">{error} <button className="link" onClick={reportBug}>Report this</button></p>}
    </Section>
  )
}
