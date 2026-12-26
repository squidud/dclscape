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

import { Raycaster, Vector3, type BufferGeometry, type Camera, type Matrix4, type Mesh, type Object3D } from 'three'
import { ecefToGeo, geoToECEF } from '../lib/geo'
import { overpass, type OsmEl, type OsmWay } from '../sim/ground'
import { hashedName, readStored, storedNames, writeStored } from '../lib/osmStore'
import { joinRings, type LonLat } from '../lib/rings'

/** fade: opacity. draw: lines draw themselves, then the text wipes in. rise: the text slides up into place. pop: grows from its point. */
export type AnnotationAnim = 'fade' | 'draw' | 'rise' | 'pop'

/**
 * callout: dot, leader and boxed text. pin: stem up to a box. title: large text over the point.
 * tag: dot and unboxed text beside it. bracket: corner brackets round the point, text beside.
 * data: leader into an underline, text above it and the second line below (editorial).
 * mappin: a map pin marker on the point, boxed text beside it.
 */
export type AnnotationStyle = 'callout' | 'pin' | 'title' | 'tag' | 'bracket' | 'data' | 'mappin'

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
  box?: {
    corners: [number, number][]; base: number; top: number
    /** the OpenStreetMap footprint (lon, lat), for the wireframe capture */
    footprint?: [number, number][]
    /** the building's own 3D-tile mesh edges (see captureWire) */
    wire?: Wire
  }
  /** a building: draw its box, or the edges of its 3D model */
  outline?: 'box' | 'wire' | 'simple'
  /** wireframe: only edges whose faces meet at more than this angle (degrees) */
  wireAngle?: number
  /** hidden where something in the scene is in front of it, as if drawn into the space */
  occlude?: boolean
  /** how the outline is drawn (unset fields: the project's default, then OUTLINE_LOOK) */
  look?: Partial<OutlineLook>
  /** shown from / until this time on the shot's timeline (s); null = from the start / to the end */
  t0: number | null
  t1: number | null
  /** length of the way in / out at t0 / t1 (s): 0 cuts (default 0.25) */
  fade?: number
  /** how it comes in, and goes out the same way in reverse (default fade) */
  anim?: AnnotationAnim
  /** text size, x the default */
  textSize?: number
  /** label text colour (#rrggbb, default white) and box colour (#rrggbb, default near-black) */
  textColor?: string
  boxColor?: string
  /** where the text sits relative to its usual place, in frame heights (x right, y up) */
  offset?: [number, number]
  hidden?: boolean
}

/** one-click looks for a label (style, size, colours) */
export const LABEL_PRESETS: { id: string; name: string; hint: string; look: Partial<Annotation> }[] = [
  { id: 'clean', name: 'Clean', hint: 'Dot, leader and a dark box', look: { style: 'callout', textSize: 1, textColor: undefined, boxColor: undefined } },
  { id: 'minimal', name: 'Minimal', hint: 'A dot and plain text beside it', look: { style: 'tag', textSize: 1, textColor: undefined, boxColor: undefined } },
  { id: 'editorial', name: 'Editorial', hint: 'Leader into an underline, the second line below it', look: { style: 'data', textSize: 1.1, textColor: undefined, boxColor: undefined } },
  { id: 'target', name: 'Target', hint: 'Corner brackets round the point, in yellow', look: { style: 'bracket', textSize: 1, textColor: '#ffd43b', boxColor: undefined } },
  { id: 'map', name: 'Map pin', hint: 'A red map pin with a white box', look: { style: 'mappin', textSize: 1, textColor: '#15171c', boxColor: '#ffffff' } },
  { id: 'headline', name: 'Headline', hint: 'Large title over the place', look: { style: 'title', textSize: 1, textColor: undefined, boxColor: undefined } },
]

/** the lens model of CameraPass: distortion, mumps, and the overscan the scene was rendered with (lensFill, default 1) */
export interface LensWarp { distortion: number; mumps: number; fill?: number }

/** an outline's appearance */
export interface OutlineLook {
  /** line colour (#rrggbb) */
  color: string
  /** line width, x the default */
  width: number
  opacity: number
  /** a dark line under the colour, for contrast on bright skies and roofs */
  under: boolean
  dash: 'solid' | 'dashed' | 'dotted'
  /** soft light around the line, 0-1 */
  glow: number
  /** box faces tinted with the colour, 0-1 opacity */
  fill: number
}
export const OUTLINE_LOOK: OutlineLook = { color: '#ffffff', width: 1, opacity: 1, under: true, dash: 'solid', glow: 0, fill: 0 }
export const outlineLook = (a: Annotation, project?: Partial<OutlineLook>): OutlineLook => ({ ...OUTLINE_LOOK, ...project, ...a.look })

/**
 * Edges of a building's 3D-tile mesh, in metres east / north / up of `origin`
 * (lon, lat, alt): 7 numbers per edge, x0 y0 z0 x1 y1 z1 and the angle
 * (degrees) between the two faces that meet there.
 */
export interface Wire { origin: [number, number, number]; seg: number[] }

/**
 * Main edges of a captured building model: every real edge of the building (its
 * corners, roof edges, setbacks, roof structures and the ground outline) and none of
 * the lines a mesh has across its faces (floor bands, seams, noise). From the model
 * a height map is built (the building's height over each square metre); a sharp edge
 * is kept only where the building's shape really changes there: a vertical one where
 * the wall turns (a corner), any other where the building is solid on one side below
 * it and not above (a roof or setback edge, a ridge). A line across a flat face has
 * the same shape on both sides and is dropped. Pieces of one straight edge are joined.
 * (It used to draw each tier's convex hull: concave corners and inner edges went
 * missing, and an L-shaped building was drawn filled in; user, 2026-12-13.)
 * Segments (x0, y0, z0, x1, y1, z1) in the wire's frame (east, north, up from the
 * base). Cached per wire.
 */
const outlineCache = new WeakMap<Wire, number[]>()
export function outlineWire(wire: Wire): number[] {
  const hit = outlineCache.get(wire)
  if (hit != null) return hit
  const out = mainEdges(wire.seg)
  outlineCache.set(wire, out)
  return out
}

type Seg = [number, number, number, number, number, number]

function mainEdges(sg: number[]): number[] {
  const n = Math.floor(sg.length / 7)
  if (n < 8) return []
  // height map, 1 m cells: the highest edge point over each cell
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i < n * 7; i += 7) {
    minX = Math.min(minX, sg[i], sg[i + 3]); maxX = Math.max(maxX, sg[i], sg[i + 3])
    minY = Math.min(minY, sg[i + 1], sg[i + 4]); maxY = Math.max(maxY, sg[i + 1], sg[i + 4])
  }
  const x0 = minX - 6, y0 = minY - 6
  const NX = Math.ceil(maxX + 6 - x0) + 1, NY = Math.ceil(maxY + 6 - y0) + 1
  if (NX * NY > 4e6) return []
  const T = new Float32Array(NX * NY).fill(-1)
  for (let i = 0; i < n * 7; i += 7) {
    const dx = sg[i + 3] - sg[i], dy = sg[i + 4] - sg[i + 1], dz = sg[i + 5] - sg[i + 2]
    const k = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / 0.5))
    for (let j = 0; j <= k; j++) {
      const t = j / k
      const cx = Math.floor(sg[i] + dx * t - x0), cy = Math.floor(sg[i + 1] + dy * t - y0)
      if (cx < 0 || cy < 0 || cx >= NX || cy >= NY) continue
      const c = cy * NX + cx, z = sg[i + 2] + dz * t
      if (z > T[c]) T[c] = z
    }
  }
  // cells with no edge point (the inside of a roof): a roof is bounded by its edges on all
  // four sides, so they take the lowest of the nearest heights looking along +x, -x, +y, -y;
  // outside, some direction finds nothing and the cell is ground
  const Hm = T.slice()
  for (let cy = 0; cy < NY; cy++) {
    for (let cx = 0; cx < NX; cx++) {
      if (T[cy * NX + cx] >= 0) continue
      let h = Infinity
      for (const [ddx, ddy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        let X = cx + ddx, Y = cy + ddy
        while (X >= 0 && Y >= 0 && X < NX && Y < NY && T[Y * NX + X] < 0) { X += ddx; Y += ddy }
        if (X < 0 || Y < 0 || X >= NX || Y >= NY) { h = 0; break }
        h = Math.min(h, T[Y * NX + X])
      }
      Hm[cy * NX + cx] = h
    }
  }
  const inside = (x: number, y: number, z: number): boolean => {
    const cx = Math.floor(x - x0), cy = Math.floor(y - y0)
    if (cx < 0 || cy < 0 || cx >= NX || cy >= NY) return false
    return z > 0.5 && z < Hm[cy * NX + cx]
  }
  // the sharp edges where the shape changes
  const r = 2.5, d = 3
  const keep: Seg[] = []
  for (let i = 0; i < n * 7; i += 7) {
    if (sg[i + 6] < 30) continue
    const ax = sg[i], ay = sg[i + 1], az = sg[i + 2]
    const dx = sg[i + 3] - ax, dy = sg[i + 4] - ay, dz = sg[i + 5] - az
    const L = Math.hypot(dx, dy, dz), h = Math.hypot(dx, dy)
    if (L < 0.3) continue
    let good = 0
    for (const t of [0.25, 0.5, 0.75]) {
      const x = ax + dx * t, y = ay + dy * t, z = az + dz * t
      if (Math.abs(dz) / L > 0.8) {
        // vertical: a corner, where the wall turns (1 or 3 of the 4 quadrants solid, or 2 across)
        const q = [inside(x + r, y + r, z), inside(x - r, y + r, z), inside(x - r, y - r, z), inside(x + r, y - r, z)]
        const c = q.filter(Boolean).length
        if (c === 1 || c === 3 || (c === 2 && q[0] === q[2])) good++
      } else {
        // across: solid on one side below the edge and not above it (or the other way)
        const nx = -dy / h, ny = dx / h
        let ch = false
        for (const s of [1, -1]) {
          const px = x + nx * r * s, py = y + ny * r * s
          if (inside(px, py, z - d) !== inside(px, py, z + d)) ch = true
        }
        if (ch) good++
      }
    }
    if (good >= 2) keep.push([ax, ay, az, ax + dx, ay + dy, az + dz])
  }
  // (a corner is often found in pieces: the mesh is smooth over a few metres of it)
  const lines = mergeSegs(keep, 2, 6)
  // verticals that stop just above the ground (the model meets the street there) reach it
  for (const l of lines) {
    const lo = l[2] < l[5] ? 2 : 5
    if (Math.abs(l[5] - l[2]) > 0.8 * Math.hypot(l[3] - l[0], l[4] - l[1], l[5] - l[2]) && l[lo] < 15) l[lo] = 0
  }
  // the ground outline: where the height map rises above 3 m
  const ground: Seg[] = []
  for (let cy = 0; cy < NY; cy++) {
    for (let cx = 0; cx < NX; cx++) {
      const inn = Hm[cy * NX + cx] > 3
      if (cx + 1 < NX && inn !== (Hm[cy * NX + cx + 1] > 3)) ground.push([x0 + cx + 1, y0 + cy, 0, x0 + cx + 1, y0 + cy + 1, 0])
      if (cy + 1 < NY && inn !== (Hm[(cy + 1) * NX + cx] > 3)) ground.push([x0 + cx, y0 + cy + 1, 0, x0 + cx + 1, y0 + cy + 1, 0])
    }
  }
  const outl: number[] = []
  for (const l of [...lines, ...mergeSegs(ground, 2)]) outl.push(...l)
  return outl
}

/** joins pieces of one straight edge (same direction within 5 degrees, within 0.6 m of the
 * line, gaps up to `gap` m); drops lines shorter than `minLen` */
function mergeSegs(segs: Seg[], minLen: number, gap = 2): Seg[] {
  const len = (e: Seg): number => Math.hypot(e[3] - e[0], e[4] - e[1], e[5] - e[2])
  const list = segs.map(e => ({ e, L: len(e), used: false })).sort((a, b) => b.L - a.L)
  const out: Seg[] = []
  for (const a of list) {
    if (a.used) continue
    a.used = true
    let p = [a.e[0], a.e[1], a.e[2]], q = [a.e[3], a.e[4], a.e[5]]
    let changed = true
    while (changed) {
      changed = false
      const L = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2])
      if (L < 1e-6) break
      const u = [(q[0] - p[0]) / L, (q[1] - p[1]) / L, (q[2] - p[2]) / L]
      let lo = 0, hi = L
      for (const b of list) {
        if (b.used || b.L < 1e-6) continue
        const v = [(b.e[3] - b.e[0]) / b.L, (b.e[4] - b.e[1]) / b.L, (b.e[5] - b.e[2]) / b.L]
        if (Math.abs(u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) < 0.996) continue
        let ok = true, t0 = Infinity, t1 = -Infinity
        for (const o of [0, 3]) {
          const wx = b.e[o] - p[0], wy = b.e[o + 1] - p[1], wz = b.e[o + 2] - p[2]
          const t = wx * u[0] + wy * u[1] + wz * u[2]
          if (wx * wx + wy * wy + wz * wz - t * t > 0.36) { ok = false; break }
          t0 = Math.min(t0, t); t1 = Math.max(t1, t)
        }
        if (!ok || t0 > hi + gap || t1 < lo - gap) continue
        b.used = true
        changed = true
        lo = Math.min(lo, t0); hi = Math.max(hi, t1)
      }
      if (changed) {
        const np = [p[0] + u[0] * lo, p[1] + u[1] * lo, p[2] + u[2] * lo]
        q = [p[0] + u[0] * hi, p[1] + u[1] * hi, p[2] + u[2] * hi]
        p = np
      }
    }
    if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) >= minLen) out.push([p[0], p[1], p[2], q[0], q[1], q[2]])
  }
  return out
}

/**
 * Distance (m, along the view axis) to what the scene drew at each pixel of
 * the last frame, at reduced resolution: RGBA floats, row 0 at the bottom;
 * the red channel holds it (1e9 for sky). From runtime.readDepth.
 */
export interface DepthMap {
  w: number; h: number; z: Float32Array; near: number
  /** the camera it was drawn from, when that is an earlier frame's */
  from?: { view: Matrix4; projection: Matrix4 }
}

/** what one projected point needs for drawing and the depth test */
interface Proj { x: number; y: number; u: number; v: number; z: number }

const _p = new Vector3(), _v = new Vector3()

/** where the camera pass samples the rendered scene for output uv (0..1, y up): CameraPass's distort() */
export function lensSample(u: number, v: number, aspect: number, w: LensWarp): [number, number] {
  const px = (u - 0.5) * aspect, py = v - 0.5
  const r2 = px * px + py * py
  const f = 1 + w.distortion * 0.12 * r2 - w.distortion * 0.03 * r2 * r2
  const fill = w.fill ?? 1
  return [px * f / aspect / fill + 0.5, py * f * (1 + w.mumps * 0.08 * px * px) / fill + 0.5]
}

/** output uv (0..1, y up) whose lens-distorted sample point is `s`: the inverse of CameraPass's distort() */
export function undistort(sx: number, sy: number, aspect: number, w: LensWarp): [number, number] {
  const fill = w.fill ?? 1
  if (w.distortion === 0 && w.mumps === 0) return [(sx - 0.5) * fill + 0.5, (sy - 0.5) * fill + 0.5]
  let ox = sx, oy = sy
  for (let i = 0; i < 8; i++) {
    const [qx, qy] = lensSample(ox, oy, aspect, w)
    const dx = qx - sx, dy = qy - sy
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

const _q = new Vector3()
/** project an ECEF point: pixel position after the lens, and the undistorted uv + view depth for the depth test */
function projectEcef(P: Vector3, cam: Camera, w: number, h: number, warp: LensWarp, out: Proj): boolean {
  _v.copy(P).applyMatrix4(cam.matrixWorldInverse)
  if (_v.z > -0.5) return false
  out.z = -_v.z
  _q.copy(P).project(cam)
  out.u = _q.x * 0.5 + 0.5; out.v = _q.y * 0.5 + 0.5
  const [ox, oy] = undistort(out.u, out.v, w / h, warp)
  out.x = ox * w; out.y = (1 - oy) * h
  return true
}

/** the same as `seen` for a point P, from where the map was drawn */
function seenFrom(d: DepthMap, P: Vector3, p: Proj): boolean {
  if (d.from == null) return seen(d, p.u, p.v, p.z)
  const z = -_v.copy(P).applyMatrix4(d.from.view).z
  if (z < 0.5) return true
  _v.applyMatrix4(d.from.projection)
  return seen(d, _v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, z)
}

/** false where the scene drew something nearer than depth z at uv (lenient: the farthest of the 4 nearest samples) */
function seen(d: DepthMap, u: number, v: number, z: number): boolean {
  if (u < 0 || u > 1 || v < 0 || v > 1) return true
  const fx = u * d.w - 0.5, fy = v * d.h - 0.5
  const x0 = Math.max(0, Math.min(d.w - 1, Math.floor(fx))), y0 = Math.max(0, Math.min(d.h - 1, Math.floor(fy)))
  const x1 = Math.min(d.w - 1, x0 + 1), y1 = Math.min(d.h - 1, y0 + 1)
  const m = Math.max(d.z[(y0 * d.w + x0) * 4], d.z[(y0 * d.w + x1) * 4], d.z[(y1 * d.w + x0) * 4], d.z[(y1 * d.w + x1) * 4])
  // depth-buffer precision falls with distance squared; the rest covers lines lying on a surface
  const tol = 1 + z * 0.003 + 1.2e-7 * z * z / Math.max(0.01, d.near)
  return m >= z - tol
}

const _a = new Vector3(), _b = new Vector3(), _m = new Vector3()
const _pa: Proj = { x: 0, y: 0, u: 0, v: 0, z: 0 }, _pb: Proj = { x: 0, y: 0, u: 0, v: 0, z: 0 }, _pm: Proj = { x: 0, y: 0, u: 0, v: 0, z: 0 }

/**
 * Add the ECEF segment a-b to the current path: in pieces, so it bends with
 * the lens, stops at the camera, and (given a depth map) has gaps where the
 * scene is in front of it.
 */
function ecefLine(ctx: Ctx, a: Vector3, b: Vector3, cam: Camera, w: number, h: number, warp: LensWarp, depth: DepthMap | null, minN: number): void {
  let n = minN
  if (anim.line < 1) b.sub(a).multiplyScalar(anim.line).add(a)
  const okA = projectEcef(a, cam, w, h, warp, _pa), okB = projectEcef(b, cam, w, h, warp, _pb)
  if (okA && okB) {
    const px = Math.hypot(_pb.x - _pa.x, _pb.y - _pa.y)
    n = Math.max(minN, Math.min(400, Math.ceil(depth != null ? px / 3 : px / 60)))
  } else n = Math.max(minN, 10)
  let pen = false
  for (let i = 0; i <= n; i++) {
    const t = i / n
    _m.copy(a).lerp(b, t)
    const ok = projectEcef(_m, cam, w, h, warp, _pm) && (depth == null || seenFrom(depth, _m, _pm))
    if (!ok) { pen = false; continue }
    if (pen) ctx.lineTo(_pm.x, _pm.y)
    else { ctx.moveTo(_pm.x, _pm.y); pen = true }
  }
}

/** a dark line under a light one: legible over sky and over bright walls */
function strokeTwice(ctx: Ctx, h: number, selected: boolean, thin: boolean, look: OutlineLook = OUTLINE_LOOK): void {
  ctx.lineJoin = 'round'; ctx.lineCap = 'round'
  const lw = (thin ? Math.max(1, h * 0.0012) : Math.max(1.5, h * 0.0022)) * look.width
  const dash = look.dash === 'dashed' ? [lw * 6, lw * 4] : look.dash === 'dotted' ? [0.01, lw * 2.5] : []
  ctx.setLineDash(dash)
  if (look.dash === 'dotted') ctx.lineCap = 'round'
  const a0 = ctx.globalAlpha
  ctx.globalAlpha = a0 * look.opacity
  if (look.under) {
    ctx.strokeStyle = thin ? 'rgba(0, 0, 0, 0.35)' : 'rgba(0, 0, 0, 0.45)'
    ctx.lineWidth = (thin ? Math.max(2, h * 0.003) : Math.max(3, h * 0.005)) * look.width
    ctx.stroke()
  }
  if (look.glow > 0) {
    ctx.shadowColor = look.color
    ctx.shadowBlur = h * 0.02 * look.glow * Math.sqrt(look.width)
  }
  ctx.strokeStyle = selected ? '#ffd43b' : look.color
  ctx.globalAlpha = a0 * look.opacity * (thin ? 0.85 : 0.95)
  ctx.lineWidth = lw
  ctx.stroke()
  ctx.shadowBlur = 0
  ctx.setLineDash([])
  ctx.globalAlpha = a0
}

/** the box's faces, tinted (where the scene isn't in front of them, with a depth map) */
function fillBox(ctx: Ctx, box: NonNullable<Annotation['box']>, cam: Camera, w: number, h: number, warp: LensWarp, look: OutlineLook, depth: DepthMap | null): void {
  const { corners, base, top } = box
  const P = (c: [number, number], alt: number): [number, number] | null => projectGeo(c[0], c[1], alt, cam, w, h, warp)
  const faces: ([number, number] | null)[][] = []
  for (let i = 0; i < 4; i++) {
    const c0 = corners[i], c1 = corners[(i + 1) % 4]
    faces.push([P(c0, base), P(c1, base), P(c1, top), P(c0, top)])
  }
  faces.push(corners.map(c => P(c, top)))
  const path = new Path2D()
  for (const f of faces) {
    if (f.some(p => p == null)) continue
    // all turning the same way: seen from here the near and far walls turn opposite ways, and
    // where they overlap the fill rule took them as a hole
    if (f.reduce((A, q, i) => A + q![0] * f[(i + 1) % 4]![1] - q![1] * f[(i + 1) % 4]![0], 0) < 0) f.reverse()
    path.moveTo(f[0]![0], f[0]![1])
    for (let i = 1; i < f.length; i++) path.lineTo(f[i]![0], f[i]![1])
    path.closePath()
  }
  ctx.save()
  ctx.globalAlpha *= look.fill
  ctx.fillStyle = look.color
  if (depth != null) {
    // only where the scene is not nearer than the box's front (a box is convex: its nearest corner)
    cam.updateMatrixWorld()
    const inv = depth.from?.view ?? cam.matrixWorldInverse
    let near = Infinity
    for (const c of corners) for (const alt of [base, top]) near = Math.min(near, -geoToECEF(c[0], c[1], alt, _a).applyMatrix4(inv).z)
    const mask = new Path2D()
    const sx = depth.w / w, sy = depth.h / h
    for (let y = 0; y < depth.h; y++) {
      let run = -1
      for (let x = 0; x <= depth.w; x++) {
        const z = x < depth.w ? depth.z[(y * depth.w + x) * 4] : 0
        const open = x < depth.w && z > near * 0.97
        if (open && run < 0) run = x
        if (!open && run >= 0) { mask.rect(run / sx, h - (y + 1) / sy, (x - run) / sx, 1 / sy + 0.5); run = -1 }
      }
    }
    ctx.clip(mask)
  }
  ctx.fill(path, 'nonzero')
  ctx.restore()
}

const _o = new Vector3(), _e = new Vector3(), _n = new Vector3(), _u = new Vector3()
/** ECEF origin and east / north / up unit vectors at lon, lat, alt */
function enu(lon: number, lat: number, alt: number): void {
  geoToECEF(lon, lat, alt, _o)
  const lo = lon * Math.PI / 180, la = lat * Math.PI / 180
  _e.set(-Math.sin(lo), Math.cos(lo), 0)
  _n.set(-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la))
  _u.set(Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la))
}
const local = (x: number, y: number, z: number, out: Vector3): Vector3 =>
  out.copy(_o).addScaledVector(_e, x).addScaledVector(_n, y).addScaledVector(_u, z)

/** a building box in the world (ECEF): its middle, up / east / north axes, and the radius that holds it */
export function boxFrame(box: NonNullable<Annotation['box']>): { centre: Vector3; up: Vector3; east: Vector3; north: Vector3; reach: number } {
  const ring = box.footprint ?? box.corners
  const lon = ring.reduce((s, p) => s + p[0], 0) / ring.length, lat = ring.reduce((s, p) => s + p[1], 0) / ring.length
  enu(lon, lat, box.base)
  const mPerLon = 111320 * Math.cos(lat * Math.PI / 180), mPerLat = 110540
  let R = 0
  for (const g of ring) R = Math.max(R, Math.hypot((g[0] - lon) * mPerLon, (g[1] - lat) * mPerLat))
  const H = box.top - box.base
  return { centre: _o.clone().addScaledVector(_u, H / 2), up: _u.clone(), east: _e.clone(), north: _n.clone(), reach: Math.hypot(R + 2, H / 2 + 3) }
}

/** does any visible annotation at time t need the scene's depth? */
export function needsDepth(list: Annotation[], t: number): boolean {
  return list.some(a => a.occlude === true && a.box != null && annotationFade(a, t) > 0)
}

/** 0..1: how visible an annotation is at time t (fades of `fade` s ending at t0 and starting at t1) */
export function annotationFade(a: Annotation, t: number): number {
  if (a.hidden === true) return 0
  const F = Math.max(a.fade ?? 0.25, 1e-3)
  let k = 1
  if (a.t0 != null) k = Math.min(k, Math.max(0, Math.min(1, (t - a.t0) / F + 1)))
  if (a.t1 != null) k = Math.min(k, Math.max(0, Math.min(1, (a.t1 - t) / F + 1)))
  return k
}

/** one frame of 2D track data: where each annotation's anchor (and a box's corners) lands in the w×h frame (pixels, origin top-left, y down) */
export interface TrackSample { id: string; text: string; x: number | null; y: number | null; alpha: number; box: [number, number][] | null }
export function trackSample(list: Annotation[], t: number, cam: Camera, w: number, h: number, warp: LensWarp): TrackSample[] {
  cam.updateMatrixWorld()
  return list.map(a => {
    const p = projectGeo(a.lon, a.lat, a.alt, cam, w, h, warp)
    let box: [number, number][] | null = null
    if (a.box != null) {
      box = []
      for (const z of [a.box.base, a.box.top]) for (const c of a.box.corners) { const q = projectGeo(c[0], c[1], z, cam, w, h, warp); if (q != null) box.push([+q[0].toFixed(2), +q[1].toFixed(2)]) }
    }
    return { id: a.id, text: a.text, x: p == null ? null : +p[0].toFixed(3), y: p == null ? null : +p[1].toFixed(3), alpha: +annotationFade(a, t).toFixed(3), box }
  })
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

/** the label being drawn on its way in or out: how far its lines (line) and its text (text) are, 0-1 */
const anim = { type: 'fade' as AnnotationAnim, line: 1, text: 1 }
const ease = (x: number): number => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3
function setAnim(type: AnnotationAnim, k: number): void {
  anim.type = type
  anim.line = type === 'draw' ? ease(k / 0.6) : 1
  anim.text = type === 'draw' ? ease((k - 0.4) / 0.6) : ease(k)
}

/** draw a label's text (inside the box x, y, w, h) at the current point of its animation; `from`: the side it wipes in from */
function text(ctx: Ctx, x: number, y: number, w: number, h: number, from: 'left' | 'center' | 'right', draw: () => void): void {
  const k = anim.text
  if (k >= 1 || anim.type === 'fade' || anim.type === 'pop') { draw(); return }
  if (k <= 0) return
  ctx.save()
  if (anim.type === 'rise') ctx.translate(0, (1 - k) * h * 0.9)
  else {
    // (room for the soft shadow round the text)
    const m = h * 0.6, W = (w + 2 * m) * k
    ctx.beginPath()
    ctx.rect(from === 'left' ? x - m : from === 'right' ? x + w + m - W : x + w / 2 - W / 2, y - m, W, h + 2 * m)
    ctx.clip()
  }
  draw()
  ctx.restore()
}

const FONT = 'Inter, "Helvetica Neue", Helvetica, Arial, sans-serif'

function hexA(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}

/** text block (main line + optional sub line) in a dark rounded box with its top-left corner at x, y */
function textBox(ctx: Ctx, x: number, y: number, a: Annotation, s: number, align: 'left' | 'center' | 'right'): { w: number; h: number } {
  const big = s, small = s * 0.72, pad = s * 0.55, gap = s * 0.25
  ctx.font = `600 ${big}px ${FONT}`
  const w1 = ctx.measureText(a.text).width
  ctx.font = `400 ${small}px ${FONT}`
  const w2 = a.sub !== '' ? ctx.measureText(a.sub).width : 0
  const bw = Math.max(w1, w2) + pad * 2
  const bh = big + (a.sub !== '' ? gap + small : 0) + pad * 1.6
  const bx = align === 'center' ? x - bw / 2 : align === 'right' ? x - bw : x
  text(ctx, bx, y, bw, bh, align, () => {
  ctx.fillStyle = a.boxColor != null ? hexA(a.boxColor, 0.78) : 'rgba(12, 14, 18, 0.72)'
  roundRect(ctx, bx, y, bw, bh, s * 0.35)
  ctx.fill()
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.fillStyle = a.textColor ?? '#ffffff'
  ctx.font = `600 ${big}px ${FONT}`
  ctx.fillText(a.text, bx + pad, y + pad * 0.8)
  if (a.sub !== '') {
    ctx.fillStyle = hexA(a.textColor ?? '#ffffff', 0.72)
    ctx.font = `400 ${small}px ${FONT}`
    ctx.fillText(a.sub, bx + pad, y + pad * 0.8 + big + gap)
  }
  })
  return { w: bw, h: bh }
}

/** unboxed text with a soft shadow: main line, second line under it; (x, y) = left (or right) end of the main line's middle */
function plainText(ctx: Ctx, x: number, y: number, a: Annotation, s: number, align: 'left' | 'right'): number {
  const big = s * 1.05, small = s * 0.74
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.7)'
  ctx.shadowBlur = s * 0.35
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.fillStyle = a.textColor ?? '#ffffff'
  ctx.font = `600 ${big}px ${FONT}`
  const w1 = ctx.measureText(a.text).width
  text(ctx, align === 'right' ? x - w1 : x, y - big / 2, w1, big, align, () => ctx.fillText(a.text, x, y))
  let w = w1
  if (a.sub !== '') {
    ctx.textBaseline = 'top'
    ctx.font = `400 ${small}px ${FONT}`
    ctx.fillStyle = hexA(a.textColor ?? '#ffffff', 0.8)
    const w2 = ctx.measureText(a.sub).width
    text(ctx, align === 'right' ? x - w2 : x, y + big * 0.6, w2, small, align, () => ctx.fillText(a.sub, x, y + big * 0.6))
    w = Math.max(w, w2)
  }
  ctx.restore()
  return w
}

/** a thin white line with a dark line under it, so it reads on any background */
function leader(ctx: Ctx, h: number, pts: [number, number][]): void {
  let left = anim.line >= 1 ? Infinity : anim.line * pts.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1]), 0)
  if (left <= 0) return
  ctx.beginPath()
  ctx.moveTo(pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length && left > 0; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], L = Math.hypot(bx - ax, by - ay), f = L > left ? left / L : 1
    ctx.lineTo(ax + (bx - ax) * f, ay + (by - ay) * f)
    left -= L
  }
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
  ctx.lineWidth = Math.max(2, h * 0.004)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)'
  ctx.lineWidth = Math.max(1, h * 0.0018)
  ctx.stroke()
}

function dot(ctx: Ctx, x: number, y: number, h: number, color = '#ffffff'): void {
  ctx.fillStyle = color
  ctx.beginPath(); ctx.arc(x, y, Math.max(2, h * 0.0045), 0, Math.PI * 2); ctx.fill()
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)'; ctx.lineWidth = Math.max(1, h * 0.0012); ctx.stroke()
}

/**
 * Draw the annotations visible at time `t` into a w×h frame seen through `cam`.
 * Sizes are fractions of the frame height, so the viewport and a 4K render match.
 */
export function drawAnnotations(ctx: Ctx, w: number, h: number, cam: Camera, warp: LensWarp, t: number, list: Annotation[], selected?: string | null, depth?: DepthMap | null, lookDefault?: Partial<OutlineLook>): void {
  cam.updateMatrixWorld()
  for (const a of list) {
    const k = annotationFade(a, t)
    if (k <= 0) continue
    ctx.save()
    setAnim(a.anim ?? 'fade', k)
    ctx.globalAlpha = anim.type === 'draw' ? Math.min(1, k * 5) : anim.type === 'pop' ? Math.min(1, k * 2) : k
    if (a.box != null) {
      const { corners, base, top, wire } = a.box
      const dm = a.occlude === true ? depth ?? null : null
      const look = outlineLook(a, lookDefault)
      if (look.fill > 0 && (a.outline ?? 'box') === 'box') fillBox(ctx, a.box, cam, w, h, warp, anim.line < 1 ? { ...look, fill: look.fill * anim.text } : look, dm)
      ctx.beginPath()
      if (a.outline === 'simple' && wire != null) {
        enu(wire.origin[0], wire.origin[1], wire.origin[2])
        const sg = outlineWire(wire)
        for (let i = 0; i + 5 < sg.length; i += 6) ecefLine(ctx, local(sg[i], sg[i + 1], sg[i + 2], _a), local(sg[i + 3], sg[i + 4], sg[i + 5], _b), cam, w, h, warp, dm, 1)
        strokeTwice(ctx, h, a.id === selected, true, look)
      } else if (a.outline === 'wire' && wire != null) {
        enu(wire.origin[0], wire.origin[1], wire.origin[2])
        const min = a.wireAngle ?? 25, sg = wire.seg
        for (let i = 0; i + 6 < sg.length; i += 7) {
          if (sg[i + 6] < min) continue
          ecefLine(ctx, local(sg[i], sg[i + 1], sg[i + 2], _a), local(sg[i + 3], sg[i + 4], sg[i + 5], _b), cam, w, h, warp, dm, 1)
        }
        strokeTwice(ctx, h, a.id === selected, true, look)
      } else {
        for (let i = 0; i < 4; i++) {
          const c0 = corners[i], c1 = corners[(i + 1) % 4]
          ecefLine(ctx, geoToECEF(c0[0], c0[1], base, _a), geoToECEF(c1[0], c1[1], base, _b), cam, w, h, warp, dm, 10)
          ecefLine(ctx, geoToECEF(c0[0], c0[1], top, _a), geoToECEF(c1[0], c1[1], top, _b), cam, w, h, warp, dm, 10)
          ecefLine(ctx, geoToECEF(c0[0], c0[1], base, _a), geoToECEF(c0[0], c0[1], top, _b), cam, w, h, warp, dm, 10)
        }
        strokeTwice(ctx, h, a.id === selected, false, look)
      }
    }
    const p = projectGeo(a.lon, a.lat, a.alt, cam, w, h, warp)
    if (p != null && a.text !== '') {
      const [x, y] = p
      if (anim.type === 'pop' && k < 1) {
        // a little past its size, then back
        const g = Math.max(0.001, 1 + 2.2 * (k - 1) ** 3 + 1.2 * (k - 1) ** 2)
        ctx.translate(x, y); ctx.scale(g, g); ctx.translate(-x, -y)
      }
      const ts = Math.max(0.25, a.textSize ?? 1)
      const s = h * 0.024 * ts
      // moved text (offset, in frame heights: x right, y up)
      const dx = (a.offset?.[0] ?? 0) * h, dy = -(a.offset?.[1] ?? 0) * h
      const moved = dx !== 0 || dy !== 0
      const bh = s + (a.sub !== '' ? s * 0.25 + s * 0.72 : 0) + s * 0.88
      if (a.style === 'title') {
        const big = h * 0.06 * ts
        if (moved) leader(ctx, h, [[x, y], [x + dx, y + dy]])
        ctx.textAlign = 'center'
        ctx.textBaseline = 'bottom'
        ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
        ctx.shadowBlur = big * 0.25
        ctx.fillStyle = a.textColor ?? '#ffffff'
        ctx.font = `700 ${big}px ${FONT}`
        const tw = ctx.measureText(a.text).width
        text(ctx, x + dx - tw / 2, y + dy - big, tw, big, 'center', () => ctx.fillText(a.text, x + dx, y + dy))
        if (a.sub !== '') {
          ctx.textBaseline = 'top'
          ctx.font = `400 ${big * 0.42}px ${FONT}`
          ctx.fillStyle = hexA(a.textColor ?? '#ffffff', 0.85)
          const sw = ctx.measureText(a.sub).width
          text(ctx, x + dx - sw / 2, y + dy + big * 0.12, sw, big * 0.42, 'center', () => ctx.fillText(a.sub, x + dx, y + dy + big * 0.12))
        }
      } else if (a.style === 'pin') {
        const stem = h * 0.06
        const tx = x + dx, ty = y - stem + dy
        leader(ctx, h, [[x, y], [tx, ty]])
        textBox(ctx, tx, ty - bh, a, s, 'center')
      } else if (a.style === 'tag') {
        dot(ctx, x, y, h, a.textColor ?? '#ffffff')
        const left = dx < -h * 0.01
        const tx = x + dx + (left ? -s * 0.7 : s * 0.7), ty = y + dy
        if (moved) leader(ctx, h, [[x, y], [x + dx, y + dy]])
        plainText(ctx, tx, ty, a, s, left ? 'right' : 'left')
      } else if (a.style === 'bracket') {
        const r = s * 1.3, arm = r * 0.45
        ctx.strokeStyle = a.textColor ?? '#ffffff'
        ctx.lineWidth = Math.max(1.5, h * 0.0024)
        ctx.shadowColor = 'rgba(0, 0, 0, 0.6)'; ctx.shadowBlur = s * 0.25
        ctx.beginPath()
        for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          ctx.moveTo(x + sx * r, y + sy * (r - arm)); ctx.lineTo(x + sx * r, y + sy * r); ctx.lineTo(x + sx * (r - arm), y + sy * r)
        }
        ctx.stroke()
        ctx.shadowBlur = 0
        const left = dx < -h * 0.01
        if (moved) leader(ctx, h, [[x + (left ? -r : r), y], [x + dx + (left ? -r : r), y + dy]])
        plainText(ctx, x + dx + (left ? -r - s * 0.5 : r + s * 0.5), y + dy, a, s, left ? 'right' : 'left')
      } else if (a.style === 'data') {
        // leader up into an underline; main text above the line, second line below
        const left = dx < -h * 0.01
        const sg = left ? -1 : 1
        const ex = x + sg * h * 0.04 + dx, ey = y - h * 0.07 + dy
        const big = s * 1.05, small = s * 0.74
        ctx.font = `600 ${big}px ${FONT}`
        let tw = ctx.measureText(a.text).width
        if (a.sub !== '') { ctx.font = `400 ${small}px ${FONT}`; tw = Math.max(tw, ctx.measureText(a.sub).width) }
        const lineEnd = ex + sg * (tw + s * 0.6)
        leader(ctx, h, [[x, y], [ex, ey], [lineEnd, ey]])
        ctx.strokeStyle = a.textColor ?? '#ffffff'
        ctx.lineWidth = Math.max(1, h * 0.0016)
        ctx.beginPath(); ctx.arc(x, y, Math.max(3, h * 0.006), 0, Math.PI * 2); ctx.stroke()
        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.7)'; ctx.shadowBlur = s * 0.3
        ctx.textAlign = left ? 'right' : 'left'
        const tx = ex + sg * s * 0.3
        const at = left ? tx - tw : tx, from = left ? 'right' : 'left'
        ctx.fillStyle = a.textColor ?? '#ffffff'
        ctx.textBaseline = 'bottom'
        ctx.font = `600 ${big}px ${FONT}`
        text(ctx, at, ey - s * 0.25 - big, tw, big, from, () => ctx.fillText(a.text, tx, ey - s * 0.25))
        if (a.sub !== '') {
          ctx.textBaseline = 'top'
          ctx.font = `400 ${small}px ${FONT}`
          ctx.fillStyle = hexA(a.textColor ?? '#ffffff', 0.8)
          text(ctx, at, ey + s * 0.3, tw, small, from, () => ctx.fillText(a.sub, tx, ey + s * 0.3))
        }
        ctx.restore()
      } else if (a.style === 'mappin') {
        // a teardrop marker standing on the point
        const R = s * 0.85, cy = y - R * 2.3
        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'; ctx.shadowBlur = R * 0.6; ctx.shadowOffsetY = R * 0.15
        ctx.fillStyle = '#e8453c'
        ctx.beginPath()
        ctx.moveTo(x, y)
        ctx.bezierCurveTo(x - R * 0.35, cy + R * 1.2, x - R, cy + R * 0.6, x - R, cy)
        ctx.arc(x, cy, R, Math.PI, 0)
        ctx.bezierCurveTo(x + R, cy + R * 0.6, x + R * 0.35, cy + R * 1.2, x, y)
        ctx.closePath(); ctx.fill()
        ctx.restore()
        ctx.fillStyle = '#ffffff'
        ctx.beginPath(); ctx.arc(x, cy, R * 0.38, 0, Math.PI * 2); ctx.fill()
        const left = dx < -h * 0.01
        const tx = x + dx + (left ? -R * 1.5 : R * 1.5), ty = cy + dy
        if (moved) leader(ctx, h, [[x + (left ? -R : R), cy], [tx, ty]])
        textBox(ctx, tx, ty - bh / 2, a, s, left ? 'right' : 'left')
      } else {
        // callout: a dot on the point, a leader up and to the side, the label at its end
        const left = dx < -h * 0.045
        const sg = left ? -1 : 1
        const ex = x + h * 0.045 + dx, ey = y - h * 0.08 + dy
        leader(ctx, h, [[x, y], [ex, ey], [ex + sg * h * 0.02, ey]])
        dot(ctx, x, y, h)
        textBox(ctx, ex + sg * h * 0.02, ey - bh / 2, a, s, left ? 'right' : 'left')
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
const _ro = new Vector3(), _d = new Vector3()

/** height (m) of the first tile surface straight down at lon, lat, or null */
function surfaceAt(tiles: { group: import('three').Object3D }, lon: number, lat: number): number | null {
  geoToECEF(lon, lat, 9000, _ro)
  geoToECEF(lon, lat, 0, _d)
  _d.sub(_ro).normalize()
  rc.set(_ro, _d)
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

const BLD_RE = /^bld_(-?\d+\.\d+)_(-?\d+\.\d+)\.json$/

/**
 * The building at lon, lat: its OpenStreetMap footprint, fitted with the
 * tightest (rotated) rectangle, from the ground beside it to the top of its
 * roof as measured on the 3D tiles (OSM height tags only if the tiles give
 * nothing). Throws with a readable message if there is no building there.
 */
export async function buildingBoxAt(lon: number, lat: number, tiles: { group: import('three').Object3D } | null): Promise<Pick<Annotation, 'text' | 'sub' | 'lon' | 'lat' | 'alt' | 'box'>> {
  const q = `[out:json][timeout:20];(way(around:60,${lat.toFixed(5)},${lon.toFixed(5)})[building];relation(around:60,${lat.toFixed(5)},${lon.toFixed(5)})[building];);out tags geom;`
  const mPerLon = 111320 * Math.cos(lat * Math.PI / 180), mPerLat = 110540
  // Kept for good like every OpenStreetMap answer (lib/osmStore). An answer has every building within 60 m of
  // its point, so one asked for up to 40 m from here normally has the building here too: a second click on it
  // doesn't go to the servers. (Up to 0.7.9 only a click on the very same metre found it, by the query's hash.)
  let stored: string | null = null, best = 40
  for (const name of await storedNames()) {
    const m = BLD_RE.exec(name)
    if (m == null) continue
    const d = Math.hypot((Number(m[2]) - lon) * mPerLon, (Number(m[1]) - lat) * mPerLat)
    if (d <= best) { best = d; stored = name }
  }
  const toXY = (g: { lon: number; lat: number }): XY => [(g.lon - lon) * mPerLon, (g.lat - lat) * mPerLat]
  type Cand = { poly: XY[]; tags: Record<string, string> }
  const footprints = (elements: OsmEl[]): Cand[] => {
    const out: Cand[] = []
    for (const e of elements) {
      if (e.type === 'way' && (e as OsmWay).geometry?.length > 2) out.push({ poly: (e as OsmWay).geometry.map(toXY), tags: e.tags ?? {} })
      if (e.type === 'relation') {
        const outer = (e.members ?? []).filter(m => m.role === 'outer').map(m => (m.geometry ?? []).filter((g): g is LonLat => g != null))
        for (const ring of joinRings(outer)) out.push({ poly: ring.map(toXY), tags: e.tags ?? {} })
      }
    }
    return out
  }
  // a click on a wall lands on (or just outside) the footprint's edge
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
  const known = (await readStored<{ elements: OsmEl[] }>(stored ?? await hashedName('bld', q)))?.elements
  let cands = known != null ? footprints(known) : []
  // an answer from a few metres off can miss a building whose walls are far from that point: only used when it
  // has one under the click. One for this very spot always counts, "no building here" too.
  if (known == null || (stored != null && best > 1.5 && !cands.some(c => inPoly(0, 0, c.poly) || edgeDist(c.poly) < 10))) {
    // someone is waiting for this one
    const { elements } = await overpass(q, AbortSignal.timeout(20000))
    await writeStored(`bld_${lat.toFixed(5)}_${lon.toFixed(5)}.json`, { saved: Date.now(), elements })
    cands = footprints(elements)
  }
  if (cands.length === 0) throw new Error('No building footprint here on OpenStreetMap.')
  const area = (p: XY[]): number => Math.abs(p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + a[0] * b[1] - b[0] * a[1] }, 0)) / 2
  // the footprint the click is inside (the smallest, if parts nest); else the nearest
  const inside = cands.filter(c => inPoly(0, 0, c.poly)).sort((a, b) => area(a.poly) - area(b.poly))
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
    box: { corners: rect.map(toGeo), base, top, footprint: pick.poly.map(toGeo) },
  }
}

/** most edges kept per building (the sharpest), so project files stay small */
const MAX_EDGES = 20000

/**
 * The edges of a building's 3D-tile mesh as loaded right now: every triangle
 * of the visible tiles whose middle lies within the footprint (plus 1.5 m, to
 * keep the crease where the walls meet the street) and between the ground and
 * the roof. Vertices closer than 5 cm are merged, so the tiles' own seams and
 * the cut at the footprint (edges with one face) drop out; every edge keeps
 * the angle between its two faces, so the drawing can show only the sharp
 * ones. Detail follows what the tiles have loaded: closer views give finer edges.
 */
export function captureWire(tiles: { group: Object3D }, box: NonNullable<Annotation['box']>): Wire {
  const ring = box.footprint ?? box.corners
  const lon = ring.reduce((s, p) => s + p[0], 0) / ring.length, lat = ring.reduce((s, p) => s + p[1], 0) / ring.length
  enu(lon, lat, box.base)
  const O = _o.clone(), E = _e.clone(), N = _n.clone(), U = _u.clone()
  const mPerLon = 111320 * Math.cos(lat * Math.PI / 180), mPerLat = 110540
  const poly: XY[] = ring.map(g => [(g[0] - lon) * mPerLon, (g[1] - lat) * mPerLat])
  const near = (x: number, y: number): boolean => {
    if (inPoly(x, y, poly)) return true
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length]
      const ex = bx - ax, ey = by - ay, L = ex * ex + ey * ey
      const t = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / L)) : 0
      if (Math.hypot(ax + ex * t - x, ay + ey * t - y) < 1.5) return true
    }
    return false
  }
  const H = box.top - box.base
  let R = 0
  for (const [x, y] of poly) R = Math.max(R, Math.hypot(x, y))
  const centre = O.clone().addScaledVector(U, H / 2), reach = Math.hypot(R + 2, H / 2 + 3)

  const keys = new Map<string, number>()
  const vx: number[] = []
  const vid = (x: number, y: number, z: number): number => {
    const k = `${Math.round(x * 20)},${Math.round(y * 20)},${Math.round(z * 20)}`
    let i = keys.get(k)
    if (i == null) { i = vx.length / 3; keys.set(k, i); vx.push(x, y, z) }
    return i
  }
  // edge "i,j" -> first face normal, and the angle once a second face arrives
  const edges = new Map<string, { n: [number, number, number]; ang: number }>()
  const P = new Vector3(), d = new Vector3(), sph = new Vector3()
  const tri: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  tiles.group.traverseVisible((obj: Object3D) => {
    const mesh = obj as Mesh
    if (mesh.isMesh !== true) return
    const g = mesh.geometry as BufferGeometry
    const pos = g.getAttribute('position')
    if (pos == null) return
    if (g.boundingSphere == null) g.computeBoundingSphere()
    const bs = g.boundingSphere!
    sph.copy(bs.center).applyMatrix4(mesh.matrixWorld)
    if (sph.distanceTo(centre) > reach + bs.radius * mesh.matrixWorld.getMaxScaleOnAxis()) return
    const idx = g.index
    const n = idx != null ? idx.count : pos.count
    for (let f = 0; f + 2 < n; f += 3) {
      for (let k = 0; k < 3; k++) {
        const vi = idx != null ? idx.getX(f + k) : f + k
        P.fromBufferAttribute(pos, vi).applyMatrix4(mesh.matrixWorld)
        d.subVectors(P, O)
        tri[k * 3] = d.dot(E); tri[k * 3 + 1] = d.dot(N); tri[k * 3 + 2] = d.dot(U)
      }
      const cx = (tri[0] + tri[3] + tri[6]) / 3, cy = (tri[1] + tri[4] + tri[7]) / 3, cz = (tri[2] + tri[5] + tri[8]) / 3
      if (cz < -3 || cz > H + 3 || !near(cx, cy)) continue
      const ux = tri[3] - tri[0], uy = tri[4] - tri[1], uz = tri[5] - tri[2]
      const wx = tri[6] - tri[0], wy = tri[7] - tri[1], wz = tri[8] - tri[2]
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx
      const L = Math.hypot(nx, ny, nz)
      if (L < 1e-6) continue
      nx /= L; ny /= L; nz /= L
      const ids = [vid(tri[0], tri[1], tri[2]), vid(tri[3], tri[4], tri[5]), vid(tri[6], tri[7], tri[8])]
      for (let k = 0; k < 3; k++) {
        const a = ids[k], b = ids[(k + 1) % 3]
        if (a === b) continue
        const key = a < b ? `${a},${b}` : `${b},${a}`
        const e = edges.get(key)
        if (e == null) edges.set(key, { n: [nx, ny, nz], ang: -1 })
        else if (e.ang < 0) {
          const c = Math.max(-1, Math.min(1, e.n[0] * nx + e.n[1] * ny + e.n[2] * nz))
          e.ang = Math.acos(Math.abs(c)) * 180 / Math.PI
        }
      }
    }
  })
  let kept: [number, number, number][] = []
  for (const [key, e] of edges) {
    if (e.ang < 0) continue // one face only: a seam or the footprint cut
    const c = key.indexOf(',')
    kept.push([Number(key.slice(0, c)), Number(key.slice(c + 1)), e.ang])
  }
  if (kept.length === 0) throw new Error('No 3D model loaded for this building yet. Move the view closer to it and try again.')
  if (kept.length > MAX_EDGES) kept = kept.sort((p, q) => q[2] - p[2]).slice(0, MAX_EDGES)
  const r = (x: number): number => Math.round(x * 100) / 100
  const seg: number[] = []
  for (const [a, b, ang] of kept) seg.push(r(vx[a * 3]), r(vx[a * 3 + 1]), r(vx[a * 3 + 2]), r(vx[b * 3]), r(vx[b * 3 + 1]), r(vx[b * 3 + 2]), Math.round(ang))
  return { origin: [lon, lat, box.base], seg }
}
