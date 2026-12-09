// Labels, callouts, titles and building outlines anchored in the 3D scene.
//
// They are graphics, not scene objects: each frame every anchor is projected
// through the shot's camera and then through the same lens distortion the
// camera pass applies, and drawn with a 2D canvas. So they stay pinned to the
// building or place they mark as the camera moves (no motion tracking in
// post), stay crisp at any exposure, and never pick up lens glare, depth of
// field, grain or the codec.
//
// The same drawing code runs on the viewport overlay (what you see is what
// renders) and on every exported frame: burned into MP4 / 8-bit PNG / JPEG,
// or as a separate transparent PNG pass next to an image sequence (always so
// for EXR and log, whose pixels are scene data).

import { Raycaster, Vector3, type Camera } from 'three'
import { ecefToGeo, geoToECEF } from '../lib/geo'
import { overpass, type OsmWay } from '../sim/ground'

export type AnnotationStyle = 'callout' | 'pin' | 'title'

export interface Annotation {
  id: string
  kind: 'label' | 'box'
  text: string
  /** second line, smaller (optional) */
  sub: string
  style: AnnotationStyle
  /** anchor: the point marked (a box: the middle of its roof) */
  lon: number
  lat: number
  alt: number
  /** a building's box: footprint rectangle corners (lon, lat) and ground / roof heights (m) */
  box?: { corners: [number, number][]; base: number; top: number }
  /** shown from / until this time on the shot's timeline (s); null = from the start / to the end */
  t0: number | null
  t1: number | null
  hidden?: boolean
}

export interface LensWarp { distortion: number; mumps: number }

const _p = new Vector3(), _v = new Vector3()

/** output uv (0..1, y up) whose lens-distorted sample point is `s`: the inverse of CameraPass's distort() */
function undistort(sx: number, sy: number, aspect: number, w: LensWarp): [number, number] {
  if (w.distortion === 0 && w.mumps === 0) return [sx, sy]
  let ox = sx, oy = sy
  for (let i = 0; i < 8; i++) {
    const px = (ox - 0.5) * aspect, py = oy - 0.5
    const r2 = px * px + py * py
    const f = 1 + w.distortion * 0.12 * r2 - w.distortion * 0.03 * r2 * r2
    const qx = px * f, qy = py * f * (1 + w.mumps * 0.08 * px * px)
    const dx = qx / aspect + 0.5 - sx, dy = qy + 0.5 - sy
    ox -= dx; oy -= dy
    if (Math.abs(dx) + Math.abs(dy) < 1e-6) break
  }
  return [ox, oy]
}

/** pixel position of a geographic point in a w×h frame, or null if behind the camera */
export function projectGeo(lon: number, lat: number, alt: number, cam: Camera, w: number, h: number, warp: LensWarp): [number, number] | null {
  geoToECEF(lon, lat, alt, _p)
  _v.copy(_p).applyMatrix4(cam.matrixWorldInverse)
  if (_v.z > -0.5) return null
  _p.project(cam)
  const [ox, oy] = undistort(_p.x * 0.5 + 0.5, _p.y * 0.5 + 0.5, w / h, warp)
  return [ox * w, (1 - oy) * h]
}

/** 0..1: how visible an annotation is at time t (quarter-second fades at its ends) */
export function annotationFade(a: Annotation, t: number): number {
  if (a.hidden === true) return 0
  const F = 0.25
  let k = 1
  if (a.t0 != null) k = Math.min(k, Math.max(0, Math.min(1, (t - a.t0) / F + 1)))
  if (a.t1 != null) k = Math.min(k, Math.max(0, Math.min(1, (a.t1 - t) / F + 1)))
  return k
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

const FONT = 'Inter, "Helvetica Neue", Helvetica, Arial, sans-serif'

/** text block (main line + optional sub line) in a dark rounded box with its top-left corner at x, y */
function textBox(ctx: Ctx, x: number, y: number, a: Annotation, s: number, align: 'left' | 'center'): { w: number; h: number } {
  const big = s, small = s * 0.72, pad = s * 0.55, gap = s * 0.25
  ctx.font = `600 ${big}px ${FONT}`
  const w1 = ctx.measureText(a.text).width
  ctx.font = `400 ${small}px ${FONT}`
  const w2 = a.sub !== '' ? ctx.measureText(a.sub).width : 0
  const bw = Math.max(w1, w2) + pad * 2
  const bh = big + (a.sub !== '' ? gap + small : 0) + pad * 1.6
  const bx = align === 'center' ? x - bw / 2 : x
  ctx.fillStyle = 'rgba(12, 14, 18, 0.72)'
  roundRect(ctx, bx, y, bw, bh, s * 0.35)
  ctx.fill()
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.fillStyle = '#ffffff'
  ctx.font = `600 ${big}px ${FONT}`
  ctx.fillText(a.text, bx + pad, y + pad * 0.8)
  if (a.sub !== '') {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)'
    ctx.font = `400 ${small}px ${FONT}`
    ctx.fillText(a.sub, bx + pad, y + pad * 0.8 + big + gap)
  }
  return { w: bw, h: bh }
}

/** a world-straight segment, drawn in pieces so it bends with the lens and clips at the camera */
function geoLine(ctx: Ctx, a: [number, number, number], b: [number, number, number], cam: Camera, w: number, h: number, warp: LensWarp): void {
  const N = 10
  let pen = false
  for (let i = 0; i <= N; i++) {
    const t = i / N
    const s = projectGeo(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, cam, w, h, warp)
    if (s == null) { pen = false; continue }
    if (pen) ctx.lineTo(s[0], s[1])
    else { ctx.moveTo(s[0], s[1]); pen = true }
  }
}

/**
 * Draw the annotations visible at time `t` into a w×h frame seen through `cam`.
 * Sizes are fractions of the frame height, so the viewport and a 4K render match.
 */
export function drawAnnotations(ctx: Ctx, w: number, h: number, cam: Camera, warp: LensWarp, t: number, list: Annotation[], selected?: string | null): void {
  cam.updateMatrixWorld()
  const s = h * 0.024
  for (const a of list) {
    const k = annotationFade(a, t)
    if (k <= 0) continue
    ctx.save()
    ctx.globalAlpha = k
    if (a.box != null) {
      const { corners, base, top } = a.box
      ctx.lineJoin = 'round'
      ctx.beginPath()
      for (let i = 0; i < 4; i++) {
        const c0 = corners[i], c1 = corners[(i + 1) % 4]
        geoLine(ctx, [c0[0], c0[1], base], [c1[0], c1[1], base], cam, w, h, warp)
        geoLine(ctx, [c0[0], c0[1], top], [c1[0], c1[1], top], cam, w, h, warp)
        geoLine(ctx, [c0[0], c0[1], base], [c0[0], c0[1], top], cam, w, h, warp)
      }
      // a dark line under a light one: legible over sky and over bright walls
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
      ctx.lineWidth = Math.max(3, h * 0.005)
      ctx.stroke()
      ctx.strokeStyle = a.id === selected ? '#ffd43b' : 'rgba(255, 255, 255, 0.95)'
      ctx.lineWidth = Math.max(1.5, h * 0.0022)
      ctx.stroke()
    }
    const p = projectGeo(a.lon, a.lat, a.alt, cam, w, h, warp)
    if (p != null && a.text !== '') {
      const [x, y] = p
      if (a.style === 'title') {
        const big = h * 0.06
        ctx.textAlign = 'center'
        ctx.textBaseline = 'bottom'
        ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
        ctx.shadowBlur = big * 0.25
        ctx.fillStyle = '#ffffff'
        ctx.font = `700 ${big}px ${FONT}`
        ctx.fillText(a.text, x, y)
        if (a.sub !== '') {
          ctx.textBaseline = 'top'
          ctx.font = `400 ${big * 0.42}px ${FONT}`
          ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
          ctx.fillText(a.sub, x, y + big * 0.12)
        }
      } else if (a.style === 'pin') {
        const stem = h * 0.06
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'
        ctx.lineWidth = Math.max(1, h * 0.0018)
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - stem); ctx.stroke()
        const bh = s + (a.sub !== '' ? s * 0.25 + s * 0.72 : 0) + s * 0.88
        textBox(ctx, x, y - stem - bh, a, s, 'center')
      } else {
        // callout: a dot on the point, a leader up and to the side, the label at its end
        const ex = x + h * 0.045, ey = y - h * 0.08
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
        ctx.lineWidth = Math.max(2, h * 0.004)
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(ex, ey); ctx.lineTo(ex + h * 0.02, ey); ctx.stroke()
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)'
        ctx.lineWidth = Math.max(1, h * 0.0018)
        ctx.stroke()
        ctx.fillStyle = '#ffffff'
        ctx.beginPath(); ctx.arc(x, y, Math.max(2, h * 0.0045), 0, Math.PI * 2); ctx.fill()
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)'; ctx.lineWidth = Math.max(1, h * 0.0012); ctx.stroke()
        const bh = s + (a.sub !== '' ? s * 0.25 + s * 0.72 : 0) + s * 0.88
        textBox(ctx, ex + h * 0.02, ey - bh / 2, a, s, 'left')
      }
      if (a.id === selected && a.box == null) {
        ctx.strokeStyle = '#ffd43b'; ctx.lineWidth = Math.max(1, h * 0.002)
        ctx.beginPath(); ctx.arc(x, y, h * 0.012, 0, Math.PI * 2); ctx.stroke()
      }
    }
    ctx.restore()
  }
}

// --- building outlines -----------------------------------------------------------

const rc = new Raycaster()
rc.firstHitOnly = true
const _o = new Vector3(), _d = new Vector3()

/** height (m) of the first tile surface straight down at lon, lat, or null */
function surfaceAt(tiles: { group: import('three').Object3D }, lon: number, lat: number): number | null {
  geoToECEF(lon, lat, 9000, _o)
  geoToECEF(lon, lat, 0, _d)
  _d.sub(_o).normalize()
  rc.set(_o, _d)
  rc.far = 12000
  const hit = rc.intersectObject(tiles.group, true)[0]
  return hit != null ? ecefToGeo(hit.point).alt : null
}

type XY = [number, number]

function hull(pts: XY[]): XY[] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o: XY, a: XY, b: XY): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lo: XY[] = [], up: XY[] = []
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q) }
  for (const q of [...p].reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q) }
  return lo.slice(0, -1).concat(up.slice(0, -1))
}

/** smallest-area rectangle around the points (it lies along one hull edge) */
function minRect(pts: XY[]): XY[] {
  const hl = hull(pts)
  let best: { area: number; c: XY[] } | null = null
  for (let i = 0; i < hl.length; i++) {
    const a = hl[i], b = hl[(i + 1) % hl.length]
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0])
    const cs = Math.cos(ang), sn = Math.sin(ang)
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (const q of hl) {
      const u = q[0] * cs + q[1] * sn, v = -q[0] * sn + q[1] * cs
      x0 = Math.min(x0, u); x1 = Math.max(x1, u); y0 = Math.min(y0, v); y1 = Math.max(y1, v)
    }
    const area = (x1 - x0) * (y1 - y0)
    if (best == null || area < best.area) {
      const back = (u: number, v: number): XY => [u * cs - v * sn, u * sn + v * cs]
      best = { area, c: [back(x0, y0), back(x1, y0), back(x1, y1), back(x0, y1)] }
    }
  }
  return best?.c ?? []
}

function inPoly(x: number, y: number, poly: XY[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/**
 * The building at lon, lat: its OpenStreetMap footprint, fitted with the
 * tightest (rotated) rectangle, from the ground beside it to the top of its
 * roof as measured on the 3D tiles (OSM height tags only if the tiles give
 * nothing). Throws with a readable message if there is no building there.
 */
export async function buildingBoxAt(lon: number, lat: number, tiles: { group: import('three').Object3D } | null): Promise<Pick<Annotation, 'text' | 'sub' | 'lon' | 'lat' | 'alt' | 'box'>> {
  const q = `[out:json][timeout:20];(way(around:60,${lat.toFixed(6)},${lon.toFixed(6)})[building];relation(around:60,${lat.toFixed(6)},${lon.toFixed(6)})[building];);out tags geom;`
  const { elements } = await overpass(q)
  const mPerLon = 111320 * Math.cos(lat * Math.PI / 180), mPerLat = 110540
  const toXY = (g: { lon: number; lat: number }): XY => [(g.lon - lon) * mPerLon, (g.lat - lat) * mPerLat]
  const cands: { poly: XY[]; tags: Record<string, string> }[] = []
  for (const e of elements) {
    if (e.type === 'way' && (e as OsmWay).geometry?.length > 2) cands.push({ poly: (e as OsmWay).geometry.map(toXY), tags: e.tags ?? {} })
    if (e.type === 'relation') {
      const outer = (e.members ?? []).filter(m => m.role === 'outer' && m.geometry != null).flatMap(m => (m.geometry ?? []).filter((g): g is { lat: number; lon: number } => g != null))
      if (outer.length > 2) cands.push({ poly: outer.map(toXY), tags: e.tags ?? {} })
    }
  }
  if (cands.length === 0) throw new Error('No building footprint here on OpenStreetMap.')
  const area = (p: XY[]): number => Math.abs(p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + a[0] * b[1] - b[0] * a[1] }, 0)) / 2
  // the footprint the click is inside (the smallest, if parts nest); else the nearest
  const inside = cands.filter(c => inPoly(0, 0, c.poly)).sort((a, b) => area(a.poly) - area(b.poly))
  // a click on a wall lands on (or just outside) the footprint's edge: take the nearest edge then
  const edgeDist = (poly: XY[]): number => {
    let d = Infinity
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length]
      const ex = bx - ax, ey = by - ay, L = ex * ex + ey * ey
      const t = L > 0 ? Math.max(0, Math.min(1, -(ax * ex + ay * ey) / L)) : 0
      d = Math.min(d, Math.hypot(ax + ex * t, ay + ey * t))
    }
    return d
  }
  const pick = inside[0] ?? cands.map(c => ({ c, d: edgeDist(c.poly) })).sort((a, b) => a.d - b.d)[0].c
  const rect = minRect(pick.poly)
  if (rect.length !== 4) throw new Error('Could not fit a box to that footprint.')
  const toGeo = (p: XY): [number, number] => [lon + p[0] / mPerLon, lat + p[1] / mPerLat]
  const cx = rect.reduce((s, p) => s + p[0], 0) / 4, cy = rect.reduce((s, p) => s + p[1], 0) / 4

  // roof: the highest tile surface inside the footprint; ground: the lower
  // readings just outside it (streets beside the building)
  let top: number | null = null
  const ground: number[] = []
  if (tiles != null) {
    for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) {
      const u = i / 6, v = j / 6
      const x = rect[0][0] + (rect[1][0] - rect[0][0]) * u + (rect[3][0] - rect[0][0]) * v
      const y = rect[0][1] + (rect[1][1] - rect[0][1]) * u + (rect[3][1] - rect[0][1]) * v
      if (!inPoly(x, y, pick.poly)) continue
      const g = toGeo([x, y])
      const hgt = surfaceAt(tiles, g[0], g[1])
      if (hgt != null) top = Math.max(top ?? -Infinity, hgt)
    }
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2
      // just past the rectangle in this direction
      let r = 0
      for (const p of rect) r = Math.max(r, Math.hypot(p[0] - cx, p[1] - cy))
      const g = toGeo([cx + Math.cos(a) * (r + 8), cy + Math.sin(a) * (r + 8)])
      const hgt = surfaceAt(tiles, g[0], g[1])
      if (hgt != null) ground.push(hgt)
    }
  }
  ground.sort((a, b) => a - b)
  let base = ground.length > 0 ? ground[Math.floor(ground.length * 0.25)] : null
  const tagH = Number.parseFloat(pick.tags.height ?? '') || (Number.parseFloat(pick.tags['building:levels'] ?? '') * 3.2) || null
  if (base == null) base = 0
  if (top == null || top <= base + 2) top = base + (tagH ?? 20)
  const name = pick.tags.name ?? (pick.tags['addr:housenumber'] != null && pick.tags['addr:street'] != null ? `${pick.tags['addr:housenumber']} ${pick.tags['addr:street']}` : 'Building')
  const c = toGeo([cx, cy])
  return {
    text: name,
    sub: `${Math.round(top - base)} m`,
    lon: c[0], lat: c[1], alt: top,
    box: { corners: rect.map(toGeo), base, top },
  }
}
