// Road and rail traffic on the real OSM network (see sim/ground.ts).
//
// Vehicles are albedo geometry (lit by the atmosphere's post-process lighting
// like the terrain and the birds), drawn as one InstancedMesh per model. Each
// vehicle is placed from two axle / bogie points on its path so it follows
// curves and grades. Heights come from ray hits on the streamed 3D tiles at
// the path's own vertices, refined continuously as tiles sharpen.
// Head-, tail-, brake- and train lights use real luminous intensities and go
// through SkyTrafficPass, so they bloom, defocus and starburst at night.

import { useFrame, useThree } from '@react-three/fiber'
import { SkyLight, SunLight } from '@takram/three-atmosphere/r3f'
import type { SkyLightProbe, SunDirectionalLight } from '@takram/three-atmosphere'
import { useEffect, useMemo, useRef, type FC } from 'react'
import {
  BoxGeometry, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DataTexture, DoubleSide, EquirectangularReflectionMapping, Float32BufferAttribute,
  FloatType, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, PMREMGenerator,
  PlaneGeometry, RGBAFormat, Raycaster, ShaderChunk, Sphere, Vector3, WebGLRenderTarget, type LightProbe, type PerspectiveCamera,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { TilesRenderer } from '3d-tiles-renderer'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { integratedTime } from '../lib/timeline'
import { stableGround } from '../lib/stableGround'
import { distanceMeters, ecefToGeo, enu, geoToECEF } from '../lib/geo'
import { K_CAL } from '../lib/exposure'
import {
  PAINTS, R_EARTH, RADIUS, RAILCARS, VEHICLES, fetchNetwork, storedNetwork, filterHeights, setLevels, laneTau, networkKey, pathPoint, railTrains, routePoint,
  type Network, type OsmError, type OsmErrorKind, type Path, type TrainState,
} from '../sim/ground'
import { roadShows, setPicture, shows } from './inPicture'
import { lightVisibilityM } from './PrecipPass'
import { MAX_LIGHTS, skyTraffic } from './SkyTrafficPass'
import { addBeam, headlights } from './HeadlightPass'
import { cityNet, urbanDensity } from './CityLights'
import { laneCars, trafficAt, trafficPending, turnPoint, type CarMotion, type LaneControl, type Turn } from '../sim/junctions'
import { railPaintKind, roadModel, rollingStockModel, type Model } from './vehicleModels'

const _motion: CarMotion = { s: 0, braking: false, type: 0, col: 0, id: {}, turn: null, sig: 0 }
let _laneS = new Float64Array(512), _laneB = new Uint8Array(512), _laneT = new Uint8Array(512), _laneC = new Uint8Array(512), _laneSig = new Float64Array(512), _laneGap = new Float64Array(512)
/** the turn a car is in, if any (then it stands at _laneSig along that) */
const _laneTurn: (Turn | null)[] = []
const _order: number[] = []
function growLaneBuffers(): void {
  const n = _laneS.length * 2
  const s = new Float64Array(n), b = new Uint8Array(n), t = new Uint8Array(n), c = new Uint8Array(n), g = new Float64Array(n)
  s.set(_laneS); b.set(_laneB); t.set(_laneT); c.set(_laneC); g.set(_laneSig)
  _laneS = s; _laneB = b; _laneT = t; _laneC = c; _laneSig = g; _laneGap = new Float64Array(n)
}

const DEG = Math.PI / 180
const CD_TO_UNITS = 1.44 / K_CAL
const MAX_CARS = 12000
const MAX_RAILCARS = 3000
const VIEW_ROAD = 3200 // m: no cars drawn beyond this
const VIEW_RAIL = 6000

// --- geometry -----------------------------------------------------------------------
function colorize(g: BufferGeometry, k: number): BufferGeometry {
  const ng = g.index != null ? g.toNonIndexed() : g
  for (const name of Object.keys(ng.attributes)) if (name !== 'position' && name !== 'normal') ng.deleteAttribute(name)
  const n = ng.attributes.position.count
  ng.setAttribute('color', new Float32BufferAttribute(new Float32Array(n * 3).fill(k), 3))
  return ng
}
/** Hexahedron from a bottom and a top rectangle (each: half-width, z-front, z-back) */
function hull(w0: number, zf0: number, zb0: number, y0: number, w1: number, zf1: number, zb1: number, y1: number): BufferGeometry {
  const P = [
    [-w0, y0, zf0], [w0, y0, zf0], [w0, y0, zb0], [-w0, y0, zb0],
    [-w1, y1, zf1], [w1, y1, zf1], [w1, y1, zb1], [-w1, y1, zb1],
  ]
  const faces = [[0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7], [4, 5, 6, 7], [3, 2, 1, 0]]
  const pos: number[] = [], nor: number[] = []
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3()
  for (const f of faces) {
    a.fromArray(P[f[0]]); b.fromArray(P[f[1]]); c.fromArray(P[f[2]])
    n.subVectors(c, b).cross(a.clone().sub(b)).normalize()
    if (!Number.isFinite(n.x)) n.set(0, 1, 0)
    for (const i of [f[0], f[1], f[2], f[0], f[2], f[3]]) { pos.push(...P[i]); nor.push(n.x, n.y, n.z) }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setAttribute('normal', new Float32BufferAttribute(nor, 3))
  return g
}
const box = (w: number, h: number, l: number, x: number, y: number, z: number): BufferGeometry => new BoxGeometry(w, h, l).translate(x, y, z)
const wheel = (r: number, w: number, x: number, z: number): BufferGeometry => new CylinderGeometry(r, r, w, 10).rotateZ(Math.PI / 2).translate(x, r, z)

const GLASS = 0.07, TIRE = 0.05, TRIM = 0.25
type Part = [BufferGeometry, number]
const build = (parts: Part[]): BufferGeometry => mergeGeometries(parts.map(([g, k]) => colorize(g, k)))

/** Road vehicles, model frame x right, y up, −z forward; origin on the ground at the centre. */
function vehicleGeometry(id: string): BufferGeometry {
  const v = VEHICLES.find(x => x.id === id)!
  const L = v.len / 2, W = v.width / 2
  const wheels = (r: number, front: number, rear: number, extra: number[] = []): Part[] =>
    [front, rear, ...extra].flatMap(z => [[wheel(r, 0.24, W - 0.12, z), TIRE], [wheel(r, 0.24, -(W - 0.12), z), TIRE]] as Part[])
  switch (id) {
    case 'sedan':
    case 'hatch': {
      const hb = id === 'hatch'
      return build([
        [hull(W, -L, L, 0.3, W, -L + 0.15, L - 0.1, 0.78), 1],
        [hull(W - 0.05, -L + 1.15, hb ? L - 0.2 : L - 1.0, 0.78, W - 0.2, -L + 1.85, hb ? L - 0.45 : L - 1.6, 1.42), GLASS],
        [hull(W - 0.04, -L + 1.25, hb ? L - 0.25 : L - 1.1, 0.78, W - 0.18, -L + 1.9, hb ? L - 0.5 : L - 1.65, 1.38), 1], // pillars/roof
        [box(v.width - 0.36, 0.03, 1.2, 0, 1.43, hb ? 0.2 : -0.15), 1],
        ...wheels(0.33, -L + 0.85, L - 0.85),
      ])
    }
    case 'suv':
      return build([
        [hull(W, -L, L, 0.42, W, -L + 0.1, L - 0.05, 1.0), 1],
        [hull(W - 0.05, -L + 1.0, L - 0.15, 1.0, W - 0.14, -L + 1.65, L - 0.3, 1.68), GLASS],
        [box(v.width - 0.26, 0.05, L * 2 - 2.0, 0, 1.69, 0.25), 1],
        ...wheels(0.38, -L + 0.9, L - 0.95),
      ])
    case 'pickup':
      return build([
        [hull(W, -L, L, 0.5, W, -L + 0.1, L, 1.05), 1],
        [hull(W - 0.06, -L + 1.4, -L + 3.3, 1.05, W - 0.14, -L + 2.0, -L + 3.2, 1.85), GLASS],
        [box(v.width - 0.3, 0.06, 1.2, 0, 1.86, -L + 2.6), 1],
        [box(v.width - 0.2, 0.05, 2.0, 0, 1.02, L - 1.1), TRIM * 0.5], // bed floor
        ...wheels(0.4, -L + 1.0, L - 1.1),
      ])
    case 'van':
      return build([
        [hull(W, -L, L, 0.35, W - 0.05, -L + 0.4, L, 2.3), 1],
        [hull(W + 0.01, -L + 0.45, -L + 1.25, 1.2, W - 0.04, -L + 0.9, -L + 1.25, 2.0), GLASS],
        ...wheels(0.36, -L + 0.75, L - 1.0),
      ])
    case 'boxtruck':
      return build([
        [hull(W - 0.1, -L, -L + 2.2, 0.45, W - 0.15, -L + 0.3, -L + 2.2, 2.6), 1],
        [hull(W - 0.09, -L + 0.05, -L + 0.6, 1.5, W - 0.14, -L + 0.32, -L + 0.6, 2.4), GLASS],
        [box(v.width, 2.7, L * 2 - 2.4, 0, 2.2, 1.2), 0.85],
        ...wheels(0.45, -L + 1.2, L - 1.6),
      ])
    case 'semi': {
      // tractor + 53' trailer
      const cab = -L
      return build([
        [hull(W - 0.15, cab, cab + 2.6, 0.6, W - 0.2, cab + 0.4, cab + 2.6, 3.4), 1],
        [hull(W - 0.14, cab + 0.05, cab + 0.6, 2.1, W - 0.19, cab + 0.42, cab + 0.6, 3.0), GLASS],
        [box(v.width - 0.5, 0.6, 3.5, 0, 0.9, cab + 4.3), TRIM * 0.4],
        [box(v.width, 2.9, 16.1, 0, 2.6, L - 8.05), 0.95],
        ...wheels(0.5, cab + 1.0, cab + 4.2, [cab + 5.5, L - 1.8, L - 3.1]),
      ])
    }
    case 'bus':
    default:
      return build([
        [box(v.width, 2.65, v.len, 0, 1.65, 0), 1],
        [box(v.width + 0.02, 1.05, v.len - 1.2, 0, 2.15, 0.2), GLASS],
        [hull(W + 0.01, -L - 0.01, -L + 0.1, 0.9, W + 0.01, -L - 0.01, -L + 0.1, 2.75), GLASS],
        ...wheels(0.5, -L + 2.6, L - 3.0),
      ])
  }
}

/** Rail cars, same frame; length from RAILCARS. */
function railGeometry(id: string): BufferGeometry {
  const L = RAILCARS.find(x => x.id === id)!.len / 2
  const trucks = (w: number, inset: number): Part[] => [
    [box(w, 0.75, 3.0, 0, 0.6, -L + inset), TIRE * 1.5], [box(w, 0.75, 3.0, 0, 0.6, L - inset), TIRE * 1.5],
  ]
  switch (id) {
    case 'usLoco':
      return build([
        [box(3.1, 0.35, L * 2, 0, 1.35, 0), TRIM * 0.4], // frame/walkway
        [box(2.4, 2.9, L * 2 - 5.5, 0, 2.95, 2.2), 1], // long hood
        [hull(1.55, -L + 0.5, -L + 4.8, 1.5, 1.45, -L + 1.0, -L + 4.8, 4.75), 1], // cab + nose
        [hull(1.56, -L + 2.05, -L + 3.0, 3.4, 1.46, -L + 2.25, -L + 3.0, 4.25), GLASS],
        [box(2.0, 0.25, 6, 0, 4.5, 4), TRIM * 0.5], // radiators / fans
        ...trucks(2.7, 3.4),
      ])
    case 'cmLoco':
      return build([
        [box(3.1, 0.4, L * 2, 0, 1.35, 0), TRIM * 0.4],
        [box(3.0, 3.1, L * 2 - 4.5, 0, 3.05, 1.6), 1],
        [hull(1.5, -L + 0.4, -L + 4.3, 1.55, 1.45, -L + 1.1, -L + 4.3, 4.6), 1],
        [hull(1.51, -L + 0.9, -L + 1.5, 3.5, 1.46, -L + 1.1, -L + 1.5, 4.3), GLASS],
        ...trucks(2.7, 3.2),
      ])
    case 'boxcar':
      return build([[box(3.2, 3.4, L * 2 - 0.3, 0, 2.85, 0), 1], [box(3.25, 3.0, 3.0, 0, 2.7, 0), 0.8], ...trucks(2.6, 2.2)])
    case 'hopper':
      return build([
        [box(3.2, 2.6, L * 2 - 0.6, 0, 3.3, 0), 1],
        [hull(1.6, -L + 0.4, L - 0.4, 2.0, 1.6, -L + 0.4, L - 0.4, 2.0), 1],
        ...[-1, 0, 1].map(k => [hull(0.5, k * 4.5 - 0.6, k * 4.5 + 0.6, 1.0, 1.6, k * 4.5 - 2.2, k * 4.5 + 2.2, 2.0), 0.9] as Part),
        [box(2.6, 0.2, L * 2 - 1, 0, 4.62, 0), 0.8],
        ...trucks(2.6, 1.9),
      ])
    case 'coal':
      return build([
        [box(3.15, 2.6, L * 2 - 0.4, 0, 2.6, 0), 1],
        [box(2.9, 0.05, L * 2 - 0.8, 0, 3.75, 0), TIRE * 0.6], // load of coal
        ...trucks(2.6, 1.8),
      ])
    case 'tank':
    case 'euTank':
      return build([
        [new CylinderGeometry(1.5, 1.5, L * 2 - 1.4, 16).rotateX(Math.PI / 2).translate(0, 2.65, 0), 1],
        [new CylinderGeometry(1.5, 1.5, 0.1, 16).rotateX(Math.PI / 2).translate(0, 2.65, L - 0.7).scale(1, 1, 1), 1],
        [box(0.9, 0.4, 0.9, 0, 4.25, 0), TRIM],
        [box(1.0, 0.3, L * 2, 0, 1.15, 0), TRIM * 0.4],
        ...trucks(2.6, 1.9),
      ])
    case 'stack':
      return build([
        [box(2.9, 1.2, L * 2 - 0.4, 0, 1.0, 0), TRIM * 0.6], // well car
        [box(2.44, 2.9, 12.19, 0, 2.1, -2.5), 1], // lower 40'
        [box(2.44, 2.9, 16.15, 0, 5.02, -0.5), 0.62], // upper 53'
        ...trucks(2.6, 1.8),
      ])
    case 'autorack':
      return build([[box(3.2, 5.0, L * 2 - 0.3, 0, 3.6, 0), 1], [box(3.22, 4.0, L * 2 - 1.0, 0, 3.7, 0), 0.75], ...trucks(2.6, 2.5)])
    case 'bilevel':
      return build([
        [box(3.2, 4.2, L * 2 - 0.3, 0, 3.0, 0), 1],
        [box(3.22, 0.75, L * 2 - 4, 0, 2.25, 0), GLASS], [box(3.22, 0.75, L * 2 - 4, 0, 3.85, 0), GLASS],
        ...trucks(2.7, 2.6),
      ])
    case 'metro':
      return build([
        [box(2.85, 2.9, L * 2 - 0.3, 0, 2.35, 0), 1],
        [box(2.87, 0.95, L * 2 - 1.5, 0, 2.65, 0), GLASS],
        [box(2.0, 0.12, L * 2 - 1, 0, 3.86, 0), TRIM],
        ...trucks(2.5, 2.4),
      ])
    case 'lrv':
    case 'tram':
      return build([
        [box(2.65, 2.75, L * 2 - 0.3, 0, 1.85, 0), 1],
        [box(2.67, 1.3, L * 2 - 1.2, 0, 2.15, 0), GLASS],
        [hull(1.33, -L - 0.01, -L + 0.4, 1.2, 1.25, -L + 0.2, -L + 0.4, 2.95), GLASS],
        [box(1.8, 0.35, 4, 0, 3.4, -L * 0.4), TRIM], // roof equipment
        [box(0.1, 1.0, 0.1, 0, 4.0, -L * 0.4), TRIM], // pantograph
        [box(2.2, 0.55, 2.4, 0, 0.45, -L + 3), TIRE], [box(2.2, 0.55, 2.4, 0, 0.45, L - 3), TIRE], [box(2.2, 0.55, 2.4, 0, 0.45, 0), TIRE],
      ])
    case 'emu':
      return build([
        [box(2.95, 3.0, L * 2 - 0.3, 0, 2.6, 0), 1],
        [box(2.97, 0.9, L * 2 - 2, 0, 2.9, 0), GLASS],
        [box(0.1, 0.9, 0.1, 0, 4.5, 0), TRIM],
        ...trucks(2.6, 2.8),
      ])
    case 'euLoco':
      return build([
        [box(3.0, 3.1, L * 2 - 0.4, 0, 2.75, 0), 1],
        [hull(1.51, -L + 0.15, -L + 1.1, 2.9, 1.42, -L + 0.45, -L + 1.1, 3.9), GLASS],
        [hull(1.51, L - 1.1, L - 0.15, 2.9, 1.42, L - 1.1, L - 0.45, 3.9), GLASS],
        [box(0.12, 0.9, 1.6, 0, 4.75, -L + 4), TRIM], [box(0.12, 0.9, 1.6, 0, 4.75, L - 4), TRIM],
        ...trucks(2.6, 3.2),
      ])
    case 'euWagon':
    default:
      return build([
        [box(2.9, 0.6, L * 2 - 0.4, 0, 1.25, 0), TRIM * 0.6],
        [box(2.44, 2.6, 12.19, 0, 2.85, -3.4), 1], [box(2.44, 2.6, 6.06, 0, 2.85, 6.5), 0.75],
        ...trucks(2.6, 2.2),
      ])
  }
}

// --- lights ----------------------------------------------------------------------------
const lumN = (r: number, g: number, b: number): [number, number, number] => { const y = 0.2126 * r + 0.7152 * g + 0.0722 * b; return [r / y, g / y, b / y] }
const LC = { head: lumN(1, 0.95, 0.88), led: lumN(0.92, 0.95, 1), tail: lumN(1, 0.04, 0.01), amber: lumN(1, 0.55, 0.05) }

// --- height sampling ----------------------------------------------------------------------
const _ray = new Raycaster()
const _shadowMatrix = new Matrix4()
_ray.firstHitOnly = true
const _top = new Vector3(), _bot = new Vector3()

// The measuring steps back while someone works in the app: the mouse on a control, or typing.
let lastInput = -Infinity
const used = (e: Event): void => { if (e.type !== 'pointermove' || (e as PointerEvent).buttons !== 0) lastInput = performance.now() }
for (const k of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(k, used, { capture: true, passive: true })
const inUse = (): boolean => performance.now() - lastInput < 400

/**
 * Where tiles have changed (become shown or hidden: a finer tile taking over
 * from a coarse one, or the reverse), on a ~100 m grid of lon/lat cells, by a
 * generation number. A road height measured before its cell's last change may
 * have been taken on the tile shown then.
 */
const tileChanges = { gen: 1, cells: new Map<number, number>(), all: 0 }
const CELL = 0.001 // degrees
const cellKey = (lon: number, lat: number): number => (Math.floor(lat / CELL) + 200000) * 400000 + (Math.floor(lon / CELL) + 200000)
function changedSince(lon: number, lat: number, g: number): boolean {
  if (tileChanges.all > g) return true
  return (tileChanges.cells.get(cellKey(lon, lat)) ?? 0) > g
}
const _sph = new Sphere()
function watchTileChanges(tiles: TilesRenderer): () => void {
  const on = (e: { tile?: { engineData?: { boundingVolume?: { getSphere?: (s: Sphere) => void } } } }): void => {
    const bv = e.tile?.engineData?.boundingVolume
    const gen = ++tileChanges.gen
    if (bv?.getSphere == null) { tileChanges.all = gen; return }
    bv.getSphere(_sph) // fills _sph (returns nothing)
    _sph.applyMatrix4(tiles.group.matrixWorld)
    const r = _sph.radius
    // a coarse tile spanning kilometres (or a grid grown too big): everything
    if (r > 4000 || tileChanges.cells.size > 300000) { tileChanges.all = gen; tileChanges.cells.clear(); return }
    const c = ecefToGeo(_sph.center)
    const dLat = r / 111320 + CELL, dLon = r / (111320 * Math.max(0.05, Math.cos(c.lat * DEG))) + CELL
    for (let la = c.lat - dLat; la <= c.lat + dLat; la += CELL) for (let lo = c.lon - dLon; lo <= c.lon + dLon; lo += CELL) tileChanges.cells.set(cellKey(lo, la), gen)
  }
  const t = tiles as unknown as { addEventListener: (k: string, f: typeof on) => void; removeEventListener: (k: string, f: typeof on) => void }
  t.addEventListener('tile-visibility-change', on)
  return () => t.removeEventListener('tile-visibility-change', on)
}

/** Directions to the sky, spread as its light falls on level ground: every second road point takes two of the four and
 *  turns them, and spreadSky joins neighbouring points, so each place on a road is judged by about 9. */
const SKY_RAYS = [0, 1, 2, 3].map(j => { const r = Math.sqrt((j + 0.5) / 4); return { r, up: Math.sqrt(1 - r * r) } })
const _dir = new Vector3()
/** The share of the sky the point `at` sees, by two rays. */
function skyShare(at: Vector3, i: number, tiles: Group): number {
  const { east, north, up } = enu(at)
  let open = 0
  _ray.firstHitOnly = true
  for (let k = 0; k < 2; k++) {
    const j = k * 2 + (i >> 1 & 1), a = 2.399963 * (i + k), { r, up: h } = SKY_RAYS[j]
    _dir.copy(up).multiplyScalar(h).addScaledVector(east, r * Math.cos(a)).addScaledVector(north, r * Math.sin(a))
    _ray.set(at, _dir)
    _ray.far = 900
    if (_ray.intersectObject(tiles, true).length === 0) open++
  }
  return open / 2
}
/** Even out what was measured round point i along its road; walls that hide the sky throw some of its light back. */
function spreadSky(p: Path, i: number): void {
  const n = p.sky.length
  for (let k = Math.max(0, i - 4); k <= Math.min(n - 1, i + 4); k++) {
    let sum = 0, w = 0
    for (let j = Math.max(0, k - 4); j <= Math.min(n - 1, k + 4); j++) {
      const v = p.skyRaw[j]
      if (Number.isNaN(v)) continue
      const g = 5 - Math.abs(j - k)
      sum += v * g; w += g
    }
    if (w > 0) p.sky[k] = 0.2 + 0.8 * sum / w
  }
}

interface Sample { p: Path; i: number; rail: boolean; /** the sun's `gen` its shade was measured at */ sg?: number; /** in frame and within car range at the last sort */ vis?: boolean; /** no tile surface here once all tiles had loaded (still retried): settled for the HUD progress */ bare?: boolean; /** tile-change generation when last measured (see tileChanges): re-measured once a tile over it changes */ g?: number }


// --- materials ----------------------------------------------------------------------------
// Vehicles are lit by real light sources (the atmosphere's sun and sky light,
// in the same units as the post-process lighting of the terrain) with
// physically based materials, and excluded from the post-process lighting by
// a mark in the picture's alpha (MARK_LIT). A per-instance `sunVis` attribute removes direct sun for
// vehicles in a building's shadow (ray cast toward the sun from the street); its second value is the share of the
// sky's light that gets down into the street (rays to the sky, skyShare). Lit by the whole sky, cars at the foot of
// towers stood out as if they glowed (2026-12-24).

/** Alpha every vehicle pixel carries until the terrain lighting has run: "already lit" (atmospherePatch.ts, SnowEffect.ts).
 *  Comparing a second depth render (takram's lighting mask) mixed up road and car where they nearly touch: a road pixel
 *  taken for a car kept its unlit albedo, a blinding square at night. */
const MARK_LIT = '#include <dithering_fragment>\ngl_FragColor.a = 0.25;'
interface Patch { instanceColor: boolean; sunVis: boolean }
function patch<T extends MeshStandardMaterial>(m: T, o: Patch): T {
  m.onBeforeCompile = sh => {
    // the sky's light comes from the light probe, as on the buildings; the reflection map is made from the same probe
    // and is for reflections only (three.js adds its light too: all paint was twice as bright in the shade, near white)
    sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>', MARK_LIT)
      .replace('#include <lights_fragment_maps>', ShaderChunk.lights_fragment_maps.replace('iblIrradiance += getIBLIrradiance( geometryNormal );', ''))
    if (o.sunVis) {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 sunVis;\nvarying vec2 vSunVis;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSunVis = sunVis;')
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vSunVis;')
        .replace('#include <lights_fragment_begin>', ShaderChunk.lights_fragment_begin.replace(
          'getDirectionalLightInfo( directionalLight, directLight );',
          'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= vSunVis.x;'))
        .replace('#include <lights_fragment_end>', `#if defined( RE_IndirectDiffuse )\nirradiance *= vSunVis.y;\n#endif
#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )\nradiance *= vSunVis.y;\n#ifdef USE_CLEARCOAT\nclearcoatRadiance *= vSunVis.y;\n#endif\n#endif\n#include <lights_fragment_end>`)
    }
    if (!o.instanceColor) {
      sh.vertexShader = sh.vertexShader.replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_INSTANCING_COLOR\nvColor = vec4(1.0);\n#endif')
    }
  }
  m.customProgramCacheKey = () => `veh-${o.instanceColor ? 1 : 0}${o.sunVis ? 1 : 0}`
  m.userData.nativePatch = o // read by nativeTraffic.ts
  return m
}

function makeMaterials(): { car: MeshStandardMaterial[]; rail: MeshStandardMaterial[]; stainless: MeshStandardMaterial[]; lit: MeshStandardMaterial[]; litGlass: MeshPhysicalMaterial } {
  const both = { instanceColor: true, sunVis: true }, fixed = { instanceColor: false, sunVis: true }
  const carPaint = patch(new MeshPhysicalMaterial({ vertexColors: true, roughness: 0.38, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.05 }), both)
  const railPaint = patch(new MeshPhysicalMaterial({ vertexColors: true, roughness: 0.68, metalness: 0, clearcoat: 0.12, clearcoatRoughness: 0.5 }), both)
  const stainless = patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.34, metalness: 1 }), both)
  const glass = patch(new MeshPhysicalMaterial({ color: new Color(0.012, 0.014, 0.016), roughness: 0.03, metalness: 0, ior: 1.52 }), fixed)
  const litGlass = patch(new MeshPhysicalMaterial({ color: new Color(0.012, 0.014, 0.016), roughness: 0.03, metalness: 0, ior: 1.52, emissive: new Color(1, 0.86, 0.66), emissiveIntensity: 0 }), fixed)
  const rubber = patch(new MeshStandardMaterial({ color: new Color(0.02, 0.02, 0.022), roughness: 0.88, metalness: 0 }), fixed)
  const metal = patch(new MeshStandardMaterial({ color: new Color(0.62, 0.63, 0.65), roughness: 0.25, metalness: 1 }), fixed)
  const steel = patch(new MeshStandardMaterial({ color: new Color(0.07, 0.055, 0.045), roughness: 0.82, metalness: 0.3 }), fixed)
  const slots = (paint: MeshStandardMaterial, cabin = litGlass): MeshStandardMaterial[] => [paint, glass, rubber, metal, steel, cabin]
  // car cabins are dark at night; only trains have lit passenger saloons
  return { car: slots(carPaint, glass), rail: slots(railPaint), stainless: slots(stainless), lit: [carPaint, railPaint, stainless, glass, litGlass, rubber, metal, steel], litGlass }
}

/** Emissive lamp lenses: vertex colour r = model-front end, g = white lamp;
 *  instance colour = (front-end intensity, rear-end intensity, front end is the head end). */
function lampMaterial(): MeshBasicMaterial {
  const m = new MeshBasicMaterial({ vertexColors: true })
  m.onBeforeCompile = sh => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFlags;\nvarying vec3 vInst;\nvarying vec3 vFwd;\nvarying vec3 vPosV;')
      .replace('#include <color_vertex>', '#include <color_vertex>\nvFlags = color.rgb;\n#ifdef USE_INSTANCING_COLOR\nvInst = instanceColor.rgb;\n#else\nvInst = vec3(0.0);\n#endif')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vPosV = mvPosition.xyz;
        #ifdef USE_INSTANCING
        vFwd = (viewMatrix * modelMatrix * instanceMatrix * vec4(0.0, 0.0, -1.0, 0.0)).xyz;
        #else
        vFwd = (viewMatrix * modelMatrix * vec4(0.0, 0.0, -1.0, 0.0)).xyz;
        #endif`)
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFlags;\nvarying vec3 vInst;\nvarying vec3 vFwd;\nvarying vec3 vPosV;')
      .replace('#include <color_fragment>', `
        float front = step(0.5, vFlags.r);
        float white = step(0.5, vFlags.g);
        float I = mix(vInst.g, vInst.r, front);
        float headEnd = mix(1.0 - vInst.b, vInst.b, front);
        float on = mix(1.0 - headEnd, headEnd, white);
        // Luminance seen from this direction. Headlamps are projectors,
        // I(θ) ≈ I0 cos^14 θ + I1 cos θ over a lens of area A, so L = I/(A cos θ)
        // drops ~30x from on-axis to well off-axis: seen from a drone above
        // they are bright but not blinding. Tail and brake lamps are ~Lambertian.
        // Nothing comes out of the back: a sliver of headlamp over the bonnet fogged the car with glare.
        vec3 outDir = normalize(vFwd) * (front > 0.5 ? 1.0 : -1.0);
        float cosA = dot(outDir, normalize(-vPosV));
        float lobe = white > 0.5 ? 0.032 * smoothstep(0.0, 0.25, cosA) + 0.968 * pow(max(cosA, 0.0), 13.0) : smoothstep(-0.2, 0.2, cosA);
        diffuseColor.rgb = mix(vec3(4.1, 0.16, 0.04), vec3(1.0, 0.93, 0.84), white) * I * on * lobe;`)
      .replace('#include <dithering_fragment>', MARK_LIT)
  }
  m.customProgramCacheKey = () => 'veh-lamp-2'
  return m
}

/** Contact / sun shadow decal: darkens the ground's albedo before the post-process lighting. */
function shadowMaterial(): MeshBasicMaterial {
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  const img = g.createImageData(64, 64)
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    const u = Math.abs(x - 31.5) / 32, v = Math.abs(y - 31.5) / 32
    const d = Math.max(u, v) * 0.6 + Math.hypot(u, v) * 0.4
    const a = Math.max(0, Math.min(1, (1 - d) / 0.35))
    const i = (y * 64 + x) * 4
    img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.round(a * a * (3 - 2 * a) * 255); img.data[i + 3] = 255
  }
  g.putImageData(img, 0, 0)
  const tex = new CanvasTexture(c)
  const m = new MeshBasicMaterial({ color: 0x000000, alphaMap: tex, transparent: true, depthWrite: false, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -8 })
  // each decal's strength rides in its instance colour's r. three only defines
  // USE_INSTANCING_COLOR in the vertex shader, so it is passed on in a varying of our own
  // (testing that define in the fragment shader silently skipped it: every decal drew at
  // full alpha, near-black, even inside building shadow).
  m.onBeforeCompile = sh => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vShadowK;')
      .replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_INSTANCING_COLOR\nvShadowK = instanceColor.r;\n#else\nvShadowK = 1.0;\n#endif')
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vShadowK;')
      .replace('#include <color_fragment>', 'diffuseColor.a *= vShadowK;\ndiffuseColor.rgb = vec3(0.0);')
  }
  m.customProgramCacheKey = () => 'veh-shadow-k'
  return m
}

// --- fleets: one model type = detailed mesh + lamps + far LOD ---------------------------
interface Fleet {
  lod0: InstancedMesh; lamps: InstancedMesh | null; lod1: InstancedMesh
  sun: InstancedBufferAttribute; sun1: InstancedBufferAttribute
  n0: number; n1: number; max0: number; max1: number
  height: number; width: number; length: number
}

function makeFleet(model: Model, lod1Geo: BufferGeometry, mats: MeshStandardMaterial[], farMat: MeshStandardMaterial, lampMat: MeshBasicMaterial, max0: number, max1: number, group: Group): Fleet {
  const sun = new InstancedBufferAttribute(new Float32Array(max0 * 2).fill(1), 2) // sun, share of the sky's light
  model.geo.setAttribute('sunVis', sun)
  const lod0 = new InstancedMesh(model.geo, mats, max0)
  const sun1 = new InstancedBufferAttribute(new Float32Array(max1 * 2).fill(1), 2)
  lod1Geo.setAttribute('sunVis', sun1)
  const lod1 = new InstancedMesh(lod1Geo, farMat, max1)
  let lamps: InstancedMesh | null = null
  if (model.lamps != null) {
    lamps = new InstancedMesh(model.lamps, lampMat, max0)
    lamps.instanceMatrix = lod0.instanceMatrix
    lamps.setColorAt(0, new Color(0, 0, 0))
  }
  lod0.userData.native = 'lit'; lod1.userData.native = 'lit'
  if (lamps != null) lamps.userData.native = 'lamp'
  for (const m of [lod0, lod1, lamps]) {
    if (m == null) continue
    m.frustumCulled = false
    m.count = 0
    group.add(m)
  }
  lod0.setColorAt(0, new Color(1, 1, 1))
  lod1.setColorAt(0, new Color(1, 1, 1))
  return { lod0, lamps, lod1, sun, sun1, n0: 0, n1: 0, max0, max1, height: model.height, width: model.width, length: model.length }
}

const _lampC = new Color()
function putFleet(f: Fleet, m: Matrix4, col: Color, sun: number, sky: number, near: boolean, lampFront: number, lampRear: number, frontIsHead: number): boolean {
  if (near && f.n0 < f.max0) {
    const i = f.n0++
    f.lod0.setMatrixAt(i, m)
    f.lod0.setColorAt(i, col)
    f.sun.setXY(i, sun, sky)
    if (f.lamps != null) f.lamps.setColorAt(i, _lampC.setRGB(lampFront, lampRear, frontIsHead))
    return true
  }
  if (f.n1 < f.max1) {
    const i = f.n1++
    f.lod1.setMatrixAt(i, m)
    f.lod1.setColorAt(i, col)
    f.sun1.setXY(i, sun, sky)
    return true
  }
  return false
}
function flushFleet(f: Fleet): void {
  f.lod0.count = f.n0; f.lod1.count = f.n1
  f.lod0.instanceMatrix.needsUpdate = true; f.lod1.instanceMatrix.needsUpdate = true
  if (f.lod0.instanceColor) f.lod0.instanceColor.needsUpdate = true
  if (f.lod1.instanceColor) f.lod1.instanceColor.needsUpdate = true
  f.sun.needsUpdate = true; f.sun1.needsUpdate = true
  if (f.lamps != null) { f.lamps.count = f.n0; if (f.lamps.instanceColor) f.lamps.instanceColor.needsUpdate = true }
  f.n0 = 0; f.n1 = 0
}

// --- sky reflection map from the sky light probe ----------------------------------------------
export const ENV_W = 64, ENV_H = 32
/** what the vehicles mirror: the sky by the light probe, the ground below. A plain sum over the probe's nine
 *  coefficients, which the native export relies on (nativeTraffic.ts captureVehicleEnv). */
export function buildEnv(probe: LightProbe, sunColor: Color, up: Vector3, data: Float32Array): void {
  const d = new Vector3(), irr = new Vector3()
  const sh = probe.sh
  const upIrr = sh.getIrradianceAt(up, new Vector3()).multiplyScalar(probe.intensity)
  // ground: grey-ish city albedo lit by sky + sun
  const ground = new Vector3(upIrr.x, upIrr.y, upIrr.z).multiplyScalar(0.11 / Math.PI)
  for (let y = 0; y < ENV_H; y++) {
    const th = ((y + 0.5) / ENV_H - 0.5) * Math.PI
    for (let x = 0; x < ENV_W; x++) {
      const ph = ((x + 0.5) / ENV_W - 0.5) * 2 * Math.PI
      d.set(Math.cos(th) * Math.cos(ph), Math.sin(th), Math.cos(th) * Math.sin(ph))
      const el = d.dot(up)
      const i = (y * ENV_W + x) * 4
      if (el > -0.02) {
        sh.getIrradianceAt(d, irr).multiplyScalar(probe.intensity / Math.PI)
        // brighter towards the horizon, as a clear sky is
        const k = 1 + 0.5 * Math.pow(1 - Math.max(0, el), 4)
        data[i] = irr.x * k; data[i + 1] = irr.y * k; data[i + 2] = irr.z * k
      } else {
        const k = Math.min(1, -el * 8)
        data[i] = ground.x * k + upIrr.x / Math.PI * (1 - k) * 0.5; data[i + 1] = ground.y * k + upIrr.y / Math.PI * (1 - k) * 0.5; data[i + 2] = ground.z * k + upIrr.z / Math.PI * (1 - k) * 0.5
      }
      data[i + 3] = 1
    }
  }
  void sunColor
}

// --- component ---------------------------------------------------------------------------
const _m = new Matrix4(), _s = new Matrix4(), _f = new Vector3(), _r = new Vector3(), _u = new Vector3(), _v = new Vector3(), _w = new Vector3()
// group-local -> clip space, this frame: an export waits only for vehicles it will show
const _clip = new Matrix4(), _cv = new Vector3()
const inFrame = (p: { x: number; y: number; z: number }): boolean => {
  _cv.set(p.x, p.y, p.z).applyMatrix4(_clip)
  return _cv.z > -1 && _cv.z < 1 && Math.abs(_cv.x) < 1.15 && Math.abs(_cv.y) < 1.15
}
const UP = new Vector3(0, 0, 1)
const pA = { x: 0, y: 0, z: 0, sun: 1, sky: 1 }, pB = { x: 0, y: 0, z: 0, sun: 1, sky: 1 }

/** Model matrix from a rear and a front point in the local ENU frame (z up). */
function placeBetween(front: { x: number; y: number; z: number }, rear: { x: number; y: number; z: number }, curv: number, out: Matrix4): void {
  _f.set(front.x - rear.x, front.y - rear.y, front.z - rear.z)
  if (_f.lengthSq() < 1e-8) _f.set(0, 1, 0)
  _f.normalize()
  _r.crossVectors(_f, UP)
  if (_r.lengthSq() < 1e-8) _r.set(1, 0, 0)
  _r.normalize()
  _u.crossVectors(_r, _f).normalize()
  const cx = (front.x + rear.x) / 2, cy = (front.y + rear.y) / 2
  const cz = (front.z + rear.z) / 2 - curv * (cx * cx + cy * cy)
  out.set(_r.x, _u.x, -_f.x, cx, _r.y, _u.y, -_f.y, cy, _r.z, _u.z, -_f.z, cz, 0, 0, 0, 1)
}

export interface GroundStatus { /** still working out which road points stand in the shade */ shading?: boolean; /** heights that changed by more than a car's height on re-measuring, counted up */ moves?: number; /** vehicles in view range hidden because their road height isn't measured yet */ unplaced?: number; /** a road height in view moved by more than a car's height on re-measuring (finer tiles arrived) in the last 1.5 s */ refining?: boolean; state: 'off' | 'loading' | 'ready' | 'error'; message: string; errorKind?: OsmErrorKind; /** next retry, ms since epoch */ retryAt?: number; /** waiting to fetch a new area (camera moved away) */ pending: boolean; /** road heights sampled from the tiles so far / total */ hDone: number; hTotal: number; /** road points in view measured before a tile over them changed, not yet re-measured */ provisional?: number; roads: number; rails: number; cars: number; trains: number; trainSpots: { lon: number; lat: number; kind: string; cars: number }[] }
// road points within car range count toward the HUD's placement progress
const NEAR2 = VIEW_ROAD * VIEW_ROAD
let lastMoveAt = -Infinity
export const groundStatus: GroundStatus = { state: 'off', message: '', pending: false, hDone: 0, hTotal: 0, roads: 0, rails: 0, cars: 0, trains: 0, trainSpots: [] }

/**
 * How far to raise a vehicle above the sampled road surface, so a bumpy
 * photogrammetry road doesn't swallow it. Far away the depth buffer is
 * coarser, so the lift grows with distance squared; it stays well under a
 * pixel at every range.
 */
function depthLift(d2Horizontal: number): number {
  const z2 = d2Horizontal + Math.max(0, runtime.agl) ** 2
  const near = (runtime.camera as PerspectiveCamera | null)?.near ?? 1
  return Math.min(1.5, 0.03 + z2 * 6e-7 / Math.max(0.05, near))
}

/** The vehicles' light sources, for the native renderer (nativeTraffic.ts). */
export const vehicleLight: { sun: SunDirectionalLight | null; sky: SkyLightProbe | null; env: WebGLRenderTarget | null; up: Vector3 } = { sun: null, sky: null, env: null, up: new Vector3(0, 0, 1) }

const NEAR_CAR = 320 // m: detailed models within this distance
const NEAR_RAIL = 900
const SHADOW_DIST = 600

export const GroundTraffic: FC = () => {
  const scene = useThree(s => s.scene)
  const gl = useThree(s => s.gl)
  const group = useMemo(() => { const g = new Group(); g.matrixAutoUpdate = false; return g }, [])
  const mats = useMemo(makeMaterials, [])
  const lampMat = useMemo(lampMaterial, [])
  const shadowMat = useMemo(shadowMaterial, [])
  const carFleets = useMemo(() => VEHICLES.map(v => makeFleet(roadModel(v.id), vehicleGeometry(v.id), mats.car, mats.car[0], lampMat, 900, MAX_CARS, group)), [mats, lampMat, group])
  const railFleets = useMemo(() => RAILCARS.map(v => {
    const ms = railPaintKind(v.id) === 'stainless' ? mats.stainless : mats.rail
    return makeFleet(rollingStockModel(v.id, v.len), railGeometry(v.id), ms, ms[0], lampMat, 500, MAX_RAILCARS, group)
  }), [mats, lampMat, group])
  const shadows = useMemo(() => {
    const geo = new PlaneGeometry(1, 1)
    const mk = (): InstancedMesh => { const m = new InstancedMesh(geo, shadowMat, 6000); m.frustumCulled = false; m.count = 0; m.setColorAt(0, new Color(1, 1, 1)); m.renderOrder = -1; m.userData.native = 'decal'; group.add(m); return m }
    return { ao: mk(), sun: mk(), nAo: 0, nSun: 0 }
  }, [shadowMat, group])
  const pmrem = useMemo(() => new PMREMGenerator(gl), [gl])
  const envOf = useRef([0, 1, 2, 3].map(() => new Vector3())) // the light the map was made from
  const envRT = useRef<WebGLRenderTarget | null>(null)
  const envData = useMemo(() => new Float32Array(ENV_W * ENV_H * 4), [])
  const envTex = useMemo(() => { const t = new DataTexture(envData, ENV_W, ENV_H, RGBAFormat, FloatType); t.mapping = EquirectangularReflectionMapping; return t }, [envData])
  const sunRef = useRef<SunDirectionalLight>(null)
  const skyRef = useRef<SkyLightProbe>(null)
  const lastSun = useRef(new Vector3())
  // which road points stand in the shade: `gen` counts the sun's moves, `left` points still to look at
  const shade = useRef({ gen: 0, at: 0, left: 0 })
  // The editor's idle time. Measuring every road again without end, and placing every car again for a picture that
  // hadn't changed, took over 40% of the main thread while paused: sliders and typing waited for it.
  // `pass`: the tile changes seen when this pass over the road points began, `open`: it left points to try again
  const rest = useRef({ pass: -1, open: true })
  const placed = useRef<{ key: unknown[]; lights: number }>({ key: [], lights: 0 })
  // counts changes to the road heights and their shade; the vehicles follow a few times a second where the
  // picture shows the road, less often where it doesn't (there the first measuring of a city goes on for minutes)
  const heights = useRef({ n: 0, seen: false, used: 0, at: 0 })
  // how far lamps shine through the air: changes with every step of the haze slider
  const clear = useRef({ vis: 0, at: 0 })
  const changed = (s: Sample): void => { heights.current.n++; if (s.vis === true) heights.current.seen = true }

  const net = useRef<Network | null>(null)
  const cache = useRef(new Map<string, Network>())
  const fetching = useRef<{ key: string; ctl: AbortController } | null>(null)
  const retryAt = useRef(0)
  const failures = useRef(0) // consecutive failed OpenStreetMap requests
  const want = useRef<{ lon: number; lat: number; since: number } | null>(null)
  const samples = useRef<Sample[]>([])
  const cursor = useRef(0)
  // looking for a saved area with traffic off: one at a time, and where there was none
  const looking = useRef(false)
  const notStored = useRef<{ lon: number; lat: number } | null>(null)
  // Heights measured on a coarse tile can be far off (Chicago 2026-12-18:
  // roads 330 m up and 25 m under the street, cars floating at the camera's
  // height for ~2 min, until the next full pass, ~100 s at 36k points, reached
  // them). When finer tiles take over an area, a pass re-measures only the
  // points under them, nearest in view first. 0 none, 1 wanted (forces a
  // re-sort), 2 running
  const recheck = useRef(0)
  const wasBusy = useRef(false)
  const provVis = useRef(0)
  const changes = useRef<{ tiles: unknown; off: (() => void) | null; seen: number }>({ tiles: null, off: null, seen: 0 })
  useEffect(() => () => changes.current.off?.(), [])
  const sortCenter = useRef({ x: Infinity, y: Infinity })
  const sortHeading = useRef(new Vector3())
  const dirty = useRef(new Set<Path>())
  const groundRef = useRef<number | null>(null)
  const trains = useRef<TrainState[]>([])

  useEffect(() => {
    scene.add(group)
    return () => { scene.remove(group); fetching.current?.ctl.abort() }
  }, [scene, group])
  useEffect(() => () => { pmrem.dispose(); envRT.current?.dispose() }, [pmrem])

  const adopt = (n: Network): void => {
    net.current = n
    geoToECEF(n.lon0, n.lat0, 0, _v)
    const { east, north, up } = enu(_v)
    group.matrix.makeBasis(east, north, up).setPosition(_v)
    group.matrixWorld.copy(group.matrix)
    group.updateMatrixWorld(true)
    const s: Sample[] = []
    for (const r of n.roads) for (let i = 0; i < r.x.length; i++) if (r.gap[i] === 0) s.push({ p: r, i, rail: false })
    for (const r of n.rails) for (let i = 0; i < r.x.length; i++) if (r.gap[i] === 0) s.push({ p: r, i, rail: true })
    samples.current = s
    groundStatus.hTotal = 1; groundStatus.hDone = 0 // real counts at the first distance sort
    cursor.current = s.length // forces a distance sort (and HUD counts) on the next frame
    for (const p of [...n.roads, ...n.rails]) dirty.current.add(p)
    cityNet.net = n
    cityNet.enuToWorld.copy(group.matrix)
    cityNet.urban = urbanDensity(n, RADIUS.minor)
    cityNet.version++
    groundStatus.roads = n.roads.length
    groundStatus.rails = n.rails.length
    groundStatus.state = 'ready'
    groundStatus.message = `${n.stats.roadKm.toFixed(0)} km of road · ${n.stats.railKm.toFixed(0)} km of track · ${n.stats.stations} stops`
    runtime.osmCredit = '© OpenStreetMap contributors'
  }

  useFrame(() => {
    const { project, ui } = getState()
    const cam = runtime.camera as PerspectiveCamera | null
    if (cam == null) return
    const v = runtime.values
    const dCars = v.cars ?? 0, dTransit = v.transit ?? 0, dFreight = v.freight ?? 0
    const wanted = dCars > 0.001 || dTransit > 0.001 || dFreight > 0.001
    // Fast mode leaves the traffic out (it was a third of the frame there). Exports always have it, whatever the
    // preview shows, and it runs on the shot's clock, so every car is where Final shows it.
    // and with no 3D map loaded there is no street to put it on (it used to drive over the empty sea)
    const on = wanted && runtime.tiles != null && (runtime.exportMode || ui.exporting || ui.previewMode !== 'fast')
    // the road network also drives street lighting and lit windows at night,
    // so it loads after dusk even with traffic switched off
    const forLights = (project.cityLights ?? 1) > 0 && runtime.sunElevation < 4
    runtime.groundTraffic = on && net.current != null
    // by day with traffic off the map still tells water, streets and built-up areas (without it rivers and
    // harbours were drawn as plain grey ground), but only an area this computer already has: no downloads for it
    const mapOnly = !wanted && !forLights
    // a render keeps the area it started with, but may still load it before its first frame (exporter.ts settleGround)
    const mayLoad = !runtime.exportMode || runtime.groundSnap
    const turnOff = (): void => {
      placed.current.key = []
      headlights.n = 0
      group.visible = false
      groundStatus.state = 'off'; groundStatus.cars = 0; groundStatus.trains = 0
      runtime.osmCredit = ''
      cityNet.active = false
    }
    if (mapOnly && runtime.tiles == null) { groundStatus.pending = false; turnOff(); return }
    cityNet.active = true
    const now = performance.now()
    const camGeo = ecefToGeo(cam.position)
    // fixed in the world (the live AGL ray hits roofs and trees): see stableGround
    const gStable = stableGround(camGeo.lon, camGeo.lat, camGeo.alt, runtime.agl, !runtime.exportMode || runtime.groundSnap, runtime.tilesBusy?.() === false)
    if (gStable != null) groundRef.current = gStable
    const fallback = groundRef.current ?? (v.tAlt ?? 0)

    // --- area: around the middle of camera and subject ---
    // (a subject far from the camera, e.g. left behind after a jump, would put
    // the middle somewhere neither can see: then load around the camera)
    let midLon = (camGeo.lon + (v.tLon ?? camGeo.lon)) / 2, midLat = (camGeo.lat + (v.tLat ?? camGeo.lat)) / 2
    if (distanceMeters(camGeo.lon, camGeo.lat, v.tLon ?? camGeo.lon, v.tLat ?? camGeo.lat) > 2000) { midLon = camGeo.lon; midLat = camGeo.lat }
    const cur = net.current
    const far = cur == null || distanceMeters(cur.lon0, cur.lat0, midLon, midLat) > 1300
    // back over the area in use after a failed download elsewhere: the failure no longer applies
    if (!far && groundStatus.state === 'error') groundStatus.state = 'ready'
    // the area from this computer's store, never from the servers
    const none = notStored.current != null && distanceMeters(notStored.current.lon, notStored.current.lat, midLon, midLat) < 300
    const lookStored = (): void => {
      looking.current = true
      storedNetwork(midLon, midLat, project.trafficSeed * 7919).then(n => {
        if (n == null || distanceMeters(n.lon0, n.lat0, midLon, midLat) > 1300) notStored.current = { lon: midLon, lat: midLat }
        else { cache.current.set(networkKey(midLon, midLat), n); if (cache.current.size > 4) cache.current.delete(cache.current.keys().next().value!); adopt(n) }
      }).catch(() => { notStored.current = { lon: midLon, lat: midLat } }).finally(() => { looking.current = false })
    }
    // an area already held in memory or stored on this computer costs nothing: use it even while downloads
    // are backing off (after a failed download elsewhere its streets and cars were missing for minutes, in renders too)
    const backingOff = far && mayLoad && now <= retryAt.current && fetching.current == null
    if (backingOff) {
      const hit = [...cache.current.values()].find(n => distanceMeters(n.lon0, n.lat0, midLon, midLat) < 1300)
      if (hit != null) { adopt(hit); groundStatus.state = 'ready' }
      else if (!none && !looking.current && !mapOnly) lookStored()
    }
    if (mapOnly && far) {
      groundStatus.pending = runtime.groundSnap && !none
      if (!none && !looking.current && mayLoad) lookStored()
      turnOff()
      return
    }
    groundStatus.pending = far && mayLoad && fetching.current == null && (backingOff ? !none : groundStatus.state !== 'error')
    if (far && mayLoad && now > retryAt.current) {
      if (want.current == null || distanceMeters(want.current.lon, want.current.lat, midLon, midLat) > 150) want.current = { lon: midLon, lat: midLat, since: now }
      else if (now - want.current.since > 900 && fetching.current == null) {
        const key = networkKey(midLon, midLat)
        const hit = [...cache.current.entries()].find(([, n]) => distanceMeters(n.lon0, n.lat0, midLon, midLat) < 1300)
        if (hit != null) adopt(hit[1])
        else {
          const ctl = new AbortController()
          fetching.current = { key, ctl }
          groundStatus.state = 'loading'; groundStatus.message = 'Loading roads and railways from OpenStreetMap… (the free servers can take up to a minute; the area is then kept for good)'
          fetchNetwork(midLon, midLat, project.trafficSeed * 7919, ctl.signal).then(n => {
            failures.current = 0
            cache.current.set(key, n)
            if (cache.current.size > 4) cache.current.delete(cache.current.keys().next().value!)
            adopt(n)
          }).catch((e: unknown) => {
            if ((e as Error).name === 'AbortError') return
            // back off: 1, 2, 4, 8 … up to 15 minutes, or longer if the server asked
            const err = e as Partial<OsmError> & Error
            failures.current++
            const wait = Math.max(Math.min(15 * 60000, 60000 * 2 ** (failures.current - 1)), err.retryAfterMs ?? 0)
            retryAt.current = performance.now() + wait
            groundStatus.state = 'error'
            groundStatus.errorKind = err.kind ?? 'other'
            groundStatus.retryAt = Date.now() + wait
            groundStatus.message = err.message ?? String(e)
          }).finally(() => { fetching.current = null })
        }
      }
    }
    const n = net.current
    if (n == null) { group.visible = false; headlights.n = 0; return }
    if (groundStatus.state === 'off') { groundStatus.state = 'ready'; runtime.osmCredit = '© OpenStreetMap contributors' }
    // with traffic off the road heights are still measured: the city lights stand on them
    // (without them the lit floors started at whatever the camera was over, a roof often enough)
    group.visible = on
    if (!on && !forLights) {
      placed.current.key = []
      headlights.n = 0
      // Fast mode by day, or traffic off: the network stays loaded for Final and exports, its heights are measured when they need them
      groundStatus.cars = 0; groundStatus.trains = 0; groundStatus.unplaced = 0; groundStatus.provisional = 0; groundStatus.refining = false
      groundStatus.hTotal = 0; groundStatus.hDone = 0; cursor.current = samples.current.length
      return
    }

    // --- sun, sky light and reflections ---
    const sunL = sunRef.current, sky = skyRef.current
    const { up: upW } = enu(cam.position)
    const sunDir = sunL?.sunDirection ?? new Vector3(0, 0, 1)
    const sunElev = Math.asin(Math.max(-1, Math.min(1, sunDir.dot(upW))))
    // The light probe samples atmospheric irradiance at its world position.
    // At ECEF (0, 0, 0) it samples inside the Earth and contributes no sky light.
    const samplePosition = geoToECEF(camGeo.lon, camGeo.lat, groundRef.current ?? camGeo.alt)
    if (sunL != null) {
      sunL.target.position.copy(samplePosition)
      sunL.target.updateMatrixWorld()
      sunL.update()
      // the volumetric clouds' shadow isn't available to forward lights: approximate by coverage
      const cov = v.coverage ?? 0
      sunL.intensity = (1 - 0.85 * Math.pow(cov, 1.6)) * (1 - 0.8 * (v.fog ?? 0)) * (1 - 0.6 * (v.rain ?? 0))
    }
    if (sky != null) {
      sky.position.copy(samplePosition)
      sky.updateMatrixWorld()
      sky.update()
    }
    // the map the vehicles mirror follows the light: a sunrise in a timelapse doubles it within a few frames
    let shifted = 1
    if (sky != null && envRT.current != null) {
      const c = sky.sh.coefficients, was = envOf.current
      let sum = 0, off = 0
      for (let k = 0; k < 4; k++) { sum += Math.abs(was[k].x) + Math.abs(was[k].y) + Math.abs(was[k].z); off += Math.abs(c[k].x - was[k].x) + Math.abs(c[k].y - was[k].y) + Math.abs(c[k].z - was[k].z) }
      shifted = off / Math.max(sum, 1e-12)
    }
    if (sky != null && (shifted > 0.02 ? runtime.exportMode || runtime.frameCounter % 6 === 0 || envRT.current == null : shifted > 0.0005 && runtime.frameCounter % 60 === 0)) {
      for (let k = 0; k < 4; k++) envOf.current[k].copy(sky.sh.coefficients[k])
      buildEnv(sky, sunL?.color ?? new Color(), upW, envData)
      envTex.needsUpdate = true
      const rt = pmrem.fromEquirectangular(envTex)
      const first = envRT.current == null
      envRT.current?.dispose()
      envRT.current = rt
      for (const m of mats.lit) { m.envMap = rt.texture; if (first) m.needsUpdate = true }
    }
    vehicleLight.sun = sunL; vehicleLight.sky = sky; vehicleLight.env = envRT.current; vehicleLight.up.copy(upW)
    mats.litGlass.emissiveIntensity = runtime.sunElevation < 4 ? 60 * CD_TO_UNITS * Math.min(1, (4 - runtime.sunElevation) / 8) : 0

    // --- refine heights (and sun visibility) from the tiles: nearest vertices first ---
    const toLocal = (lon: number, lat: number): [number, number] => [(lon - n.lon0) * DEG * R_EARTH * Math.cos(n.lat0 * DEG), (lat - n.lat0) * DEG * R_EARTH]
    const [cx, cy] = toLocal(camGeo.lon, camGeo.lat)
    const sunMoved = lastSun.current.angleTo(sunDir) > 0.01
    if (sunMoved) { lastSun.current.copy(sunDir); shade.current.gen++; shade.current.at = 0; shade.current.left = samples.current.length } // the roads in the picture first
    const busyNow = runtime.tilesBusy()
    if (runtime.tiles != null && changes.current.tiles !== runtime.tiles) {
      changes.current.off?.()
      changes.current = { tiles: runtime.tiles, off: watchTileChanges(runtime.tiles), seen: tileChanges.gen }
    }
    // tiles changed since the last pass and loading has paused: re-measure what they cover
    if (tileChanges.gen !== changes.current.seen && !busyNow && (wasBusy.current || recheck.current === 0)) {
      changes.current.seen = tileChanges.gen
      recheck.current = 1; cursor.current = samples.current.length
    }
    wasBusy.current = busyNow
    const sh0 = shade.current
    if (runtime.tiles != null && samples.current.length > 0) {
      cam.getWorldDirection(_w)
      const moved = Math.hypot(cx - sortCenter.current.x, cy - sortCenter.current.y) > 350 || sortHeading.current.dot(_w) < 0.85
      const through = cursor.current >= samples.current.length
      const resting = through && !runtime.exportMode && !busyNow && recheck.current === 0 && !rest.current.open && rest.current.pass === tileChanges.gen
      if (moved || (through && !resting)) {
        rest.current = { pass: tileChanges.gen, open: false }
        sortHeading.current.copy(_w)
        const toClip = _s.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(group.matrixWorld)
        const keyed = samples.current.map(s => {
          const x = s.p.x[s.i], y = s.p.y[s.i]
          _v.set(x, y, s.p.h[s.i]).applyMatrix4(toClip)
          const visible = _v.z > -1 && _v.z < 1 && Math.abs(_v.x) < 1.25 && Math.abs(_v.y) < 1.25
          const d = (x - cx) ** 2 + (y - cy) ** 2
          s.vis = visible && d <= NEAR2
          return { s, d, visible }
        })
        sortCenter.current = { x: cx, y: cy }
        // a re-measuring pass ends when it has gone through every point; a wanted one starts here
        recheck.current = recheck.current === 1 ? 2 : recheck.current === 2 && cursor.current >= samples.current.length ? 0 : recheck.current
        keyed.sort((a, b) => Number(b.visible) - Number(a.visible) || a.d - b.d)
        samples.current = keyed.map(k => k.s)
        cursor.current = 0
        if (sh0.left > 0) { sh0.at = 0; sh0.left = keyed.length } // a new order: from the start again, or points are missed
        // progress shown in the HUD: road points in frame within car range
        let nt = 0, nd = 0
        let pv = 0
        const cl = Math.cos(n.lat0 * DEG)
        for (const k of keyed) {
          if (k.s.vis !== true) continue
          nt++; if (!Number.isNaN(k.s.p.raw[k.s.i]) || k.s.bare === true) nd++
          if (!Number.isNaN(k.s.p.raw[k.s.i]) && changedSince(n.lon0 + k.s.p.x[k.s.i] / (R_EARTH * cl) / DEG, n.lat0 + k.s.p.y[k.s.i] / R_EARTH / DEG, k.s.g ?? 0)) pv++
        }
        groundStatus.hTotal = nt; groundStatus.hDone = nd
        provVis.current = pv
      }
      const t0 = performance.now()
      const alone = runtime.exportMode || sh0.left === 0 || runtime.frameCounter % 2 === 1 || groundStatus.hDone < groundStatus.hTotal || provVis.current > 0
      // sample faster until the nearby roads are placed, then trickle
      // (an export waiting for heights gets most of the frame: its renders are thrown away)
      const budget = runtime.exportMode ? (runtime.exportSettling ? 250 : 10) : inUse() ? 1 : groundStatus.hDone < groundStatus.hTotal || groundStatus.refining === true || provVis.current > 0 ? 8 : 3
      const cosLat = Math.cos(n.lat0 * DEG)
      while (alone && cursor.current < samples.current.length && performance.now() - t0 < budget) {
        const s = samples.current[cursor.current++]
        const lon = n.lon0 + s.p.x[s.i] / (R_EARTH * cosLat) / DEG, lat = n.lat0 + s.p.y[s.i] / R_EARTH / DEG
        // re-measuring pass: only the points a tile changed over since (and any never measured)
        const stale = !Number.isNaN(s.p.raw[s.i]) && changedSince(lon, lat, s.g ?? 0)
        // (in the editor every pass: nothing over the others has changed since they were measured)
        if ((recheck.current === 2 || !runtime.exportMode) && !stale && !Number.isNaN(s.p.raw[s.i])) continue
        geoToECEF(lon, lat, 9000, _top); geoToECEF(lon, lat, -600, _bot)
        _ray.set(_top, _bot.sub(_top).normalize())
        _ray.far = 12000
        // A ray from above hits the top of whatever stands over the road
        // first: a docked ship, a crane, tree canopy, an overpass. Photogrammetry
        // is a shell, so the ray comes out again and the LAST hit is the ground.
        // On bridges and viaducts the deck is the top hit, mostly: all of them are
        // kept, and the road's course decides (roadLevels).
        _ray.firstHitOnly = false
        const hits = _ray.intersectObject(runtime.tiles.group, true)
        if (hits.length === 0) {
          // Nothing under this road point (a gap in the tiles). Once the tiles
          // have all loaded, count it as settled so the HUD's progress can
          // finish (it used to sit at 99% forever); keep retrying it.
          if (s.bare !== true && Number.isNaN(s.p.raw[s.i]) && !runtime.tilesBusy()) { s.bare = true; s.p.gap[s.i] = 1; dirty.current.add(s.p); changed(s); if (s.vis === true) groundStatus.hDone++ }
          // nothing to re-measure against: counts as checked (an export would wait on it otherwise)
          if (stale) { s.g = tileChanges.gen; if (s.vis === true) provVis.current-- }
          if (s.bare !== true && Number.isNaN(s.p.raw[s.i])) rest.current.open = true
          continue
        }
        if (s.bare === true) { s.bare = false; s.p.gap[s.i] = 0; if (s.vis === true && Number.isNaN(s.p.raw[s.i])) groundStatus.hDone-- }
        const before = s.p.levels.get(s.i), h = setLevels(s.p, s.i, hits.map(q => ecefToGeo(q.point).alt)), after = s.p.levels.get(s.i)
        const same = before === after || (before != null && after != null && before.length === after.length && before.every((q, k) => q === after[k]))
        if (Number.isNaN(s.p.raw[s.i])) { s.p.sampled++; if (s.vis === true) groundStatus.hDone++ }
        // a coarse tile measured first and a finer one has since loaded: the
        // cars there are settling onto the real road (shown in the HUD)
        else if (s.vis === true && Math.abs(h - s.p.raw[s.i]) > 2.5) lastMoveAt = performance.now()
        if (stale && s.vis === true) provVis.current--
        if (Math.abs(h - s.p.raw[s.i]) > 2.5) groundStatus.moves = (groundStatus.moves ?? 0) + 1
        s.g = tileChanges.gen
        if (h === s.p.raw[s.i] && same) continue
        s.p.raw[s.i] = h
        dirty.current.add(s.p)
        changed(s)
        s.sg = -1; shade.current.left = samples.current.length // look for its shade again, once its height is settled
      }
    }
    for (const p of dirty.current) filterHeights(p, (p as { kind?: string }).kind != null ? 0.035 : 0.09, fallback)
    dirty.current.clear()
    // Is the sun blocked at each road point (buildings, terrain)? Asked again when its height or the sun changes:
    // it used to be asked only along with the height, so after a new time of day cars shone in the shade.
    // In a render a moving sun is followed frame by frame for the points in the picture.
    const sh = shade.current
    // (in the editor in turns with the heights, not both in one frame)
    const turn = runtime.exportMode || runtime.frameCounter % 2 === 0 || cursor.current >= samples.current.length
    if (!turn) groundStatus.shading = sh.left > 0
    else if (runtime.tiles != null && samples.current.length > 0 && sh.left > 0) {
      const list = samples.current, t0 = performance.now(), cosLat = Math.cos(n.lat0 * DEG)
      const whole = runtime.exportMode && !runtime.exportSettling
      if (whole) sh.at = 0
      const budget = runtime.exportSettling ? 250 : whole ? 400 : inUse() ? 1 : 3
      groundStatus.shading = false
      while (sh.left > 0 && performance.now() - t0 < budget) {
        if (sh.at >= list.length) sh.at = 0
        const s = list[sh.at]
        if (whole && s.vis !== true) break
        sh.at++; sh.left--
        if (s.sg === sh.gen || Number.isNaN(s.p.raw[s.i])) continue
        const near = Math.hypot(s.p.x[s.i] - cx, s.p.y[s.i] - cy) < 2500
        // from just above the filtered surface
        geoToECEF(n.lon0 + s.p.x[s.i] / (R_EARTH * cosLat) / DEG, n.lat0 + s.p.y[s.i] / R_EARTH / DEG, (Number.isFinite(s.p.h[s.i]) ? s.p.h[s.i] : s.p.raw[s.i]) + 2.0, _top)
        // how much sky it sees: once for every height, wherever the sun is (every second point: a ray takes up to 1 ms)
        if (near && s.i % 2 === 0 && (s.sg === -1 || Number.isNaN(s.p.skyRaw[s.i]))) {
          const share = skyShare(_top, s.i, runtime.tiles.group)
          if (share !== s.p.skyRaw[s.i]) { s.p.skyRaw[s.i] = share; spreadSky(s.p, s.i); changed(s) }
        }
        s.sg = sh.gen
        if (sunElev > 0 && near) {
          _ray.firstHitOnly = true
          _ray.set(_top, sunDir)
          _ray.far = 2500
          const lit = _ray.intersectObject(runtime.tiles.group, true).length > 0 ? 0 : 1
          if (lit !== s.p.sun[s.i]) { s.p.sun[s.i] = lit; changed(s) }
        } else {
          const lit = sunElev > 0 ? 1 : 0
          if (lit !== s.p.sun[s.i]) { s.p.sun[s.i] = lit; changed(s) }
        }
      }
      groundStatus.shading = sh.left > 0
    } else groundStatus.shading = false
    if (runtime.tiles == null) for (const p of [...n.roads, ...n.rails]) if (p.sampled === 0 && p.h[0] !== fallback) p.h.fill(fallback)
    if (!on) {
      placed.current.key = []
      headlights.n = 0
      groundStatus.cars = 0; groundStatus.trains = 0; groundStatus.unplaced = 0
      groundStatus.provisional = Math.max(0, provVis.current)
      groundStatus.refining = performance.now() - lastMoveAt < 1500
      return
    }

    // road & rail clock: timeline time scaled by the (keyframable) speed multiplier
    const t = integratedTime(project.tracks, 'groundSpeed', runtime.exportMode ? runtime.exportTime : ui.time, runtime.values.groundSpeed ?? 1) + 3600 // start mid-flow
    const seed = project.trafficSeed * 7919
    const curv = 1 / (2 * R_EARTH)

    // --- lights setup (same model as aircraft lights) ---
    const vis = lightVisibilityM(v)
    const beta = 3.912 / vis
    const H = runtime.composer?.inputBuffer?.height ?? 1080
    const omegaPx = Math.pow((2 * Math.tan((cam.fov * Math.PI) / 360)) / H, 2)
    const lightScale = CD_TO_UNITS / omegaPx
    // A lamp is drawn once: as its lens mesh while that covers ~2 px or more,
    // as a point source (exact energy, no aliasing) once it is sub-pixel.
    const focalPx = H / (2 * Math.tan((cam.fov * Math.PI) / 360))
    const meshShare = (dist: number, near: number): number => dist >= near ? 0 : Math.max(0, Math.min(1, 0.2 * focalPx / Math.max(dist, 1) - 1))
    let spriteK = 1
    const viewInv = cam.matrixWorldInverse
    const groupInv = _s.copy(group.matrixWorld).invert()
    const camLocal = _w.copy(cam.position).applyMatrix4(groupInv)
    const camX = camLocal.x, camY = camLocal.y, camZ = camLocal.z
    // sun direction in the local frame, for shadow decals
    const sunLocal = _v.copy(sunDir).transformDirection(groupInv)
    const sunHx = sunLocal.x, sunHy = sunLocal.y
    const sunHz = Math.max(0.05, sunLocal.z)
    const sunHLen = Math.hypot(sunHx, sunHy) || 1
    const shadowK = sunL != null ? Math.max(0, Math.min(1, sunElev * 180 / Math.PI / 6)) * sunL.intensity : 0
    let nL = skyTraffic.nLights
    // the same moment from the same place: every vehicle, shadow and lamp is where the last frame put it
    if (!runtime.exportMode) {
      const hc = heights.current
      if (hc.used !== hc.n && now - hc.at > (hc.seen ? 200 : 500)) { hc.used = hc.n; hc.seen = false; hc.at = now }
      if (clear.current.vis !== vis && now - clear.current.at > 200) clear.current = { vis, at: now }
      const key = [n, seed, runtime.tiles, hc.used, t, dCars, dTransit, dFreight, clear.current.vis, v.rain, v.fog, H, runtime.sunElevation, sunDir.x, sunDir.y, sunDir.z, sunL?.intensity, runtime.agl, cam.near, nL, ...cam.matrixWorld.elements, ...cam.projectionMatrix.elements]
      const was = placed.current.key
      if (was.length === key.length && key.every((k, i) => k === was[i])) {
        skyTraffic.nLights = placed.current.lights
        groundStatus.provisional = Math.max(0, provVis.current)
        groundStatus.refining = performance.now() - lastMoveAt < 1500
        return
      }
      placed.current.key = key
    } else placed.current.key = []
    headlights.n = 0
    headlights.toWorld.copy(group.matrixWorld)
    headlights.beta = beta
    headlights.cdUnits = CD_TO_UNITS
    const lightsOn = (runtime.sunElevation < 8 || (v.rain ?? 0) > 0.3 || (v.fog ?? 0) > 0.3)
    const addLight = (lx: number, ly: number, lz: number, fx: number, fy: number, fz: number, I0: number, beam: number, I1: number, c: [number, number, number], back = false): void => {
      if (nL >= MAX_LIGHTS) return
      const dx = camX - lx, dy = camY - ly, dz = camZ - lz
      const d = Math.hypot(dx, dy, dz)
      if (d < 1) return
      let cosA = (dx * fx + dy * fy + dz * fz) / d
      if (back) cosA = -cosA
      if (cosA <= 0) return
      const I = (I0 * Math.pow(cosA, beam) + I1 * cosA) * spriteK
      if (I <= 0) return
      const E = (I * Math.exp(-beta * d)) / (d * d)
      const rad = E * lightScale
      if (rad < 2e-9) return
      _v.set(lx, ly, lz).applyMatrix4(group.matrixWorld).applyMatrix4(viewInv)
      if (_v.z > -1) return
      skyTraffic.lightPos[nL * 3] = _v.x; skyTraffic.lightPos[nL * 3 + 1] = _v.y; skyTraffic.lightPos[nL * 3 + 2] = _v.z
      skyTraffic.lightRad[nL * 3] = rad * c[0]; skyTraffic.lightRad[nL * 3 + 1] = rad * c[1]; skyTraffic.lightRad[nL * 3 + 2] = rad * c[2]
      nL++
    }
    const lampPair = (m: Matrix4, half: number, y: number, z: number, I0: number, beam: number, I1: number, c: [number, number, number], back: boolean, dist: number): void => {
      const e = m.elements
      const fx = -e[8], fy = -e[9], fz = -e[10]
      if (dist > 250) {
        _v.set(0, y, z).applyMatrix4(m)
        addLight(_v.x, _v.y, _v.z, fx, fy, fz, I0 * 2, beam, I1 * 2, c, back)
        return
      }
      for (const s of [-1, 1]) {
        _v.set(s * half, y, z).applyMatrix4(m)
        addLight(_v.x, _v.y, _v.z, fx, fy, fz, I0, beam, I1, c, back)
      }
    }
    /** contact shadow under the vehicle + sun shadow cast away from the sun */
    const castShadows = (m: Matrix4, len: number, wid: number, hgt: number, sunVis: number, dist: number): void => {
      if (dist > SHADOW_DIST) return
      const e = m.elements
      const fx = -e[8], fy = -e[9]
      const fl = Math.hypot(fx, fy) || 1
      const ux = fx / fl, uy = fy / fl // forward (horizontal)
      const rx = uy, ry = -ux // right
      const cx0 = e[12], cy0 = e[13], cz0 = e[14] + 0.12
      const fade = 1 - Math.max(0, (dist - SHADOW_DIST * 0.7) / (SHADOW_DIST * 0.3))
      if (shadows.nAo < 6000) {
        _shadowMatrix.set(ux * (len + 0.6), rx * (wid + 0.5), 0, cx0, uy * (len + 0.6), ry * (wid + 0.5), 0, cy0, 0, 0, 1, cz0, 0, 0, 0, 1)
        // PlaneGeometry is in XY; map its x to forward, y to right
        shadows.ao.setMatrixAt(shadows.nAo, _shadowMatrix)
        shadows.ao.setColorAt(shadows.nAo, _lampC.setRGB(0.6 * fade, 0, 0))
        shadows.nAo++
      }
      const k = shadowK * sunVis * fade
      if (k > 0.02 && shadows.nSun < 6000) {
        const L = Math.min(40, hgt / sunHz) // shadow length of the roof edge
        // The footprint swept along the shadow (sx, sy), as a slanted decal: one side the car's length, the other its
        // width, and the shadow added to the side it leaves the car from (t: how much it leaves over the ends). Widened
        // along the car's axes instead, or boxed in along the sun's, a diagonal sun made dark squares of it.
        const sx = -sunHx / sunHLen * L, sy = -sunHy / sunHLen * L
        const sf = sx * ux + sy * uy, sr = sx * rx + sy * ry
        const ends = (wid * sf) ** 2, sides = (len * sr) ** 2, t = ends / (ends + sides || 1)
        const tf = t * Math.sign(sf), tr = (1 - t) * Math.sign(sr)
        const lenS = len + 0.4, widS = wid + 0.4
        _shadowMatrix.set(ux * lenS + sx * tf, rx * widS + sx * tr, 0, cx0 + sx / 2, uy * lenS + sy * tf, ry * widS + sy * tr, 0, cy0 + sy / 2, 0, 0, 1, cz0, 0, 0, 0, 1)
        shadows.sun.setMatrixAt(shadows.nSun, _shadowMatrix)
        shadows.sun.setColorAt(shadows.nSun, _lampC.setRGB(0.78 * k, 0, 0))
        shadows.nSun++
      }
    }

    // --- road vehicles ---
    const col = new Color()
    let carsDrawn = 0
    let unplaced = 0
    _clip.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(group.matrixWorld)
    setPicture(_clip)
    const LH = CD_TO_UNITS
    if (dCars > 0.001) {
      const dens = Math.pow(dCars, 1.2)
      // junction lanes are simulated per density step (an animated density
      // re-simulates them only when it crosses a step)
      const dq = Math.round(dCars * 40) / 40
      const jamQ = (motor: boolean): number => (motor ? 1 - 0.55 * Math.pow(dq, 2.5) : 1 - 0.3 * Math.pow(dq, 2))
      const densQ = Math.pow(dq, 1.2)
      const flow = ({ lane, road, capacity }: LaneControl): { v: number; pres: number } => {
        const vq = lane.speed * jamQ(road.cls === 'motorway' || road.cls === 'trunk'), presQ = densQ * road.weight
        // the flow is thinned to what the junctions can serve
        const lambda = (presQ * lane.off.length * vq) / lane.loop
        return { v: vq, pres: lambda > 0.7 * capacity ? presQ * (0.7 * capacity) / lambda : presQ }
      }
      const J = trafficAt(n, seed, `${dq}`, t, flow, runtime.exportMode ? Infinity : 8)
      // more cars on the way: look again next frame even if nothing else changes
      if (trafficPending(n)) placed.current.key = []
      if (J != null) for (const road of J.order) {
        if (road.maxX < camX - VIEW_ROAD || road.minX > camX + VIEW_ROAD || road.maxY < camY - VIEW_ROAD || road.minY > camY + VIEW_ROAD || !roadShows(road, camX, camY, camZ)) continue
        const presence = dens * road.weight
        const motor = road.cls === 'motorway' || road.cls === 'trunk'
        const jam = motor ? 1 - 0.55 * Math.pow(dCars, 2.5) : 1 - 0.3 * Math.pow(dCars, 2)
        for (const lane of road.lanes) {
          const ctl = J.lanes.get(lane)
          const v0 = lane.speed * jam
          // the lane's cars at time t: (position, braking, index) into the buffer
          let nCars = 0
          if (ctl == null) {
            // free-flowing lane: a conveyor that surges and slows as a whole
            const amp = motor ? Math.min(0.85, lane.amp + 0.55 * Math.pow(dCars, 2)) : lane.amp
            const { tau, rate } = laneTau(lane, t, amp)
            const braking = rate < 0.75 && Math.sin(lane.omega * t + lane.phase) > 0
            for (let k = 0; k < lane.off.length; k++) {
              if (lane.pres[k] > presence) continue
              let s = (lane.off[k] + v0 * tau) % lane.loop
              if (s < 0) s += lane.loop
              if (s > road.len) continue
              if (nCars >= _laneS.length) growLaneBuffers()
              _laneS[nCars] = s; _laneB[nCars] = braking ? 1 : 0; _laneT[nCars] = lane.type[k]; _laneC[nCars] = lane.col[k]; _laneTurn[nCars] = null; nCars++
            }
          } else {
            // through junctions: cars stop and queue at the stop lines, and turn (sim/junctions)
            laneCars(ctl, t, m => {
              if (nCars >= _laneS.length) growLaneBuffers()
              _laneS[nCars] = m.s; _laneB[nCars] = m.braking ? 1 : 0; _laneT[nCars] = m.type; _laneC[nCars] = m.col; _laneTurn[nCars] = m.turn; _laneSig[nCars] = m.sig; nCars++
            }, _motion)
          }
          // the room each car has ahead of it: its beam ends at the next one
          if (lightsOn) {
            const order = _order
            order.length = 0
            for (let ci = 0; ci < nCars; ci++) order.push(ci)
            order.sort((a, b) => _laneS[a] - _laneS[b])
            for (let q = 0; q < nCars; q++) {
              const a = order[q], b = order[q + 1]
              _laneGap[a] = b == null ? Infinity : _laneS[b] - _laneS[a] - (VEHICLES[_laneT[a]].len + VEHICLES[_laneT[b]].len) / 2
            }
          }
          for (let ci = 0; ci < nCars; ci++) {
            const s = _laneS[ci], braking = _laneB[ci] === 1, turn = _laneTurn[ci], sig = _laneSig[ci]
            const ty = _laneT[ci]
            const vt = VEHICLES[ty]
            const half = vt.len / 2 - (ty === 6 ? 2.2 : 0.9)
            const aF = lane.dir > 0 ? s + half : road.len - s - half
            const aR = lane.dir > 0 ? s - half : road.len - s + half
            if (turn == null && (aF < 0 || aF > road.len || aR < 0 || aR > road.len)) continue
            const frontSampled = turn != null ? turnPoint(turn, sig + half, pA) : pathPoint(road, aF, lane.dir, lane.offset, pA)
            const dx = pA.x - camX, dy = pA.y - camY
            const d2 = dx * dx + dy * dy
            if (d2 > VIEW_ROAD * VIEW_ROAD || !shows(pA, 60, Math.sqrt(d2))) continue
            const rearSampled = turn != null ? turnPoint(turn, sig - half, pB) : pathPoint(road, aR, lane.dir, lane.offset, pB)
            // no measured road surface here yet: hide the car rather than float it
            // on a guessed height (exports wait for these, see groundStatus.unplaced)
            if (runtime.tiles && !(frontSampled && rearSampled)) { if (inFrame(pA)) unplaced++; continue }
            const lift = depthLift(d2)
            pA.z += lift; pB.z += lift
            placeBetween(pA, pB, curv, _m)
            if (ty === 7) col.setRGB(0.55, 0.56, 0.58)
            else if (ty === 6) col.setRGB(0.7, 0.7, 0.7).lerp(new Color(...PAINTS[_laneC[ci]].c), 0.6)
            else { const p = PAINTS[_laneC[ci]].c; col.setRGB(p[0], p[1], p[2]) }
            const dist = Math.sqrt(d2)
            const sunVis = (pA.sun + pB.sun) / 2
            const share = meshShare(dist, NEAR_CAR)
            const headLum = (lightsOn ? 20000 : 6000) * LH * share
            const tailLum = (braking ? 3000 : lightsOn ? 350 : 0) * LH * share
            const fl = carFleets[ty]
            if (!putFleet(fl, _m, col, sunVis, (pA.sky + pB.sky) / 2, dist < NEAR_CAR, headLum, tailLum, 1)) continue
            carsDrawn++
            castShadows(_m, fl.length, fl.width, fl.height, sunVis, dist)
            if (lightsOn && dist < 2500 && shows(pA, 45, dist)) {
              const k = Math.min(1, (2500 - dist) / 500)
              addBeam(_m, vt.width / 2 - 0.25, ty >= 5 ? 1.0 : 0.72, vt.len / 2 + 0.08, Math.max(0.5, Math.min(turn != null ? 16 : 35, _laneGap[ci])), k, (braking ? 66 : 6) * k)
            }
            if (dist < 2500) {
              spriteK = 1 - share
              const zF = -vt.len / 2 - 0.08, zR = vt.len / 2 + 0.08
              const hw = vt.width / 2 - 0.25
              const hy = ty >= 5 ? 1.0 : 0.72
              if (lightsOn) lampPair(_m, hw, hy, zF, 900, 14, 30, LC.head, false, dist)
              else lampPair(_m, hw, hy, zF, 0, 1, 25, LC.led, false, dist)
              const tailI = lightsOn ? 6 : 0
              const brakeI = braking ? 60 : 0
              if (tailI + brakeI > 0) lampPair(_m, hw + 0.05, ty >= 5 ? 1.2 : 0.9, zR, 0, 1, tailI + brakeI, LC.tail, true, dist)
            }
          }
        }
      }
    }

    // --- trains ---
    const list = trains.current
    list.length = 0
    if (dTransit > 0.001 || dFreight > 0.001) {
      // trains start on source chains and run on through the junctions (their
      // routes reach well beyond the source's own extent, so no box test here)
      for (const r of n.rails) if (r.source) railTrains(n, r, t, dTransit, dFreight, seed, list)
    }
    const spots: GroundStatus['trainSpots'] = []
    for (const tr of list) {
      const r = tr.rail, c = tr.consist, route = tr.route
      if (spots.length < 60) {
        const u = Math.min(route.len, Math.max(0, tr.head - Math.min(c.len, route.len) / 2))
        routePoint(route, u, 0, pA)
        spots.push({ lon: n.lon0 + pA.x / (R_EARTH * Math.cos(n.lat0 * DEG)) / DEG, lat: n.lat0 + pA.y / R_EARTH / DEG, kind: c.lights === 'freight' ? 'freight' : r.kind, cars: c.cars.length })
      }
      let u = tr.head
      const last = c.cars.length - 1
      for (let j = 0; j < c.cars.length; j++) {
        const ct = c.cars[j]
        const len = RAILCARS[ct].len
        const uc = u - len / 2
        u -= len + 0.9
        const half = len / 2 - 2.4
        const uF = uc + half, uR = uc - half
        if (uR < 0 || uF > route.len) continue
        const frontSampled = routePoint(route, uF, 0, pA)
        const rearSampled = routePoint(route, uR, 0, pB)
        const dx = pA.x - camX, dy = pA.y - camY
        const d2 = dx * dx + dy * dy
        if (d2 > VIEW_RAIL * VIEW_RAIL || !shows(pA, 90, Math.sqrt(d2))) continue
        if (runtime.tiles && !(frontSampled && rearSampled)) { if (inFrame(pA)) unplaced++; continue }
        const dist = Math.sqrt(d2)
        const flip = c.flip[j] === 1
        const lift = depthLift(d2) - 0.03
        pA.z += lift; pB.z += lift
        if (flip) placeBetween(pB, pA, curv, _m); else placeBetween(pA, pB, curv, _m)
        col.setRGB(c.colors[j * 3], c.colors[j * 3 + 1], c.colors[j * 3 + 2])
        const share = meshShare(dist, NEAR_RAIL)
        const headI = j === 0 ? (lightsOn ? 30000 : 12000) * LH * share : 0
        const tailI = j === last ? 600 * LH * share : 0
        const sunVis = (pA.sun + pB.sun) / 2
        const fl = railFleets[ct]
        if (!putFleet(fl, _m, col, sunVis, (pA.sky + pB.sky) / 2, dist < NEAR_RAIL, flip ? tailI : headI, flip ? headI : tailI, flip ? 0 : 1)) continue
        castShadows(_m, fl.length, fl.width, fl.height, sunVis, dist)
        if (flip) placeBetween(pA, pB, curv, _m)
        // a train's headlights are several times a car's; its tail lamps are at the end of the last car
        if (lightsOn && (j === 0 || j === last) && dist < 4000 && shows(pA, 90, dist)) {
          const k = Math.min(1, (4000 - dist) / 1000)
          addBeam(_m, 0.85, 1.2, len / 2 + 0.1, 60, j === 0 ? 3 * k : 0, j === last ? 40 * k : 0)
        }
        if (dist < 5000) {
          spriteK = 1 - share
          const zF = -len / 2 - 0.1, zR = len / 2 + 0.1
          if (j === 0) {
            const hy = ct === 0 || ct === 7 ? 4.3 : ct === 9 ? 1.4 : 1.2
            _v.set(0, hy, zF).applyMatrix4(_m)
            const e = _m.elements
            addLight(_v.x, _v.y, _v.z, -e[8], -e[9], -e[10], 150000, 60, 2500, LC.head)
            if (c.lights === 'freight' || ct === 7) lampPair(_m, 1.0, 1.35, zF, 60000, 40, 1500, LC.head, false, dist)
            else lampPair(_m, 0.85, 1.2, zF, 0, 1, 400, LC.led, false, dist)
          }
          if (j === last) {
            if (c.lights === 'freight') { _v.set(0, 4.0, zR).applyMatrix4(_m); const e = _m.elements; addLight(_v.x, _v.y, _v.z, -e[8], -e[9], -e[10], 0, 1, ((t * 1.1) % 1) < 0.15 ? 120 : 0, LC.tail, true) }
            else lampPair(_m, 0.85, 1.2, zR, 0, 1, 40, LC.tail, true, dist)
          }
        }
      }
    }
    for (const f of carFleets) flushFleet(f)
    for (const f of railFleets) flushFleet(f)
    shadows.ao.count = shadows.nAo; shadows.sun.count = shadows.nSun
    for (const m of [shadows.ao, shadows.sun]) { m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true }
    shadows.nAo = 0; shadows.nSun = 0
    skyTraffic.nLights = nL
    placed.current.lights = nL
    groundStatus.cars = carsDrawn
    groundStatus.unplaced = unplaced
    groundStatus.provisional = Math.max(0, provVis.current)
    groundStatus.refining = performance.now() - lastMoveAt < 1500
    groundStatus.trains = list.length
    groundStatus.trainSpots = spots
  })
  return (
    <>
      <SunLight ref={sunRef} distance={1000} />
      <SkyLight ref={skyRef} />
    </>
  )
}
