// On-screen markers for hand-placed flocks and aircraft, and the live preview
// while placing one. Drawn over the view (DOM/SVG), never into the render or
// an export. Each marker shows where it is and how high: a ground dot, a
// dashed stem up to its flight height, and the flock's circling area or the
// aircraft's track with its direction.

import { useEffect, useState, type FC } from 'react'
import { Vector3, type Camera } from 'three'
import { useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { geoToECEF, offsetGeo } from '../lib/geo'
import type { PlacedLife } from '../sim/traffic'
import { FLOCK_RADIUS, lifeDraft, typeLabel, type LifeDraft } from './lifePlacement'

interface Pt { x: number; y: number }
interface Shape {
  key: string
  state: 'idle' | 'focus' | 'draft'
  stem: [Pt, Pt] | null
  ground: Pt | null
  air: Pt | null
  path: Pt[][]
  arrow: Pt[] | null
  label: string
  sub: string
}

const _v = new Vector3()
function project(cam: Camera, lon: number, lat: number, alt: number): Pt | null {
  geoToECEF(lon, lat, alt, _v).project(cam)
  if (!(_v.z > -1 && _v.z < 1) || Math.abs(_v.x) > 4 || Math.abs(_v.y) > 4) return null
  return { x: (_v.x * 0.5 + 0.5) * 100, y: (0.5 - _v.y * 0.5) * 100 }
}

/** A curve in the world → screen polylines, split where points fall behind the camera. */
function polyline(cam: Camera, pts: [number, number, number][]): Pt[][] {
  const out: Pt[][] = []
  let cur: Pt[] = []
  for (const [lon, lat, alt] of pts) {
    const p = project(cam, lon, lat, alt)
    if (p == null) { if (cur.length > 1) out.push(cur); cur = []; continue }
    cur.push(p)
  }
  if (cur.length > 1) out.push(cur)
  return out
}

type Item = Pick<PlacedLife, 'kind' | 'type' | 'lon' | 'lat' | 'groundAlt' | 'height' | 'heading'>

function shapeFor(cam: Camera, it: Item, key: string, state: Shape['state'], label: string, sub: string): Shape {
  const top = it.groundAlt + it.height
  const ground = project(cam, it.lon, it.lat, it.groundAlt)
  const air = project(cam, it.lon, it.lat, top)
  let path: Pt[][] = []
  let arrow: Pt[] | null = null
  if (it.kind === 'birds') {
    const ring: [number, number, number][] = []
    for (let k = 0; k <= 32; k++) {
      const a = (k / 32) * Math.PI * 2
      const g = offsetGeo(it.lon, it.lat, Math.sin(a) * FLOCK_RADIUS, Math.cos(a) * FLOCK_RADIUS)
      ring.push([g.lon, g.lat, top])
    }
    path = polyline(cam, ring)
  } else {
    const h = it.heading * Math.PI / 180
    const along = (s: number, side = 0): [number, number, number] => {
      const g = offsetGeo(it.lon, it.lat, s * Math.sin(h) + side * Math.cos(h), s * Math.cos(h) - side * Math.sin(h))
      return [g.lon, g.lat, top]
    }
    const span = Math.max(1500, it.height * 6)
    const track: [number, number, number][] = []
    for (let k = -12; k <= 12; k++) track.push(along((k / 12) * span))
    path = polyline(cam, track)
    // chevron just past the spot, pointing the way it flies
    const s0 = span * 0.12, len = span * 0.06
    const tip = project(cam, ...along(s0 + len))
    const l = project(cam, ...along(s0, -len * 0.7))
    const r = project(cam, ...along(s0, len * 0.7))
    if (tip != null && l != null && r != null) arrow = [l, tip, r]
  }
  return { key, state, stem: ground != null && air != null ? [ground, air] : null, ground, air, path, arrow, label, sub }
}

function draftText(d: LifeDraft, moving: boolean): [string, string] {
  const what = typeLabel(d.kind, d.type)
  const h = `${Math.round(d.height)} m above ground${d.raised ? ', clear of the roofs' : d.limited ? ' (look higher to place it higher)' : ''}`
  const dist = d.dist >= 1000 ? `${(d.dist / 1000).toFixed(1)} km away` : `${Math.round(d.dist)} m away`
  const act = d.kind === 'aircraft' ? (d.aiming ? 'release to place' : `${moving ? 'click to move here' : 'click to place'} · drag to aim · scroll for height`) : `${moving ? 'click to move here' : 'click to place'} · scroll for height`
  return [`${what} · ${h}`, `${dist} · ${act}`]
}

export const LifeMarkers: FC = () => {
  const placed = useStore(s => s.project.placedLife)
  const placing = useStore(s => s.ui.placeLife)
  const movingId = useStore(s => s.ui.placeLifeId)
  const focus = useStore(s => s.ui.lifeFocus)
  const playing = useStore(s => s.ui.playing)
  const show = useStore(s => s.ui.showLifeMarkers ?? true)
  const [shapes, setShapes] = useState<Shape[]>([])

  const active = placing != null || (show && !playing && (placed?.length ?? 0) > 0) || focus != null
  useEffect(() => {
    if (!active) { setShapes([]); return }
    let raf = 0
    const tick = (): void => {
      raf = requestAnimationFrame(tick)
      const cam = (runtime.camera ?? runtime.rig) as Camera | null
      if (cam == null) return
      const out: Shape[] = []
      ;(placed ?? []).forEach((l, i) => {
        if (l.id === movingId && lifeDraft.cur != null) return // shown as the draft instead
        if (!show && focus !== l.id && placing == null) return
        out.push(shapeFor(cam, l, String(l.id), focus === l.id ? 'focus' : 'idle', `${i + 1}`, `${typeLabel(l.kind, l.type)} · ${Math.round(l.height)} m`))
      })
      const d = lifeDraft.cur
      if (placing != null && d != null) {
        const [a, b] = draftText(d, movingId != null)
        out.push(shapeFor(cam, d, 'draft', 'draft', a, b))
      }
      setShapes(out)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [active, placed, placing, movingId, focus, show])

  if (shapes.length === 0) return null
  const pts = (ps: Pt[]): string => ps.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')
  return (
    <div className="life-markers" aria-hidden>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        {shapes.map(s => (
          <g key={s.key} className={`lm ${s.state}`}>
            {s.path.map((p, i) => <polyline key={i} className="lm-path" points={pts(p)} />)}
            {s.arrow != null && <polyline className="lm-arrow" points={pts(s.arrow)} />}
            {s.stem != null && <line className="lm-stem" x1={s.stem[0].x} y1={s.stem[0].y} x2={s.stem[1].x} y2={s.stem[1].y} />}
          </g>
        ))}
      </svg>
      {shapes.map(s => (
        <div key={s.key} className={`lm-pins ${s.state}`}>
          {s.ground != null && <i className="lm-ground" style={{ left: `${s.ground.x}%`, top: `${s.ground.y}%` }} />}
          {s.air != null && (
            <div className="lm-tag" style={{ left: `${s.air.x}%`, top: `${s.air.y}%` }}>
              <i className="lm-dot" />
              <span className="lm-label"><b>{s.label}</b>{s.sub !== '' && <em>{s.sub}</em>}</span>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
