import { useEffect, useId, useMemo, useRef, useState, type FC } from 'react'
import { ecefToGeo, enu, geoToECEF } from '../lib/geo'
import { evaluateTrack, PARAM_MAP, upsertKey } from '../lib/timeline'
import { cityNet } from '../render/CityLights'
import type { Network } from '../sim/ground'
import { getState, useStore } from '../state/store'

const W = 860, H = 180, margin = 25
// The view never zooms in tighter than this, so the map around a short move stays readable.
const MIN_SPAN = 160
const positionIds = ['lon', 'lat', 'alt'] as const

type XY = { x: number; y: number }

/** The OSM network the traffic layer loaded, polled so the map appears once it arrives. */
function useNetwork(): Network | null {
  const [net, setNet] = useState(cityNet.net)
  useEffect(() => {
    const id = window.setInterval(() => setNet(n => (n === cityNet.net ? n : cityNet.net)), 1000)
    return () => window.clearInterval(id)
  }, [])
  return net
}

const fmt = (t: number): string => {
  const m = Math.floor(t / 60), s = t - m * 60
  return m > 0 ? `${m}:${s.toFixed(2).padStart(5, '0')}` : `${s.toFixed(2)} s`
}

export const FlightPath: FC = () => {
  const project = useStore(s => s.project)
  const time = useStore(s => s.ui.time)
  const id = useId()
  const net = useNetwork()
  const [moving, setMoving] = useState(false)
  const drag = useRef<{ time: number; scale: number; rect: DOMRect; startX: number; startY: number; lon: number; lat: number; alt: number; edited: boolean } | null>(null)
  const times = [...new Set(positionIds.flatMap(channel => project.tracks[channel]?.map(k => k.t) ?? []))].sort((a, b) => a - b)
  const value = (channel: string, t: number): number => evaluateTrack(project.tracks[channel], t, PARAM_MAP[channel]?.angle === true) ?? project.values[channel]
  const origin = geoToECEF(value('lon', 0), value('lat', 0), value('alt', 0))
  const { east, north } = enu(origin)
  const geoLocal = (lon: number, lat: number): XY => {
    const p = geoToECEF(lon, lat, value('alt', 0)).sub(origin)
    return { x: p.dot(east), y: p.dot(north) }
  }
  const local = (t: number): XY => geoLocal(value('lon', t), value('lat', t))
  const samples = Array.from({ length: 101 }, (_, i) => local(project.duration * i / 100))
  const target = geoLocal(value('tLon', time), value('tLat', time))
  // Frame the path, plus the target when it is close enough to matter.
  const fitPts = Math.hypot(target.x - samples[0].x, target.y - samples[0].y) < 1500 ? [...samples, target] : samples
  let minX = Math.min(...fitPts.map(p => p.x)), maxX = Math.max(...fitPts.map(p => p.x))
  let minY = Math.min(...fitPts.map(p => p.y)), maxY = Math.max(...fitPts.map(p => p.y))
  if (maxX - minX < MIN_SPAN) { const c = (minX + maxX) / 2; minX = c - MIN_SPAN / 2; maxX = c + MIN_SPAN / 2 }
  if (maxY - minY < MIN_SPAN / 3) { const c = (minY + maxY) / 2; minY = c - MIN_SPAN / 6; maxY = c + MIN_SPAN / 6 }
  const scale = Math.min((W - 2 * margin) / (maxX - minX), (H - 2 * margin) / (maxY - minY))
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
  const place = (p: XY): XY => ({ x: W / 2 + (p.x - cx) * scale, y: H / 2 - (p.y - cy) * scale })

  // Background map: OSM roads and rail around the path, in the same north-up frame.
  const anchor = net == null ? null : geoLocal(net.lon0, net.lat0)
  const ax = anchor?.x ?? 0, ay = anchor?.y ?? 0
  const map = useMemo(() => {
    if (net == null) return null
    // visible window in the network's local metres, with some slack
    const hw = W / 2 / scale + 50, hh = H / 2 / scale + 50
    const x0 = cx - ax - hw, x1 = cx - ax + hw, y0 = cy - ay - hh, y1 = cy - ay + hh
    const toSvg = (x: number, y: number): string => `${(W / 2 + (x + ax - cx) * scale).toFixed(1)},${(H / 2 - (y + ay - cy) * scale).toFixed(1)}`
    const line = (p: { x: Float32Array; y: Float32Array }): string => {
      let s = ''
      for (let i = 0; i < p.x.length; i++) s += (i ? ' ' : '') + toSvg(p.x[i], p.y[i])
      return s
    }
    const inView = (p: { minX: number; minY: number; maxX: number; maxY: number }): boolean => p.maxX >= x0 && p.minX <= x1 && p.maxY >= y0 && p.minY <= y1
    const major = new Set(['motorway', 'trunk', 'primary'])
    const roads = net.roads.filter(inView).map(r => ({ id: r.id, d: line(r), major: major.has(r.cls), w: r.lanes.length }))
    const rails = net.rails.filter(inView).map(r => ({ id: r.id, d: line(r) }))
    const stations: XY[] = []
    for (const r of net.rails) {
      if (!inView(r) || !r.passenger) continue
      for (const a of r.stations) {
        let i = 1
        while (i < r.cum.length - 1 && r.cum[i] < a) i++
        const k = (a - r.cum[i - 1]) / Math.max(1e-6, r.cum[i] - r.cum[i - 1])
        stations.push({ x: W / 2 + (r.x[i - 1] + (r.x[i] - r.x[i - 1]) * k + ax - cx) * scale, y: H / 2 - (r.y[i - 1] + (r.y[i] - r.y[i - 1]) * k + ay - cy) * scale })
      }
    }
    return { roads, rails, stations }
  }, [net, scale, cx, cy, ax, ay])

  const play = place(local(time))
  const placed = samples.map(place)
  const track = placed.map(p => `${p.x},${p.y}`).join(' ')
  const doneN = Math.max(1, Math.min(100, Math.round(time / Math.max(1e-6, project.duration) * 100)))
  const done = [...placed.slice(0, doneN + 1), play].map(p => `${p.x},${p.y}`).join(' ')
  const tgt = place(target)
  const showTarget = tgt.x > -20 && tgt.x < W + 20 && tgt.y > -20 && tgt.y < H
  const scaleM = (() => { // a round scale-bar length near 120 px
    const raw = 120 / scale, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p
    return (n >= 5 ? 5 : n >= 2 ? 2 : 1) * p
  })()

  const move = (e: React.PointerEvent<SVGSVGElement>): void => {
    const start = drag.current
    if (start == null) return
    const dx = e.clientX - start.startX, dy = e.clientY - start.startY
    if (!start.edited && Math.hypot(dx, dy) < 2) return
    const state = getState()
    if (!start.edited) {
      start.edited = true
      setMoving(true)
      state.set(() => ({}))
    }
    const fit = Math.min(start.rect.width / W, start.rect.height / H)
    const p = geoToECEF(start.lon, start.lat, start.alt)
    const basis = enu(p)
    const shifted = ecefToGeo(p.addScaledVector(basis.east, dx / (start.scale * fit)).addScaledVector(basis.north, -dy / (start.scale * fit)))
    state.set(project => ({ tracks: { ...project.tracks,
      lon: upsertKey(project.tracks.lon, start.time, shifted.lon),
      lat: upsertKey(project.tracks.lat, start.time, shifted.lat),
    } }), false)
  }
  return (
    <div className="flight-path">
      <svg role="group" aria-label="North-up camera flight path" viewBox={`0 0 ${W} ${H}`} onPointerMove={move}
        onLostPointerCapture={() => { drag.current = null; setMoving(false) }}>
        <defs>
          <pattern id={id} width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="#80accf18" /></pattern>
          <clipPath id={`${id}c`}><rect width={W} height={H} /></clipPath>
        </defs>
        <rect width={W} height={H} fill={`url(#${id})`} />
        {map != null && <g className="fp-map" clipPath={`url(#${id}c)`} pointerEvents="none">
          {map.roads.filter(r => !r.major).map(r => <polyline key={r.id} points={r.d} className="fp-road" strokeWidth={Math.min(4, 0.8 + r.w * 3.2 * scale)} />)}
          {map.rails.map(r => <polyline key={r.id} points={r.d} className="fp-rail" />)}
          {map.roads.filter(r => r.major).map(r => <polyline key={r.id} points={r.d} className="fp-road major" strokeWidth={Math.min(6, 1.4 + r.w * 3.2 * scale)} />)}
          {map.stations.map((s, i) => <rect key={i} x={s.x - 3} y={s.y - 3} width={6} height={6} className="fp-station" />)}
        </g>}
        {showTarget && <g className="fp-target" pointerEvents="none" transform={`translate(${tgt.x} ${tgt.y})`}>
          <path d="M -6 0 L 6 0 M 0 -6 L 0 6" /><circle r={4} />
          <text x={8} y={-6}>Target</text>
        </g>}
        <g className="fp-north" pointerEvents="none" transform="translate(20 22)"><path d="M 0 -9 L 4 1 L 0 -1.5 L -4 1 Z" /><text x={8} y={0}>N</text></g>
        {net == null && <text x={W - 20} y="22" textAnchor="end" className="fp-dim">map appears when roads load</text>}
        <g className="fp-scale" pointerEvents="none" transform={`translate(20 ${H - 16})`}>
          <path d={`M 0 -3 L 0 0 L ${scaleM * scale} 0 L ${scaleM * scale} -3`} />
          <text x={scaleM * scale + 6} y={3}>{scaleM >= 1000 ? `${scaleM / 1000} km` : `${scaleM} m`}</text>
        </g>
        {times.length > 0 && <polyline points={track} className="flight-route" />}
        {times.length > 0 && <polyline points={done} className="flight-route done" />}
        {!moving && times.map(t => {
          const p = place(local(t))
          return <circle key={t} cx={p.x} cy={p.y} r={5.3} role="button" tabIndex={0} aria-label={`Camera key at ${t.toFixed(2)} seconds`}
            className="flight-key" onKeyDown={e => { if (e.key === 'Enter') getState().setUI({ time: t, playing: false }) }}
            onPointerDown={e => {
              const svg = e.currentTarget.ownerSVGElement
              if (svg == null || e.button !== 0) return
              const state = getState()
              if (state.ui.recording || state.ui.exporting) return
              svg.setPointerCapture(e.pointerId)
              state.setUI({ time: t, playing: false })
              drag.current = { time: t, scale, rect: svg.getBoundingClientRect(), startX: e.clientX, startY: e.clientY,
                lon: value('lon', t), lat: value('lat', t), alt: value('alt', t), edited: false }
            }}>
            <title>{`${t.toFixed(2)} s · drag to move`}</title>
          </circle>
        })}
        <g className="flight-camera" pointerEvents="none" transform={`translate(${play.x} ${play.y})`}>
          <circle r={11} className="halo" /><circle r={4.5} className="dot" />
          <text x={0} y={-15} textAnchor="middle">{fmt(time)}</text>
        </g>
      </svg>
      {times.length === 0 && <p>Key the camera or record a flight to draw the path.</p>}
    </div>
  )
}
