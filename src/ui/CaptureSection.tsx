import { Check, X } from 'lucide-react'
import { useEffect, useRef, useState, type FC, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { offsetGeo } from '../lib/geo'
import { isTauri, nativeSave } from '../lib/native'
import { groundAlt } from '../render/terrain'
import { currentProduction } from '../state/production'
import { getState, useStore, type SplatPlacement } from '../state/store'
import { runtime } from '../state/runtime'
import { goToLocation } from './LeftPanel'
import { Section } from './controls'

interface Site { name: string; lon: number; lat: number }
interface Tools { colmap: boolean; opensplat: boolean; brush: boolean; ffmpeg: boolean; toolsDir: string }

/** where a scan goes when no place was searched: the current subject */
function subjectSite(): Site {
  const v = runtime.values, p = getState().project
  return { name: p.locationName || 'Scan', lon: v.tLon ?? p.subject.lon, lat: v.tLat ?? p.subject.lat }
}
const mediaTypes = ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff', 'bmp', 'heic', 'heif', 'mov', 'mp4', 'm4v', 'mkv', 'webm']
const basename = (path: string): string => path.split(/[\\/]/).at(-1) ?? path
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export const CaptureSection: FC = () => {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Site[]>([])
  const [site, setSite] = useState<Site | null>(null)
  const [searching, setSearching] = useState(false)
  const [paths, setPaths] = useState<string[]>([])
  const [stage, setStage] = useState('')
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [iterations, setIterations] = useState(7000)
  const [tools, setTools] = useState<Tools | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const job = useRef<string | null>(null)
  const live = useRef(true)
  const captures = useStore(s => s.production?.captures)
  const currentSplat = useStore(s => s.project.source.splat)
  const checkTools = (): void => { void invoke<Tools>('capture_tools').then(t => { if (live.current) setTools(t) }).catch((e: unknown) => { console.warn('capture_tools', e) }) }
  useEffect(() => {
    live.current = true
    if (isTauri()) checkTools()
    return () => {
      live.current = false
      if (job.current != null) void invoke('cancel_capture', { id: job.current }).catch(() => {})
    }
  }, [])

  const find = async (): Promise<void> => {
    const text = query.trim()
    if (!text) return
    setSearching(true)
    setError('')
    setMatches([])
    try {
      const coords = text.match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/)
      if (coords) {
        const lat = Number(coords[1]), lon = Number(coords[2])
        if (Math.abs(lat) >= 90 || Math.abs(lon) > 180) throw new Error('Enter valid latitude and longitude')
        setMatches([{ name: text, lat, lon }])
      } else {
        const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=5`, { signal: AbortSignal.timeout(12000) })
        if (!r.ok) throw new Error(`Location search returned HTTP ${r.status}`)
        const result = await r.json() as { features: {
          geometry: { coordinates: [number, number] }
          properties: { name?: string; street?: string; housenumber?: string; city?: string; state?: string }
        }[] }
        setMatches(result.features.map(({ geometry, properties }) => ({
          lon: geometry.coordinates[0], lat: geometry.coordinates[1],
          name: [properties.name ?? [properties.housenumber, properties.street].filter(Boolean).join(' '), properties.city, properties.state].filter(Boolean).join(', ') || text,
        })))
        if (result.features.length === 0) setError('No matching locations. Try latitude, longitude.')
      }
    } catch (e) { setError(errorText(e)) }
    finally { setSearching(false) }
  }

  function selectSite(place: Site): void {
    setSite(place)
    setMatches([])
    const alt = groundAlt(place.lon, place.lat) ?? getState().project.subject.alt
    const camera = offsetGeo(place.lon, place.lat, 0, -250)
    goToLocation({ id: 'capture', name: place.name, region: '', subject: { ...place, alt },
      pose: { ...camera, alt: alt + 140, heading: 0, pitch: -29 } })
  }

  function placeSplat(splat: SplatPlacement): void {
    getState().set(p => ({ source: { ...p.source, splat } }))
  }

  async function train(): Promise<void> {
    if (job.current != null) return
    const target = site ?? subjectSite()
    const id = crypto.randomUUID()
    const start = currentProduction()
    job.current = id
    setStage('Preparing capture')
    setError('')
    setWarnings([])
    let stop: (() => void) | undefined
    try {
      stop = await listen<[string, string]>('capture-stage', ({ payload }) => {
        if (payload[0] === id && live.current) setStage(payload[1])
      })
      const report = await invoke<{ registeredViews: number; warnings: string[]; trainer: string }>('train_capture', { id, media: paths, iterations })
      if (!live.current) return
      const production = currentProduction()
      if (production.id !== start.id) throw new Error('The project changed while this scan was running')
      const alt = groundAlt(target.lon, target.lat) ?? getState().project.subject.alt
      const splat = {
        url: '', captureId: id, name: target.name, lon: target.lon, lat: target.lat, alt, heading: 0, scale: 1, flipY: true, feather: 0.12,
        captureMetadata: { location: target.name, mediaCount: paths.length, registeredViews: report.registeredViews, trainer: report.trainer, iterations },
      }
      useStore.setState({ production: { ...production, captures: [...(production.captures ?? []), splat] } })
      if (production.active === start.active) placeSplat(splat)
      setWarnings(report.warnings)
      getState().setUI({ status: 'Scan added to the project. Check its alignment against the map.' })
    } catch (e) { if (live.current) setError(errorText(e)) }
    finally { stop?.(); job.current = null; if (live.current) setStage('') }
  }

  async function chooseMedia(): Promise<void> {
    try {
      const picked = await open({ multiple: true, filters: [{ name: 'Capture media', extensions: mediaTypes }] })
      if (Array.isArray(picked)) setPaths(picked)
    } catch (e) { setError(errorText(e)) }
  }

  async function relink(id: string): Promise<void> {
    try {
      const path = await open({ filters: [{ name: 'Gaussian splat', extensions: ['ply'] }] })
      if (typeof path !== 'string') return
      await invoke('import_capture', { id, path })
      const current = getState().project.source.splat
      if (current?.captureId === id) {
        // Change the mesh load key to retry after restoring the file.
        placeSplat({ ...current, url: `capture:${Date.now()}` })
      }
      setError('')
    } catch (e) { setError(errorText(e)) }
  }

  async function saveScan(splat: SplatPlacement): Promise<void> {
    try {
      const bytes = await invoke<ArrayBuffer>('read_capture', { id: splat.captureId })
      await nativeSave(new Blob([bytes]), `${splat.name.replace(/[^\w-]+/g, '_')}.ply`, { name: 'Gaussian splat', extensions: ['ply'] })
    } catch (e) { if ((e as Error)?.name !== 'AbortError') setError(errorText(e)) }
  }

  if (!isTauri()) return null
  const busy = stage !== ''
  const trainer = tools == null ? null : tools.opensplat ? 'OpenSplat' : tools.brush ? 'Brush' : null
  const toolsReady = tools != null && tools.colmap && trainer != null
  const needsFfmpeg = paths.some(p => /\.(mov|mp4|m4v|mkv|webm|heic|heif)$/i.test(p))
  const where = site ?? subjectSite()
  return (
    <Section title="Create Splat from Photos">
      <p className="hint">Turn overlapping photos or a walk-around video of a subject into a 3D splat, placed on the map.</p>
      {tools != null && (
        <div className={toolsReady ? 'hint' : 'hint warn'}>
          <span className="tool-status">Scan tools: <Have ok={tools.colmap}>COLMAP</Have> <Have ok={trainer != null}>{trainer ?? 'Trainer (OpenSplat or Brush)'}</Have> <Have ok={tools.ffmpeg}>{tools.ffmpeg ? 'FFmpeg' : 'FFmpeg (only for video and HEIC)'}</Have></span>
          {!toolsReady && <>
            <br />Scanning needs COLMAP and a splat trainer. Download COLMAP (github.com/colmap/colmap/releases, the Windows CUDA zip) and Brush (github.com/ArthurBrussee/brush/releases), then unzip both into the tools folder.
          </>}
          <div className="btn-row">
            <button onClick={() => void invoke('open_tools_folder').catch(e => setError(errorText(e)))}>Open tools folder</button>
            <button onClick={checkTools}>Check again</button>
          </div>
        </div>
      )}
      <div className="btn-row">
        <button disabled={busy} onClick={() => void chooseMedia()}>Choose photos or video…</button>
        <button disabled={busy || paths.length === 0 || !toolsReady} title={!toolsReady ? 'Install the scan tools first' : paths.length === 0 ? 'Choose photos or a video first' : ''} onClick={() => void train()}>Create scan</button>
      </div>
      {paths.length > 0 && <p className="hint">{paths.length === 1 ? basename(paths[0]) : `${paths.length} files selected`}{needsFfmpeg && tools != null && !tools.ffmpeg ? ' · video/HEIC needs FFmpeg' : ''}</p>}
      <p className="hint">Placed at: {site == null ? 'the current subject' : where.name} · {where.lat.toFixed(5)}, {where.lon.toFixed(5)}{' '}
        <button className="link" disabled={busy} onClick={() => setSearchOpen(o => !o)}>{searchOpen ? 'Cancel' : 'Change…'}</button>
        {site != null && <button className="link" disabled={busy} onClick={() => setSite(null)}>Use subject</button>}
      </p>
      {searchOpen && <>
        <form className="search" onSubmit={e => { e.preventDefault(); void find() }}>
          <input aria-label="Capture address or coordinates" placeholder="Address or latitude, longitude" value={query} disabled={busy || searching}
            onChange={e => { setQuery(e.target.value); setMatches([]) }} />
          <button disabled={busy || searching || !query.trim()}>{searching ? 'Searching…' : 'Find'}</button>
        </form>
        {matches.map(item => <button key={`${item.lon},${item.lat}`} onClick={() => { selectSite(item); setSearchOpen(false) }}>{item.name}</button>)}
      </>}
      <label>Training quality <select disabled={busy} value={iterations} onChange={e => setIterations(Number(e.target.value))}>
        <option value={1500}>Draft</option><option value={7000}>Standard</option><option value={15000}>High</option>
      </select></label>
      <p className="hint">Use 30–200 overlapping views around the same subject. You can move and rotate the scan afterwards in Scan Placement.</p>
      {busy && <div role="status">{stage} <button onClick={() => void invoke('cancel_capture', { id: job.current }).catch(e => setError(errorText(e)))}>Cancel</button></div>}
      {error && <p className="hint warn" role="alert">{error}</p>}
      {warnings.map(warning => <p className="hint warn" key={warning}>{warning}</p>)}
      {(captures ?? []).map(splat => <div key={splat.captureId} className="btn-row">
        <button disabled={busy} className={splat.captureId === currentSplat?.captureId ? 'on' : ''} onClick={() => placeSplat(splat)}>{splat.name}</button>
        <button disabled={busy} onClick={() => void saveScan(splat)}>Save PLY</button>
        <button disabled={busy} onClick={() => void relink(splat.captureId!)}>Relink</button>
      </div>)}
    </Section>
  )
}

/** One scan tool with an installed / missing mark. */
const Have: FC<{ ok: boolean; children: ReactNode }> = ({ ok, children }) => (
  <span className={`have${ok ? ' ok' : ' missing'}`}>{ok ? <Check size={12} strokeWidth={2.2} /> : <X size={12} strokeWidth={2.2} />}{children}</span>
)
