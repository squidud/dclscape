import { presetIcon, presetMove } from './presetIcons'
import { presetMenu } from './menus'
import { useState, type FC } from 'react'

import { getState, useStore, type SourceType } from '../state/store'
import { runtime } from '../state/runtime'
import { getBody } from '../lib/bodies'
import { PRESET_CATEGORIES, QUICK_PRESETS, buildPreset, type QuickPreset } from '../lib/presets'
import { evaluateAll, evaluateTrack, mateOf, type Tracks } from '../lib/timeline'
import { readPose } from '../lib/geo'
import { groundAlt, PRESET_CLEARANCE } from '../render/terrain'
import { Row, Section, Segmented } from './controls'
import { connectMap } from './MapSetup'
import { LocationsTab } from './LocationsTab'
import { POSE } from './goTo'
import { useGlide, useTabPage } from './motion'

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
  const ctx = { subject, values, duration: p.duration, dayOfYear: p.dayOfYear, sensorWidth: getBody(p.bodyId).sensorWidth }
  const r = buildPreset(preset, ctx)
  if (typeof r === 'string') { st.setUI({ status: `“${preset.name}” has no way to go: ${r}` }); return }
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
    ...r.project,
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
    const lo = lon != null ? evaluateTrack(lon, k.t, false, mateOf(tracks, 'lon')) : values.lon
    const la = lat != null ? evaluateTrack(lat, k.t, false, mateOf(tracks, 'lat')) : values.lat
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
      <div className="preset-grid" key={cat}>
        {QUICK_PRESETS.filter(p => p.category === cat).map((p, i) => (
          <button key={p.id} className="preset-card" style={{ '--i': i } as React.CSSProperties} onClick={() => applyPreset(p)} onContextMenu={e => presetMenu(e, p)} title={p.description}>
            <span className={`preset-icon ${presetMove(p.id)}`}>{(() => { const I = presetIcon(p.id); return <I size={18} strokeWidth={1.6} /> })()}</span>
            <span className="preset-name">{p.name}</span>
            <span className="preset-desc">{p.description}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

const SourceTab: FC = () => {
  const source = useStore(s => s.project.source)
  const set = useStore(s => s.set)
  const setSource = (patch: Partial<typeof source>): void => set(p => ({ source: { ...p.source, ...patch } }))
  const [keyDraft, setKeyDraft] = useState(source.googleKey)
  return (
    <div className="source">
      <Segmented
        value={source.type}
        onChange={t => setSource({ type: t as SourceType })}
        options={[
          { value: 'google', label: 'Google 3D', title: 'Google Photorealistic 3D Tiles' },
          { value: 'ion', label: 'Cesium ion' },
          { value: 'url', label: '3D Tiles URL' },
        ]}
      />
      {source.type === 'google' && (
        <Section title="Google Photorealistic 3D Tiles">
          <p className="hint">Needs a Google Cloud API key with the <b>Map Tiles API</b> enabled.</p>
          <button className="block" onClick={() => connectMap('google')}>Show me how to get a key</button>
          <form className="search" onSubmit={e => {
            e.preventDefault()
            const k = keyDraft.trim()
            // Cesium ion tokens are JWTs ("eyJ…"); Google keys start with "AIza"
            if (k.startsWith('eyJ')) { setSource({ type: 'ion', ionToken: k, googleKey: '' }); setKeyDraft(''); getState().setUI({ status: 'That was a Cesium ion token, so the source is now Cesium ion' }) }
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
          <p className="hint">Needs an access token from a Cesium ion account.</p>
          <button className="block" onClick={() => connectMap('ion')}>Show me how to get a token</button>
          <Row label="Access token"><input type="password" value={source.ionToken} onChange={e => setSource({ ionToken: e.target.value.trim() })} /></Row>
          <Row label="Asset ID"><input value={source.ionAsset} onChange={e => setSource({ ionAsset: e.target.value.trim() })} /></Row>
        </Section>
      )}
      {source.type === 'url' && (
        <Section title="Custom 3D Tiles">
          <Row label="tileset.json"><input value={source.url} placeholder="https://…/tileset.json" onChange={e => setSource({ url: e.target.value.trim() })} /></Row>
        </Section>
      )}
    </div>
  )
}

export const LeftPanel: FC = () => {
  const tab = useStore(s => s.ui.leftTab)
  const setUI = useStore(s => s.setUI)
  const tabs = ['presets', 'locations', 'source'] as const
  const row = useGlide<HTMLElement>(tab), page = useTabPage(tabs.indexOf(tab))
  return (
    <aside className="panel left">
      <nav className="tabs" ref={row}>
        {tabs.map(t => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setUI({ leftTab: t })}>
            {t === 'presets' ? 'Presets' : t === 'locations' ? 'Locations' : 'Source'}
          </button>
        ))}
      </nav>
      <div className="panel-scroll" ref={page}>
        {tab === 'presets' && <PresetsTab />}
        {tab === 'locations' && <LocationsTab />}
        <div hidden={tab !== 'source'}><SourceTab /></div>
      </div>
    </aside>
  )
}

