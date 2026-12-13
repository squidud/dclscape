// Outline of the last searched address/place (the OSM footprint Nominatim
// returns: building, parcel, park, district…). It is drawn as a screen-space
// SVG overlay projected from 3D every frame rather than as scene geometry, so
// it stays legible at any exposure, never feeds the lens glare, and is never
// baked into renders (exports read the canvas only).

import { useFrame } from '@react-three/fiber'
import { useRef, type FC } from 'react'
import { Raycaster, Vector3, type Camera } from 'three'

import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { geoToECEF } from '../lib/geo'
import { frameNdc } from './AnnotationLayer'

let svgEl: SVGSVGElement | null = null
const raycaster = new Raycaster()
raycaster.firstHitOnly = true
const _o = new Vector3(), _d = new Vector3(), _p = new Vector3(), _c = new Vector3()

interface Ground { key: string; h: (number | null)[]; centroid: number | null; next: number }
const MAX_PTS = 400

/** Inside the Canvas: projects the outline into the overlay SVG. */
export const SearchOutlineUpdater: FC = () => {
  const ground = useRef<Ground>({ key: '', h: [], centroid: null, next: 0 })
  useFrame(() => {
    const svg = svgEl
    if (svg == null) return
    const { project } = getState()
    const area = project.searchArea
    const cam = runtime.camera as Camera | null
    if (area == null || !project.showOutline || cam == null || runtime.exportMode) { svg.style.display = 'none'; return }
    svg.style.display = ''

    // flatten + decimate rings
    const pts: [number, number, number][] = [] // lon, lat, ring index
    const total = area.rings.reduce((n, r) => n + r.length, 0)
    const stride = Math.max(1, Math.ceil(total / MAX_PTS))
    area.rings.forEach((r, ri) => r.forEach((p, i) => { if (i % stride === 0 || i === r.length - 1) pts.push([p[0], p[1], ri]) }))

    // terrain heights: raycast straight down onto the tiles, a few per frame
    const g = ground.current
    const key = `${area.lon},${area.lat},${pts.length}`
    if (g.key !== key) { g.key = key; g.h = pts.map(() => null); g.centroid = null; g.next = 0 }
    const tiles = runtime.tiles
    if (tiles != null) {
      const cast = (lon: number, lat: number): number | null => {
        // along the true (geodetic) vertical
        geoToECEF(lon, lat, 9000, _o)
        geoToECEF(lon, lat, 0, _d)
        _d.sub(_o).normalize()
        raycaster.set(_o, _d)
        const hit = raycaster.intersectObject(tiles.group, true)[0]
        return hit != null ? 9000 - hit.distance : null
      }
      if (runtime.frameCounter % 20 === 0) g.centroid = cast(area.lon, area.lat) ?? g.centroid
      for (let n = 0; n < 6; n++) {
        const i = g.next % pts.length
        g.next++
        const h = cast(pts[i][0], pts[i][1])
        if (h != null) g.h[i] = h
      }
    }
    const known = g.h.filter((h): h is number => h != null).sort((a, b) => a - b)
    const median = known.length > 0 ? known[known.length >> 1] : null
    const base = median ?? g.centroid ?? project.values.tAlt ?? 0
    // A small footprint (a building, a lot) sits on one level so roofs and
    // trees under its corners don't skew it; big areas (parks, districts)
    // follow the terrain vertex by vertex.
    let ext = 0
    area.rings.forEach(r => r.forEach(p => { ext = Math.max(ext, Math.abs(p[0] - area.lon) * 111320 * Math.cos(area.lat * Math.PI / 180), Math.abs(p[1] - area.lat) * 111320) }))
    const follow = ext > 400

    const W = svg.clientWidth, H = svg.clientHeight
    cam.updateMatrixWorld()
    const toScreen = (lon: number, lat: number, alt: number): [number, number] | null => {
      geoToECEF(lon, lat, alt, _p)
      _c.copy(_p).applyMatrix4(cam.matrixWorldInverse)
      if (_c.z > -0.5) return null // behind the camera
      _p.project(cam)
      const [fx, fy] = frameNdc(_p.x, _p.y)
      return [(fx + 1) * 0.5 * W, (1 - fy) * 0.5 * H]
    }
    let d = ''
    let prevRing = -1, pen = false
    pts.forEach((p, i) => {
      const s = toScreen(p[0], p[1], (follow ? g.h[i] ?? base : base) + 1.5)
      if (p[2] !== prevRing) { if (pen) d += 'Z'; pen = false; prevRing = p[2] }
      if (s == null) { pen = false; return }
      d += `${pen ? 'L' : 'M'}${s[0].toFixed(1)},${s[1].toFixed(1)}`
      pen = true
    })
    if (pen) d += 'Z'
    const shape = svg.querySelector<SVGPathElement>('.so-shape')
    const glow = svg.querySelector<SVGPathElement>('.so-glow')
    shape?.setAttribute('d', d)
    glow?.setAttribute('d', d)

    // pin + label above the centroid
    const top = toScreen(area.lon, area.lat, base + 45)
    const foot = toScreen(area.lon, area.lat, base + 1)
    const pin = svg.querySelector<SVGGElement>('.so-pin')
    const stem = svg.querySelector<SVGLineElement>('.so-stem')
    if (pin != null && stem != null) {
      if (top != null && foot != null) {
        // keep the label on screen
        top[0] = Math.min(W - 70, Math.max(70, top[0]))
        top[1] = Math.min(H - 8, Math.max(34, top[1]))
        pin.setAttribute('transform', `translate(${top[0].toFixed(1)},${top[1].toFixed(1)})`)
        pin.style.display = ''
        stem.setAttribute('x1', top[0].toFixed(1)); stem.setAttribute('y1', top[1].toFixed(1))
        stem.setAttribute('x2', foot[0].toFixed(1)); stem.setAttribute('y2', foot[1].toFixed(1))
        stem.style.display = ''
      } else { pin.style.display = 'none'; stem.style.display = 'none' }
    }
  })
  return null
}

/** DOM overlay, placed over the canvas. */
export const SearchOutlineOverlay: FC = () => {
  const area = useStore(s => s.project.searchArea)
  const show = useStore(s => s.project.showOutline)
  if (area == null || !show) return null
  const label = area.name.length > 34 ? area.name.slice(0, 33) + '…' : area.name
  const w = Math.max(60, label.length * 6.4 + 22)
  return (
    <svg className="search-outline" ref={el => { svgEl = el }}>
      <path className="so-glow" />
      <path className="so-shape" />
      <line className="so-stem" />
      <g className="so-pin">
        <rect x={-w / 2} y={-26} width={w} height={20} rx={10} />
        <text x={0} y={-12.5} textAnchor="middle">{label}</text>
      </g>
    </svg>
  )
}
