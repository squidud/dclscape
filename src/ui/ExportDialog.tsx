import { LiquidBar, LiquidTank } from './Liquid'
import { useEffect, useLayoutEffect, useRef, useState, type FC } from 'react'

import { useStore } from '../state/store'
import { getBody, RESOLUTIONS } from '../lib/bodies'
import { LOG_FORMATS } from '../lib/color'
import { formatTimecode } from '../lib/timeline'
import { VIDEO_QUALITY, canEncodeH264, engineSpace, estimateEngine, hasEngineTimes, formatDuration, formatEta, hasLabelPass, runExport, type ExportFormat, type ExportOptions, type ExportProgress, type VideoQuality, partialVideo } from '../render/exporter'
import { ffmpegAvailable, installFfmpeg, isTauri, tempSpace } from '../lib/native'
import { engineSupport } from '../render/nativeExport'
import { CloseButton, Row, Section, Segmented, Select, Slider, Toggle } from './controls'
import { useWindowKeys } from './keyboard'
import { noteProblem } from '../lib/problems'
import { reportBug } from './ReportDialog'

export const FORMATS: { value: ExportFormat; label: string; desc: string }[] = [
  { value: 'mp4', label: 'MP4 · H.264 · Rec.709', desc: 'Graded-looking delivery file. 8-bit, view transform applied, no watermark.' },
  { value: 'png16-log', label: 'PNG 16-bit · Camera Log', desc: 'Full-latitude log sequence for grading (S-Log3, LogC3, V-Log, Apple Log, ACEScct).' },
  { value: 'exr', label: 'OpenEXR half · Scene Linear', desc: 'Linear-light Rec.709 EXR sequence for VFX/compositing and ACES pipelines.' },
  { value: 'mp4-log', label: 'MP4 · H.264 · Log proxy', desc: 'Log-encoded 8-bit MP4: quick proxy for testing LUTs (use 16-bit PNG for finals).' },
  { value: 'mov', label: 'MOV · ProRes 422 HQ · Rec.709', desc: '10-bit edit master for Premiere, Resolve and Final Cut. The labels pass comes as a transparent ProRes 4444 MOV. Desktop app, uses FFmpeg.' },
  { value: 'mov-log', label: 'MOV · ProRes 422 HQ · Camera Log', desc: '10-bit log master for grading, in one file. Labels come as a transparent ProRes 4444 MOV. Desktop app, uses FFmpeg.' },
  { value: 'png8', label: 'PNG 8-bit · Rec.709', desc: 'Display-referred image sequence.' },
]

export const STILL_FORMATS: { value: ExportFormat; label: string; desc: string }[] = [
  { value: 'png8', label: 'PNG 8-bit · Rec.709', desc: 'Lossless display-referred still, as the viewport looks.' },
  { value: 'jpg', label: 'JPEG · Rec.709', desc: 'Small, shareable still (quality 95).' },
  { value: 'png16-log', label: 'PNG 16-bit · Camera Log', desc: 'Full-latitude log still for grading.' },
  { value: 'exr', label: 'OpenEXR half · Scene Linear', desc: 'Linear-light still for compositing, matte painting and plates.' },
]

export const QUALITY = {
  draft: { motionSamples: 1, tileQuality: 6, warmup: 1, label: 'Draft' },
  high: { motionSamples: 8, tileQuality: 3, warmup: 2, label: 'High' },
  ultra: { motionSamples: 16, tileQuality: 1.5, warmup: 3, label: 'Ultra' },
}

export const ExportDialog: FC = () => {
  const p = useStore(s => s.project)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const playhead = useStore(s => s.ui.time)
  const [still, setStill] = useState(() => useStore.getState().ui.exportStill)
  const saved = p.exportSettings?.still === still ? p.exportSettings : undefined
  const [stillAt, setStillAt] = useState(saved?.start ?? playhead)
  const [format, setFormat] = useState<ExportFormat>(saved?.format ?? (still ? 'png8' : 'mp4'))
  const [trim, setTrim] = useState<[number, number] | null>(saved?.customRange && !still ? [saved.start, saved.end] : null)
  const startTime = Math.max(0, Math.min(trim?.[0] ?? 0, p.duration - 1 / p.fps))
  const range = [startTime, Math.min(p.duration, Math.max(startTime + 1 / p.fps, trim?.[1] ?? p.duration))]
  const setRange = (next: [number, number]): void => setTrim(next[0] === 0 && next[1] === p.duration ? null : next)
  const [quality, setQuality] = useState<keyof typeof QUALITY>(() => (Object.keys(QUALITY) as (keyof typeof QUALITY)[]).find(q => QUALITY[q].tileQuality === saved?.tileQuality) ?? 'high')
  const [videoQ, setVideoQ] = useState<VideoQuality>(saved?.videoQuality ?? 'high')
  const [samples, setSamples] = useState(saved?.motionSamples ?? QUALITY.high.motionSamples)
  const [waitTiles, setWaitTiles] = useState(saved?.waitForTiles ?? true)
  const [cloudQ, setCloudQ] = useState<'high' | 'ultra'>(saved?.cloudQuality ?? 'high')
  const [renderer, setRenderer] = useState<'engine' | 'browser'>(saved?.renderer ?? 'engine')
  const engineWhy = engineSupport(format)
  const useEngine = renderer === 'engine' && engineWhy == null
  const [progress, setProgress] = useState<ExportProgress | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [space, setSpace] = useState<number | null>(null)
  useEffect(() => { void tempSpace().then(setSpace) }, [progress == null])
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [h264, setH264] = useState(true)
  // MOV (ProRes): the desktop app with FFmpeg
  const [ffmpeg, setFfmpeg] = useState<boolean | null>(null)
  const [ffmpegInstall, setFfmpegInstall] = useState<string | null>(null)
  const labelCount = (p.annotations ?? []).filter(a => a.hidden !== true).length
  const abortRef = useRef<AbortController | null>(null)
  const res = RESOLUTIONS.find(r => r.id === p.resolutionId) ?? RESOLUTIONS[0]
  const frames = Math.round((range[1] - range[0]) * p.fps)
  const need = engineSpace(res.w, res.h, samples, still ? 1 : frames)
  const fmt = LOG_FORMATS.find(f => f.id === p.logFormat) ?? LOG_FORMATS[0]

  useEffect(() => { void canEncodeH264(res.w, res.h).then(setH264) }, [res.w, res.h])
  useEffect(() => { void ffmpegAvailable().then(setFfmpeg).catch(() => setFfmpeg(false)) }, [])
  const isMov = format === 'mov' || format === 'mov-log'
  const movBlocked = isMov && ffmpeg !== true
  const getFfmpeg = async (): Promise<void> => {
    setFfmpegInstall('Installing FFmpeg…')
    let stop: (() => void) | null = null
    try {
      const { listen } = await import('@tauri-apps/api/event')
      stop = await listen<{ message: string; done: number; total: number }>('tools-progress', ({ payload }) => {
        setFfmpegInstall(payload.total > 0 ? `${payload.message} ${Math.round(payload.done / payload.total * 100)}%` : payload.message)
      })
      await installFfmpeg()
      setFfmpeg(await ffmpegAvailable())
      setFfmpegInstall(null)
    } catch (e) {
      setFfmpegInstall(`FFmpeg could not be installed: ${(e as Error).message ?? String(e)}`)
    } finally { stop?.() }
  }
  const settings: ProjectExportSettings = {
    format, start: still ? stillAt : range[0], end: still ? stillAt : range[1], still, customRange: !still && trim != null, motionSamples: samples, waitForTiles: waitTiles, cloudQuality: cloudQ, videoQuality: videoQ,
    tileQuality: QUALITY[quality].tileQuality, warmup: QUALITY[quality].warmup, renderer: useEngine ? 'engine' : 'browser',
  }

  const start = async (): Promise<void> => {
    setError(null)
    setDone(false)
    const ac = new AbortController()
    abortRef.current = ac
    setProgress({ frame: 0, total: still ? 1 : frames, stage: 'Preparing', eta: 0 })
    try {
      set(() => ({ exportSettings: settings }), false)
      await runExport(settings, pr => { setProgress(pr); if (pr.preview != null) setPreview(pr.preview) }, ac.signal)
      setDone(true)
    } catch (e) {
      const err = e as Error
      // what was finished is kept as a video of its own
      const kept = partialVideo.path != null ? ` The finished part is saved as ${partialVideo.path.split(/[\\/]/).pop()}, next to where the full video would be.` : ''
      noteProblem(err)
      setError((err.name === 'AbortError' ? 'Export cancelled.' : err.message) + kept)
    } finally {
      abortRef.current = null
      setProgress(null)
    }
  }

  const running = progress != null
  const win = useWindowKeys(running ? undefined : () => setUI({ exportOpen: false })) // (a render is stopped with its own button)
  const isMp4 = format === 'mp4' || format === 'mp4-log'
  return (
    <div className="modal-bg">
      <div className="modal export" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Render and export">
        <header>
          <h2>Render & Export</h2>
          {!running && <Segmented value={still ? 'still' : 'video'} onChange={m => { const s = m === 'still'; setStill(s); setFormat(s ? 'png8' : 'mp4') }} options={[{ value: 'video', label: 'Video / sequence' }, { value: 'still', label: 'Still image' }]} />}
          <div className="spacer" />
          {!running && <CloseButton onClose={() => setUI({ exportOpen: false })} />}
        </header>
        {!running ? (<>
          <div className="export-body">
            <Section title="Format">
              <div className="format-list">
                {(still ? STILL_FORMATS : FORMATS).map(f => (
                  <button key={f.value} className={`format ${format === f.value ? 'on' : ''}`} onClick={() => setFormat(f.value)} disabled={(f.value === 'mp4' || f.value === 'mp4-log') && !h264}>
                    <b>{f.label}</b><span>{f.desc}</span>
                  </button>
                ))}
              </div>
              {isMov && ffmpeg === false && (isTauri() ? (
                <div className="hint warn">MOV export needs FFmpeg, which encodes the ProRes file. <button onClick={() => void getFfmpeg()} disabled={ffmpegInstall != null && ffmpegInstall.startsWith('Installing')}>Install FFmpeg</button>{ffmpegInstall != null && <span> {ffmpegInstall}</span>}</div>
              ) : <p className="hint warn">MOV export runs in the desktop app (FFmpeg writes the ProRes file).</p>)}
              {!still && !hasLabelPass(format) && (p.labelsPass ?? false) && labelCount > 0 && (
                <p className="hint warn">The separate labels pass isn't written with MP4. To get it, export as MOV (a transparent ProRes 4444 file beside the render), a PNG sequence or EXR.</p>
              )}
              {(format === 'png16-log' || format === 'mp4-log' || format === 'mov-log') && (
                <Row label="Log curve"><Select value={p.logFormat} onChange={v => set(() => ({ logFormat: v }))} options={LOG_FORMATS.filter(l => l.curve !== 'linear').map(l => ({ value: l.id, label: l.name }))} /></Row>
              )}
              {(format === 'png16-log' || format === 'mp4-log' || format === 'mov-log') && <p className="hint">{fmt.note}</p>}
              {isMp4 && !still && <Row label="Video quality" hint="How much the finished video is compressed. Best makes a larger file than High, for grading or editing further"><Segmented value={videoQ} onChange={v => setVideoQ(v as VideoQuality)} options={(['small', 'high', 'best'] as const).map(k => ({ value: k, label: VIDEO_QUALITY[k].label }))} /></Row>}
              {!h264 && <p className="hint warn">This browser can't encode H.264 at {res.w}×{res.h}. Use an image sequence or a lower resolution.</p>}
            </Section>
            {still ? (
            <Section title="Frame & Size">
              <Row label="Frame"><Slider value={stillAt} min={0} max={p.duration} step={1 / p.fps} format={v => formatTimecode(v, p.fps)} onChange={setStillAt} /></Row>
              <div className="btn-row"><button onClick={() => setStillAt(playhead)}>Use playhead ({formatTimecode(playhead, p.fps)})</button></div>
              <Row label="Resolution"><Select value={p.resolutionId} onChange={r => set(() => ({ resolutionId: r }))} options={RESOLUTIONS.map(r => ({ value: r.id, label: r.name }))} /></Row>
            </Section>
            ) : (
            <Section title="Range & Size">
              <Row label="In"><Slider value={range[0]} min={0} max={p.duration} step={1 / p.fps} format={v => formatTimecode(v, p.fps)} onChange={v => setRange([Math.min(v, range[1] - 1 / p.fps), range[1]])} /></Row>
              <Row label="Out"><Slider value={range[1]} min={0} max={p.duration} step={1 / p.fps} format={v => formatTimecode(v, p.fps)} onChange={v => setRange([range[0], Math.max(v, range[0] + 1 / p.fps)])} /></Row>
              <Row label="Resolution"><Select value={p.resolutionId} onChange={r => set(() => ({ resolutionId: r }))} options={RESOLUTIONS.map(r => ({ value: r.id, label: r.name }))} /></Row>
              <p className="hint">{frames} frames · {p.fps} fps · {(frames / p.fps).toFixed(1)} s</p>
            </Section>
            )}
            <Section title="Renderer">
              <Segmented value={useEngine ? 'engine' : 'browser'} onChange={v => setRenderer(v as 'engine' | 'browser')} options={[{ value: 'engine', label: 'Native engine' }, { value: 'browser', label: 'Browser' }]} />
              <p className="hint">{engineWhy != null
                ? `The native engine works ${engineWhy}; this render uses the browser renderer.`
                : useEngine
                  ? 'Renders on your GPU outside the browser: full map detail at any size, much faster after the first frame. The app first steps through the shot to record each frame.'
                  : 'The renderer in the viewport. Slower at high detail; use it if the native engine has a problem.'}</p>
              {useEngine && getBody(p.bodyId).medium === 3 && <p className="hint">This camera's 1080i line combing on fast motion is only in the browser renderer. Everything else in its look is the same.</p>}
            </Section>
            <Section title="Quality">
              <Segmented value={quality} onChange={q => { const next = q as keyof typeof QUALITY; setQuality(next); setSamples(QUALITY[next].motionSamples) }} options={Object.entries(QUALITY).map(([k, v]) => ({ value: k, label: v.label }))} />
              <Row label="Motion blur" hint={`Sub-frames across the ${p.shutterAngle}° shutter; also anti-aliases`}><Slider value={samples} min={1} max={32} step={1} onChange={setSamples} /></Row>
              <Row label="Wait for full detail"><Toggle value={waitTiles} onChange={setWaitTiles} /></Row>
              <Row label="Clouds" hint="Ultra marches finer close to the camera and sharpens cloud shadows; it costs several times the render time and rarely shows in aerials"><Segmented value={cloudQ} onChange={v => setCloudQ(v as 'high' | 'ultra')} options={[{ value: 'high', label: 'As preview' }, { value: 'ultra', label: 'Ultra' }]} /></Row>
            </Section>
          </div>
          <footer className="modal-foot export-foot">
            {useEngine && (() => {
              const e = estimateEngine(res.w, res.h, samples, QUALITY[quality].tileQuality, cloudQ, still ? 1 : frames)
              return <p className="hint">{e != null
                ? `Estimated render time: ${formatDuration(e.total)} (from your past native-engine renders; the map download for frame 1 varies with the place and view).`
                : hasEngineTimes() ? 'Render time estimate: shown after your first native-engine video on this computer (a still has no later frames to time).' : 'Render time estimate: shown after your first native-engine render on this computer.'}</p>
            })()}
            {useEngine && space != null && space < need && <p className="hint warn">Only {(space / 1e9).toFixed(0)} GB free on the drive with the temporary folder. This render may need about {(need / 1e9).toFixed(0)} GB there while it runs.</p>}
            {error != null && <p className="hint warn" role="alert">{error}{error.startsWith('Export cancelled') ? null : <> <button className="link" onClick={reportBug}>Report this</button></>}</p>}
            {done && <p className="ok">{still ? 'Still saved.' : 'Export complete.'}</p>}
            <div className="foot-actions">
              <button onClick={() => { set(() => ({ exportSettings: settings })); setUI({ status: 'Render settings saved for this shot', exportOpen: false }) }}>Save shot settings</button>
              <button className="primary big" onClick={() => void start()} disabled={movBlocked}>{still ? 'Render still' : isMp4 ? 'Render MP4' : 'Choose folder & render'}</button>
            </div>
          </footer>
        </>) : (
          <div className="export-progress">
            {progress.live === true ? <LiveSlot aspect={res.w / res.h} /> : preview != null ? <img src={preview} alt="" />
              : <LiquidTank value={progress.frame > 0 ? progress.frame / Math.max(1, progress.total) : null} aspect={res.w / res.h}><span>{progress.stage}</span></LiquidTank>}
            {(progress.live === true || preview != null) && progress.previewNote != null && <p className="hint">{progress.previewNote}</p>}
            {(progress.live === true || preview != null) && <LiquidBar label="Render progress" value={progress.frame > 0 ? progress.frame / Math.max(1, progress.total) : null} />}
            <p title={progress.detail}>{progress.line ?? `${progress.stage} · frame ${progress.frame} / ${progress.total}${progress.eta > 0 ? ` · ${formatEta(progress.eta)}` : ''}`}</p>
            <button className="danger" onClick={() => abortRef.current?.abort()}>Cancel</button>
          </div>
        )}
      </div>
    </div>
  )
}

type ProjectExportSettings = Omit<ExportOptions, 'directory' | 'outputName'>

/**
 * Where the viewport shows while an engine export prepares its frames: the app's own canvas (which is
 * drawing the frames being recorded) is placed over this box, so there is one live picture and no copies.
 */
const LiveSlot: FC<{ aspect: number }> = ({ aspect }) => {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (el == null) return
    const root = document.documentElement
    const place = (): void => {
      const r = el.getBoundingClientRect()
      root.style.setProperty('--live-x', `${r.left}px`); root.style.setProperty('--live-y', `${r.top}px`)
      root.style.setProperty('--live-w', `${r.width}px`); root.style.setProperty('--live-h', `${r.height}px`)
    }
    place()
    document.body.classList.add('export-live-on')
    const ro = new ResizeObserver(place)
    ro.observe(el)
    window.addEventListener('resize', place)
    window.addEventListener('animationend', place) // (the window has come to rest)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('animationend', place)
      document.body.classList.remove('export-live-on')
    }
  }, [])
  return <div className="export-live" ref={ref} style={{ aspectRatio: String(aspect) }} />
}

