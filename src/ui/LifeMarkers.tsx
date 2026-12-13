// On-screen markers for hand-placed flocks and aircraft, and the live preview
// while placing one. Drawn over the view (DOM/SVG), never into the render or
// an export.
//
// A placed item's marker follows where it actually is at the playhead (the
// flock's centre, the aircraft along its track), and says so when it is hidden
// behind terrain or too small to see from here. The spot it was placed at is
// drawn too: a ground dot and dashed stem, the loop the flock circles, or the
// aircraft's track with its direction.

import { fmtDistance, fmtHeight } from '../state/settings'
import { useEffect, useState, type FC } from 'react'
import { MountainSnow } from 'lucide-react'
import { Raycaster, Vector3, type Camera, type PerspectiveCamera } from 'three'
import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { geoToECEF, offsetGeo } from '../lib/geo'
import { integratedTime } from '../lib/timeline'
import { PLACED_SPAN, SPECIES, placedAircraft, placedFlock, placedFlockLoop, type BirdPose, type PlacedLife } from '../sim/traffic'
import { FLOCK_RADIUS, lifeDraft, typeLabel, type LifeDraft } from './lifePlacement'
import { frameNdc } from '../render/AnnotationLayer'

interface Pt { x: number; y: number }
interface Shape {
  key: string
  state: 'idle' | 'focus' | 'draft'
  stem: [Pt, Pt] | null
  ground: Pt | null
  /** where the label sits: the item's current position (or its spot) */
  air: Pt | null
  /** aircraft: the spot it passes over (hollow ring) */
  spot: Pt | null
  path: Pt[][]
  arrow: Pt[] | null
  label: string
  sub: string
  /** hidden behind terrain or too small: the marker is drawn faint */
  faint: boolean
  /** a ridge or building sits between the camera and the item */
  hidden: boolean
}

const _v = new Vector3()
function project(cam: Camera, lon: number, lat: number, alt: number): Pt | null {
  geoToECEF(lon, lat, alt, _v).project(cam)
  if (!(_v.z > -1 && _v.z < 1) || Math.abs(_v.x) > 4 || Math.abs(_v.y) > 4) return null
  const [fx, fy] = frameNdc(_v.x, _v.y)
  return { x: (fx * 0.5 + 0.5) * 100, y: (0.5 - fy * 0.5) * 100 }
}
const inFrame = (p: Pt | null): p is Pt => p != null && p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100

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

type Item = Pick<PlacedLife, 'kind' | 'type' | 'lon' | 'lat' | 'groundAlt' | 'height' | 'heading'> & Partial<Pick<PlacedLife, 'id'>>

function ring(cam: Camera, it: Item, rx: number, ry: number): Pt[][] {
  const top = it.groundAlt + it.height
  const pts: [number, number, number][] = []
  for (let k = 0; k <= 40; k++) {
    const a = (k / 40) * Math.PI * 2
    const g = offsetGeo(it.lon, it.lat, Math.sin(a) * rx, Math.cos(a) * ry)
    pts.push([g.lon, g.lat, top])
  }
  return polyline(cam, pts)
}

function track(cam: Camera, it: Item, reach: number): { path: Pt[][]; arrow: Pt[] | null } {
  const top = it.groundAlt + it.height
  const h = it.heading * Math.PI / 180
  const along = (s: number, side = 0): [number, number, number] => {
    const g = offsetGeo(it.lon, it.lat, s * Math.sin(h) + side * Math.cos(h), s * Math.cos(h) - side * Math.sin(h))
    return [g.lon, g.lat, top]
  }
  const span = Math.max(1500, it.height * 6, reach + 400)
  const pts: [number, number, number][] = []
  for (let k = -24; k <= 24; k++) pts.push(along((k / 24) * span))
  // chevron just past the spot, pointing the way it flies
  const base = Math.max(1500, it.height * 6)
  const s0 = base * 0.12, len = base * 0.06
  const tip = project(cam, ...along(s0 + len)), l = project(cam, ...along(s0, -len * 0.7)), r = project(cam, ...along(s0, len * 0.7))
  return { path: polyline(cam, pts), arrow: tip != null && l != null && r != null ? [l, tip, r] : null }
}

// line-of-sight test against the tiles, cached per item for a few frames
const _rc = new Raycaster()
_rc.firstHitOnly = true
const sight = new Map<string, { at: number; hidden: boolean }>()
function hiddenFrom(cam: Camera, key: string, target: Vector3): boolean {
  const now = performance.now()
  const c = sight.get(key)
  if (c != null && now - c.at < 300) return c.hidden
  let hidden = false
  if (runtime.tiles != null) {
    const d = target.distanceTo(cam.position)
    _rc.set(cam.position, target.clone().sub(cam.position).normalize())
    _rc.far = d
    const hit = _rc.intersectObject(runtime.tiles.group, true)[0]
    hidden = hit != null && hit.distance < d - 4
  }
  sight.set(key, { at: now, hidden })
  return hidden
}

/** Apparent size (px on the rendered image) of something `span` m across at `dist`. */
function pixels(cam: Camera, span: number, dist: number): number {
  const fov = (cam as PerspectiveCamera).fov ?? 50
  const H = runtime.composer?.inputBuffer?.height ?? 1080
  return (span / Math.max(1, dist)) * H / (2 * Math.tan(fov * Math.PI / 360))
}

function fmtT(t: number): string {
  const m = Math.floor(t / 60), s = t - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

const _pose: BirdPose[] = []
function placedShape(cam: Camera, l: PlacedLife, n: number, state: Shape['state'], simT: number, toSim: (t: number) => number): Shape {
  const top = l.groundAlt + l.height
  const ground = project(cam, l.lon, l.lat, l.groundAlt)
  const spotAir = project(cam, l.lon, l.lat, top)
  const name = `${typeLabel(l.kind, l.type)} · ${fmtHeight(l.height)}`
  const notes: string[] = []
  let air: Pt | null = spotAir, spot: Pt | null = null, path: Pt[][] = [], arrow: Pt[] | null = null
  let now = geoToECEF(l.lon, l.lat, top, new Vector3())
  let span = 1

  if (l.kind === 'birds') {
    // the flock's real centre right now (placedFlock in metres around the spot)
    _pose.length = 0
    placedFlock(l, 0, 0, l.height, simT, _pose)
    let x = 0, y = 0, z = 0
    for (const b of _pose) { x += b.x; y += b.y; z += b.z }
    const k = Math.max(1, _pose.length)
    const g = offsetGeo(l.lon, l.lat, x / k, y / k)
    now = geoToECEF(g.lon, g.lat, l.groundAlt + z / k, new Vector3())
    air = project(cam, g.lon, g.lat, l.groundAlt + z / k) ?? spotAir
    const loop = placedFlockLoop(l)
    path = ring(cam, l, loop.rx, loop.ry)
    span = SPECIES.find(s => s.id === l.type)?.span ?? 1
  } else {
    const a = placedAircraft({ ...l, t0: toSim(l.t0) }, simT)
    const g = offsetGeo(l.lon, l.lat, a.x, a.y)
    now = geoToECEF(g.lon, g.lat, a.alt, new Vector3())
    const cur = project(cam, g.lon, g.lat, a.alt)
    const tr = track(cam, l, Math.hypot(a.x, a.y))
    path = tr.path; arrow = tr.arrow
    span = PLACED_SPAN[a.kind]
    spot = spotAir
    if (inFrame(cur)) air = cur
    else notes.push(`out of view now · overhead here at ${fmtT(l.t0)}`)
  }

  const dist = now.distanceTo(cam.position)
  const hidden = hiddenFrom(cam, String(l.id), now)
  const px = pixels(cam, span, dist)
  if (!hidden && px < 4 && notes.length === 0) notes.push(`tiny from here (≈${Math.max(1, Math.round(px))} px)`)
  return { key: String(l.id), state, stem: ground != null && spotAir != null ? [ground, spotAir] : null, ground, air, spot, path, arrow, label: `${n}`, sub: [name, ...notes].join(' · '), faint: hidden || px < 4, hidden }
}

function draftShape(cam: Camera, d: LifeDraft, moving: boolean): Shape {
  const top = d.groundAlt + d.height
  const ground = project(cam, d.lon, d.lat, d.groundAlt)
  const air = project(cam, d.lon, d.lat, top)
  let path: Pt[][] = [], arrow: Pt[] | null = null
  if (d.kind === 'birds') path = ring(cam, d, FLOCK_RADIUS, FLOCK_RADIUS * 0.6)
  else ({ path, arrow } = track(cam, d, 0))
  const what = typeLabel(d.kind, d.type)
  const h = `${fmtHeight(d.height)} above ground${d.raised ? ', clear of the roofs' : d.limited ? ' (look higher to place it higher)' : ''}`
  const dist = `${fmtDistance(d.dist)} away`
  const act = d.kind === 'aircraft' ? (d.aiming ? 'release to place' : `${moving ? 'click to move here' : 'click to place'} · drag to aim · scroll for height`) : `${moving ? 'click to move here' : 'click to place'} · scroll for height`
  return { key: 'draft', state: 'draft', stem: ground != null && air != null ? [ground, air] : null, ground, air, spot: null, path, arrow, label: `${what} · ${h}`, sub: `${dist} · ${act}`, faint: false, hidden: false }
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
      const { project: p, ui } = getState()
      const speed = runtime.values.airSpeed ?? 1
      const toSim = (t: number): number => integratedTime(p.tracks, 'airSpeed', t, speed)
      const simT = toSim(ui.time)
      const out: Shape[] = []
      ;(placed ?? []).forEach((l, i) => {
        if (l.id === movingId && lifeDraft.cur != null) return // shown as the draft instead
        if (!show && focus !== l.id && placing == null) return
        out.push(placedShape(cam, l, i + 1, focus === l.id ? 'focus' : 'idle', simT, toSim))
      })
      const d = lifeDraft.cur
      if (placing != null && d != null) out.push(draftShape(cam, d, movingId != null))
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
          <g key={s.key} className={`lm ${s.state}${s.faint ? ' faint' : ''}`}>
            {s.path.map((p, i) => <polyline key={i} className="lm-path" points={pts(p)} />)}
            {s.arrow != null && <polyline className="lm-arrow" points={pts(s.arrow)} />}
            {s.stem != null && <line className="lm-stem" x1={s.stem[0].x} y1={s.stem[0].y} x2={s.stem[1].x} y2={s.stem[1].y} />}
          </g>
        ))}
      </svg>
      {shapes.map(s => (
        <div key={s.key} className={`lm-pins ${s.state}${s.faint ? ' faint' : ''}`}>
          {s.ground != null && <i className="lm-ground" style={{ left: `${s.ground.x}%`, top: `${s.ground.y}%` }} />}
          {s.spot != null && <i className="lm-spot" style={{ left: `${s.spot.x}%`, top: `${s.spot.y}%` }} />}
          {s.air != null && (
            <div className="lm-tag" style={{ left: `${s.air.x}%`, top: `${s.air.y}%` }}>
              <i className="lm-dot" />
              <span className="lm-label"><b>{s.label}</b>{s.sub !== '' && <em>{s.sub}</em>}{s.hidden && <MountainSnow className="lm-hidden" size={12} strokeWidth={2} />}</span>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
