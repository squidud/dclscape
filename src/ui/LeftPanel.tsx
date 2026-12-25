import { presetIcon } from './presetIcons'
import { presetMenu } from './menus'
import { LiquidDrop } from './Liquid'
import { useState, type FC } from 'react'

import { getState, useStore, type SourceType } from '../state/store'
import { runtime } from '../state/runtime'
import { getBody } from '../lib/bodies'
import { PRESET_CATEGORIES, QUICK_PRESETS, type QuickPreset } from '../lib/presets'
import { evaluateAll, evaluateTrack, type Tracks } from '../lib/timeline'
import { ecefToGeo, readPose } from '../lib/geo'
import { groundAlt, PRESET_CLEARANCE } from '../render/terrain'
import { alignScanWithMap, matchScanColors } from '../render/scanFit'
import { Euler, Vector3 } from 'three'
import { Row, Section, Segmented, Slider, Toggle } from './controls'
import { CaptureSection } from './CaptureSection'
import { LocationsTab } from './LocationsTab'
import { POSE } from './goTo'
import { isTauri } from '../lib/native'
import { currentProduction } from '../state/production'

export function applyPreset(preset: QuickPreset): void {
  const st = getState()
  const p = st.project
  const v = evaluateAll(p.tracks, st.ui.time, p.values)
  // a subject below the surface (e.g. a searched place with a guessed height)
  // would send every generated move underground: lift it onto the surface
  const subject = { lon: v.tLon, lat: v.tLat, alt: v.tAlt }
  const gSub = groundAlt(subject.lon, subject.lat)
  if (gSub != null && subject.alt < gSub - 1) subject.alt = gSub
  const values = runtime.rig != null ? { ...v, ...readPose(runtime.rig) } : v
  const ctx = { subject, values, duration: p.duration, sensorWidth: getBody(p.bodyId).sensorWidth }
  const r = preset.build(ctx)
  if (r.clearPose && r.tracks) {
    // Camera moves start where the camera is now (presets.ts here()); any
    // tiny remainder from the geodesy round trip fades out over the first 40%.
    for (const axis of ['lon', 'lat', 'alt']) {
      const keys = r.tracks[axis]
      if (!keys?.length) continue
      const offset = values[axis] - keys[0].v
      const end = keys[keys.length - 1].t || 1
      for (const key of keys) {
        const u = Math.min(1, key.t / (0.4 * end))
        key.v += offset * (1 - u * u * (3 - 2 * u))
      }
    }
    clampAboveGround(r.tracks, values)
  }
  const tracks: Tracks = { ...p.tracks }
  if (r.clearPose === true) POSE.forEach(id => delete tracks[id])
  Object.assign(tracks, r.tracks ?? {})
  st.set(pr => ({
    ...(r.project ?? {}),
    presetClearance: r.clearPose ? r.tracks?.alt != null : pr.presetClearance,
    aimMode: r.aimMode ?? pr.aimMode,
    duration: r.duration ?? pr.duration,
    values: { ...pr.values, ...(r.values as Record<string, number> | undefined) },
  }))
  // values given by a preset win over existing animation on those params
  for (const id of Object.keys(r.values ?? {})) if (r.tracks?.[id] == null) delete tracks[id]
  st.replaceTracks(tracks, false)
  st.setUI({ time: 0, playing: r.tracks != null && Object.keys(r.tracks).some(k => POSE.includes(k)), status: `Applied “${preset.name}”${r.note ? ` · ${r.note}` : ''}` })
  runtime.forceApply = true
}

/** Lift any camera key that would sit below the terrain (or a roof) to 8 m above it. */
function clampAboveGround(tracks: Tracks, values: Record<string, number>): void {
  const alt = tracks.alt, lon = tracks.lon, lat = tracks.lat
  if (alt == null || runtime.tiles == null) return
  const step = Math.max(1, Math.ceil(alt.length / 150)) // bound the raycasts
  let lifted = 0
  for (let i = 1; i < alt.length; i++) {
    const k = alt[i]
    const lo = lon != null ? evaluateTrack(lon, k.t, false) : values.lon
    const la = lat != null ? evaluateTrack(lat, k.t, false) : values.lat
    if (lo == null || la == null) continue
    if (i % step !== 0 && i !== alt.length - 1) continue
    const g = groundAlt(lo, la)
    if (g != null && k.v < g + PRESET_CLEARANCE) { alt[i] = { ...k, v: g + PRESET_CLEARANCE }; lifted++ }
  }
  if (lifted > 0) getState().setUI({ status: `Lifted ${lifted} key${lifted > 1 ? 's' : ''} clear of the ground` })
}

const PresetsTab: FC = () => {
  const [cat, setCat] = useState<string>('Establish')
  return (
    <div className="presets">
      <div className="chips">
        {PRESET_CATEGORIES.map(c => <button key={c} className={c === cat ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>)}
      </div>
      <div className="preset-grid">
        {QUICK_PRESETS.filter(p => p.category === cat).map(p => (
          <button key={p.id} className="preset-card" onClick={() => applyPreset(p)} onContextMenu={e => presetMenu(e, p)} title={p.description}>
            <span className="preset-icon">{(() => { const I = presetIcon(p.id); return <I size={18} strokeWidth={1.6} /> })()}</span>
            <span className="preset-name">{p.name}</span>
            <span className="preset-desc">{p.description}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

// Public sample captures (object-scale scenes from common research datasets),
// handy for trying splat placement. Large files stream from their hosts.
const SPLAT_SAMPLES = [
  { name: 'Butterfly (Spark demo)', url: 'https://sparkjs.dev/assets/splats/butterfly.spz', size: '4 MB', scale: 2, flipY: false },
  { name: 'Train (Tanks & Temples)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/train.splat', size: '33 MB', scale: 3, flipY: true },
  { name: 'Truck (Tanks & Temples)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/truck.splat', size: '81 MB', scale: 2, flipY: true },
  { name: 'Garden (Mip-NeRF 360)', url: 'https://huggingface.co/cakewalk/splat-data/resolve/main/garden.splat', size: '187 MB', scale: 3, flipY: true },
]

/** Put the splat's lowest point on the ground below it. */
function sitSplatOnGround(): void {
  const st = getState()
  const sp = st.project.source.splat
  if (sp == null) return
  const g = groundAlt(sp.lon, sp.lat)
  if (g == null) { st.setUI({ status: 'No ground under the splat yet (tiles still loading?)' }); return }
  const b = runtime.splat.box
  const bottom = b == null ? 0 : Math.min(...[b.min.x, b.max.x].flatMap(x => [b.min.y, b.max.y].flatMap(y =>
    [b.min.z, b.max.z].map(z => {
      const point = new Vector3(x, sp.flipY ? -y : y, sp.flipY ? -z : z)
      const rad = Math.PI / 180
      return point.applyEuler(new Euler((sp.tilt ?? 0) * rad, 0, (sp.roll ?? 0) * rad)).y * sp.scale
    }))))
  st.set(p => ({ source: { ...p.source, splat: { ...sp, alt: g - bottom } } }))
  st.setUI({ status: `Splat placed on the ground · ${g.toFixed(1)} m` })
}

/** Called from the viewport: place the splat at a clicked surface point. */
export function placeSplatAt(point: Vector3): void {
  const st = getState()
  const sp = st.project.source.splat
  if (sp == null) return
  const g = ecefToGeo(point)
  st.set(p => ({ source: { ...p.source, splat: { ...sp, lon: g.lon, lat: g.lat, alt: g.alt } } }))
  st.setUI({ placeSplat: false })
  sitSplatOnGround()
}

const SourceTab: FC<{ tab: 'source' | 'splats' }> = ({ tab }) => {
  const source = useStore(s => s.project.source)
  const set = useStore(s => s.set)
  const setSource = (patch: Partial<typeof source>): void => set(p => ({ source: { ...p.source, ...patch } }))
  const [keyDraft, setKeyDraft] = useState(source.googleKey)
  const splat = source.splat
  const v = runtime.values
  const placing = useStore(s => s.ui.placeSplat)
  useStore(s => s.ui.status) // re-render when the splat load status changes
  const splatState = runtime.splat.state
  return (
    <div className="source">
      {tab === 'splats' && <CaptureSection />}
      {tab === 'source' && <>
      <Segmented
        value={source.type}
        onChange={t => setSource({ type: t as SourceType })}
        options={[
          { value: 'google', label: 'Google 3D', title: 'Google Photorealistic 3D Tiles' },
          { value: 'ion', label: 'Cesium ion' },
          { value: 'url', label: '3D Tiles URL' },
          { value: 'splat', label: 'Splat' },
        ]}
      />
      {source.type === 'google' && (
        <Section title="Google Photorealistic 3D Tiles">
          <p className="hint">Needs a Google Cloud API key with the <b>Map Tiles API</b> enabled.</p>
          <form className="search" onSubmit={e => {
            e.preventDefault()
            const k = keyDraft.trim()
            // Cesium ion tokens are JWTs ("eyJ…"); Google keys start with "AIza"
            if (k.startsWith('eyJ')) { setSource({ type: 'ion', ionToken: k, googleKey: '' }); setKeyDraft(''); getState().setUI({ status: 'That was a Cesium ion token — switched source to Cesium ion' }) }
            else setSource({ googleKey: k })
          }}>
            <input type="password" placeholder="Paste API key" value={keyDraft} onChange={e => setKeyDraft(e.target.value)} autoComplete="off" />
            <button type="submit">Load</button>
          </form>
          {source.googleKey !== '' && <p className="ok">Key set · {source.googleKey.slice(0, 4)}••••</p>}
        </Section>
      )}
      {source.type === 'ion' && (
        <Section title="Cesium ion">
          <Row label="Access token"><input type="password" value={source.ionToken} onChange={e => setSource({ ionToken: e.target.value.trim() })} /></Row>
          <Row label="Asset ID"><input value={source.ionAsset} onChange={e => setSource({ ionAsset: e.target.value.trim() })} /></Row>
        </Section>
      )}
      {source.type === 'url' && (
        <Section title="Custom 3D Tiles">
          <Row label="tileset.json"><input value={source.url} placeholder="https://…/tileset.json" onChange={e => setSource({ url: e.target.value.trim() })} /></Row>
        </Section>
      )}
      </>}
      {tab === 'splats' && <Section title="Scan Placement & Import">
        <input
          type="file" accept=".ply,.spz,.splat,.ksplat,.sog"
          onChange={async e => {
            const f = e.target.files?.[0]
            if (f == null) return
            e.target.value = ''
            const placement = { name: f.name, lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: 1, flipY: true }
            if (isTauri() && f.name.toLowerCase().endsWith('.ply')) {
              const initial = currentProduction()
              try {
                const { invoke } = await import('@tauri-apps/api/core')
                const captureId = crypto.randomUUID()
                await invoke('store_capture', await f.arrayBuffer(), { headers: { 'x-capture-id': captureId } })
                const production = currentProduction()
                if (initial.id !== production.id) throw new Error('The project changed during import')
                const splat = { ...placement, url: '', captureId }
                useStore.setState({ production: { ...production, captures: [...(production.captures ?? []), splat] } })
                if (initial.active === production.active) setSource({ splat })
              } catch (e) { getState().setUI({ status: `Could not import scan: ${String(e)}` }) }
            } else setSource({ splat: { ...placement, url: URL.createObjectURL(f) } })
          }}
        />
        <div className="splat-lib">
          {SPLAT_SAMPLES.map(s => (
            <button key={s.url} className={splat?.url === s.url ? 'on' : ''} title={s.url} onClick={() => setSource({ splat: { url: s.url, name: s.name, lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: s.scale, flipY: s.flipY } })}>
              <b>{s.name}</b><span>{s.size}</span>
            </button>
          ))}
        </div>
        <Row label="or URL"><input placeholder="https://…/scene.spz" onKeyDown={e => {
          if (e.key !== 'Enter') return
          const url = (e.target as HTMLInputElement).value.trim()
          if (url !== '') setSource({ splat: { url, name: url.split('/').pop() ?? 'splat', lon: v.tLon, lat: v.tLat, alt: v.tAlt, heading: 0, scale: 1, flipY: true } })
        }} /></Row>
        {splat != null && (
          <>
            <p className={splatState === 'error' ? 'hint warn' : 'ok'}>{splatState === 'loading' && <><LiquidDrop size={12} /> </>}{splat.name}{splatState === 'loading' ? ' · loading…' : splatState === 'ready' ? ` · ${(runtime.splat.count / 1e6).toFixed(2)} M splats` : splatState === 'error' ? ` · failed: ${runtime.splat.error}` : ''}</p>
            <div className="btnrow">
              <button className={placing ? 'on' : ''} onClick={() => getState().setUI({ placeSplat: !placing })}>{placing ? 'Click the view…' : 'Place by clicking'}</button>
              <button onClick={sitSplatOnGround} title="Drop the splat so its lowest point sits on the map surface">Sit on ground</button>
              <button onClick={() => set(p => ({ subject: { lon: splat.lon, lat: splat.lat, alt: splat.alt }, values: { ...p.values, tLon: splat.lon, tLat: splat.lat, tAlt: splat.alt } }))} title="Make the splat the subject, so presets and Track focus use it">Make subject</button>
            </div>
            <Row label="Heading"><Slider value={splat.heading} reset={0} min={-180} max={180} step={0.5} onChange={h => setSource({ splat: { ...splat, heading: h } })} /></Row>
            <Row label="Scale"><Slider value={splat.scale} min={0.01} max={100} log step={0.001} onChange={s => setSource({ splat: { ...splat, scale: s } })} /></Row>
            <Row label="Altitude"><Slider value={splat.alt} min={splat.alt - 200} max={splat.alt + 200} step={0.1} onChange={a => setSource({ splat: { ...splat, alt: a } })} /></Row>
            <Row label="Tilt"><Slider value={splat.tilt ?? 0} reset={0} min={-180} max={180} step={0.5} onChange={a => setSource({ splat: { ...splat, tilt: a } })} /></Row>
            <Row label="Roll"><Slider value={splat.roll ?? 0} reset={0} min={-180} max={180} step={0.5} onChange={a => setSource({ splat: { ...splat, roll: a } })} /></Row>
            <Row label="Splat opacity"><Slider value={splat.opacity ?? 1} reset={1} min={0} max={1} step={0.01} onChange={opacity => setSource({ splat: { ...splat, opacity } })} /></Row>
            <Row label="Feather edges"><Slider value={splat.feather ?? 0} reset={0} min={0} max={0.5} step={0.01} onChange={feather => setSource({ splat: { ...splat, feather } })} /></Row>
            {(['Red', 'Green', 'Blue'] as const).map((channel, i) => (
              <Row key={channel} label={channel + ' gain'}>
                <Slider value={splat.colorGain?.[i] ?? 1} reset={1} min={0.5} max={2} step={0.01} onChange={value => {
                  const colorGain: [number, number, number] = [...(splat.colorGain ?? [1, 1, 1])]
                  colorGain[i] = value
                  setSource({ splat: { ...splat, colorGain } })
                }} />
              </Row>
            ))}
            <div className="btn-row">
              <button onClick={() => alignScanWithMap()}>Align to map</button>
              <button onClick={matchScanColors}>Match map colors</button>
              {splat.captureId && <button onClick={() => {
                const production = currentProduction()
                const captures = production.captures ?? []
                useStore.setState({ production: { ...production, captures: [...captures.filter(c => c.captureId !== splat.captureId), splat] } })
                getState().setUI({ status: 'Scan placement and blend saved to the capture library' })
              }}>Update library</button>}
              <button disabled={splat.registration == null} onClick={() => getState().undo()}>Undo last edit</button>
            </div>
            <Row label="Flip Y"><Toggle value={splat.flipY} onChange={f => setSource({ splat: { ...splat, flipY: f } })} /></Row>
            <Row label="Show map tiles"><Toggle value={source.showTilesWithSplat} onChange={b => setSource({ showTilesWithSplat: b })} /></Row>
            <div className="btnrow">
              <button onClick={() => setSource({ splat: { ...splat, lon: v.tLon, lat: v.tLat, alt: v.tAlt } })}>Move to subject</button>
              <button className="danger" onClick={() => setSource({ splat: null })}>Remove</button>
            </div>
          </>
        )}
      </Section>}
    </div>
  )
}

export const LeftPanel: FC = () => {
  const tab = useStore(s => s.ui.leftTab)
  const setUI = useStore(s => s.setUI)
  return (
    <aside className="panel left">
      <nav className="tabs">
        {(['presets', 'locations', 'splats', 'source'] as const).map(t => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setUI({ leftTab: t })}>
            {t === 'presets' ? 'Presets' : t === 'locations' ? 'Locations' : t === 'splats' ? 'Splats' : 'Source'}
          </button>
        ))}
      </nav>
      <div className="panel-scroll">
        {tab === 'presets' && <PresetsTab />}
        {tab === 'locations' && <LocationsTab />}
        <div hidden={tab !== 'source'}><SourceTab tab="source" /></div>
        <div hidden={tab !== 'splats'}><SourceTab tab="splats" /></div>
      </div>
    </aside>
  )
}

