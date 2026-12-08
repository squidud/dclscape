// Birds and aircraft in the scene. Bodies are albedo geometry lit by the
// atmosphere's post-process lighting like the terrain; aircraft lights and
// contrails are handed to SkyTrafficPass (see that file for the physics).

import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, type FC } from 'react'
import {
  BoxGeometry, BufferAttribute, BufferGeometry, Color, CylinderGeometry, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, Matrix4,
  Mesh, MeshBasicMaterial, Object3D, PerspectiveCamera, SphereGeometry, Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { integratedTime } from '../lib/timeline'
import { stableGround } from '../lib/stableGround'
import { ecefToGeo, enu, geoToECEF, offsetGeo } from '../lib/geo'
import { K_CAL } from '../lib/exposure'
import { AIR_CELL, BIRD_CELL, SPECIES, cellAircraft, cellBirds, placedAircraft, placedFlock, type Aircraft, type AircraftKind, type BirdPose } from '../sim/traffic'
import { MAX_LIGHTS, MAX_TRAIL_VERTS, skyTraffic } from './SkyTrafficPass'

const MAX_BIRDS = 4000
const CD_TO_UNITS = 1.44 / K_CAL // 1 cd/m² in renderer radiance units
const M_PER_DEG = 111320

// --- geometry helpers ------------------------------------------------------------
/** Prepare for merging: non-indexed, position + normal + color only. */
function prep(g: BufferGeometry, albedo: number | [number, number, number]): BufferGeometry {
  const ng = g.index != null ? g.toNonIndexed() : g
  for (const k of Object.keys(ng.attributes)) if (k !== 'position' && k !== 'normal') ng.deleteAttribute(k)
  const n = ng.attributes.position.count
  const c = new Float32Array(n * 3)
  const [r, gg, b] = typeof albedo === 'number' ? [albedo, albedo, albedo] : albedo
  for (let i = 0; i < n; i++) { c[i * 3] = r; c[i * 3 + 1] = gg; c[i * 3 + 2] = b }
  ng.setAttribute('color', new Float32BufferAttribute(c, 3))
  return ng
}

/** Two-sided flat plate in the XZ plane (y = 0) from a convex polygon. Belly side a bit lighter. */
function plate(poly: [number, number][], belly = 1.15): BufferGeometry {
  const pos: number[] = [], nor: number[] = [], col: number[] = []
  for (let i = 1; i < poly.length - 1; i++) {
    const tri = [poly[0], poly[i], poly[i + 1]]
    // top (normal +y): order so that the winding faces up
    for (const p of [tri[0], tri[2], tri[1]]) { pos.push(p[0], 0.002, p[1]); nor.push(0, 1, 0); col.push(1, 1, 1) }
    for (const p of tri) { pos.push(p[0], -0.002, p[1]); nor.push(0, -1, 0); col.push(belly, belly, belly) }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setAttribute('normal', new Float32BufferAttribute(nor, 3))
  g.setAttribute('color', new Float32BufferAttribute(col, 3))
  return g
}
const mirrorX = (g: BufferGeometry): BufferGeometry => {
  const m = g.clone()
  m.applyMatrix4(new Matrix4().makeScale(-1, 1, 1))
  // restore winding after the mirror
  const p = m.attributes.position as BufferAttribute, n = m.attributes.normal as BufferAttribute, c = m.attributes.color as BufferAttribute
  for (let i = 0; i < p.count; i += 3) for (const a of [p, n, c]) {
    for (let k = 0; k < a.itemSize; k++) { const t = a.array[(i + 1) * a.itemSize + k]; (a.array as Float32Array)[(i + 1) * a.itemSize + k] = a.array[(i + 2) * a.itemSize + k]; (a.array as Float32Array)[(i + 2) * a.itemSize + k] = t }
  }
  return m
}

// Bird, in units of wingspan. Model frame: x right, y up, z back.
function birdGeometries(): { body: BufferGeometry; inR: BufferGeometry; inL: BufferGeometry; outR: BufferGeometry; outL: BufferGeometry } {
  const torso = new SphereGeometry(1, 10, 6).scale(0.05, 0.045, 0.17).translate(0, 0, -0.01)
  const head = new SphereGeometry(1, 8, 5).scale(0.032, 0.032, 0.04).translate(0, 0.012, -0.19)
  const beak = new CylinderGeometry(0, 0.012, 0.04, 5).rotateX(-Math.PI / 2).translate(0, 0.008, -0.235)
  const tail = plate([[-0.035, 0.12], [0.035, 0.12], [0.07, 0.27], [-0.07, 0.27]], 1.2)
  const body = mergeGeometries([prep(torso, 1), prep(head, 1), prep(beak, 0.35), tail])
  const inR = plate([[0.02, -0.055], [0.27, -0.045], [0.27, 0.075], [0.02, 0.11]])
  const outR = plate([[0, -0.045], [0.17, -0.02], [0.235, 0.035], [0.2, 0.07], [0, 0.075]])
  return { body, inR, inL: mirrorX(inR), outR, outL: mirrorX(outR) }
}

interface LightDef { p: [number, number, number]; kind: 'red' | 'green' | 'tail' | 'strobe' | 'beacon' | 'landing' }
interface AircraftModel { geo: BufferGeometry; rotor?: BufferGeometry; rotorPos?: [number, number, number]; lights: LightDef[] }

function aircraftModel(kind: AircraftKind): AircraftModel {
  const parts: BufferGeometry[] = []
  const add = (g: BufferGeometry, albedo: number | [number, number, number]): void => { parts.push(prep(g, albedo)) }
  const sweptWing = (len: number, thick: number, chord: number, sign: number, sweep: number, dihedral: number): BoxGeometry => {
    const g = new BoxGeometry(len, thick, chord)
    g.translate(sign * (len / 2 + 1.6), 0, 0)
    const sh = new Matrix4().set(1, 0, 0, 0, sign * dihedral, 1, 0, 0, sign * sweep, 0, 1, 0, 0, 0, 0, 1)
    g.applyMatrix4(sh)
    return g
  }
  if (kind === 'airliner' || kind === 'approach') {
    add(new CylinderGeometry(1.95, 1.95, 29, 18).rotateX(Math.PI / 2), 0.8)
    add(new CylinderGeometry(1.95, 0.35, 5, 18).rotateX(Math.PI / 2).translate(0, 0, 17), 0.8) // tail cone (narrow aft)
    add(new SphereGeometry(1, 16, 8).scale(1.95, 1.9, 3.6).translate(0, -0.05, -14.5), 0.78) // nose
    add(new BoxGeometry(1.4, 0.4, 0.5).translate(0, 0.9, -16.6), 0.08) // cockpit windows
    for (const s of [1, -1]) {
      add(sweptWing(16.5, 0.45, 5.2, s, 0.47, 0.09).translate(0, -1.0, 0.5), 0.6)
      add(new CylinderGeometry(1.05, 0.85, 4.4, 14).rotateX(Math.PI / 2).translate(s * 5.8, -2.1, -3.2), 0.68)
      add(new CylinderGeometry(0.98, 0.98, 0.1, 14).rotateX(Math.PI / 2).translate(s * 5.8, -2.1, -5.45), 0.05) // intake
      add(sweptWing(4.6, 0.22, 2.6, s, 0.62, 0.05).translate(0, 0.6, 15.8), 0.75)
    }
    add(new BoxGeometry(0.35, 6.2, 4.4).applyMatrix4(new Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0.75, 1, 0, 0, 0, 0, 1)).translate(0, 4.6, 14.2), [0.62, 0.66, 0.72])
    return {
      geo: mergeGeometries(parts),
      lights: [
        { p: [-18.1, 0.5, 8.2], kind: 'red' }, { p: [18.1, 0.5, 8.2], kind: 'green' }, { p: [0, 1.0, 19.6], kind: 'tail' },
        { p: [-18.1, 0.5, 8.6], kind: 'strobe' }, { p: [18.1, 0.5, 8.6], kind: 'strobe' }, { p: [0, 1.0, 19.7], kind: 'strobe' },
        { p: [0, 2.05, 2], kind: 'beacon' }, { p: [0, -2.05, 1], kind: 'beacon' },
        { p: [-3.2, -1.3, -1.2], kind: 'landing' }, { p: [3.2, -1.3, -1.2], kind: 'landing' },
      ],
    }
  }
  if (kind === 'light') {
    add(new CylinderGeometry(0.62, 0.35, 7.2, 12).rotateX(Math.PI / 2).translate(0, 0, 0.6), 0.85)
    add(new SphereGeometry(1, 10, 6).scale(0.62, 0.6, 1.2).translate(0, 0, -3), 0.85)
    add(new BoxGeometry(0.9, 0.5, 1.4).translate(0, 0.55, -1.4), 0.12) // cabin glass
    add(new BoxGeometry(11, 0.14, 1.5).translate(0, 0.9, -0.9), 0.88)
    add(new BoxGeometry(3.4, 0.08, 0.9).translate(0, 0.1, 3.9), 0.85)
    add(new BoxGeometry(0.08, 1.3, 1.1).translate(0, 0.75, 3.9), [0.7, 0.15, 0.12])
    add(new BoxGeometry(1.9, 0.06, 0.12).translate(0, 0, -4.25), 0.1) // prop (blurred)
    return {
      geo: mergeGeometries(parts),
      lights: [
        { p: [-5.5, 0.9, -0.9], kind: 'red' }, { p: [5.5, 0.9, -0.9], kind: 'green' }, { p: [0, 1.4, 4.4], kind: 'tail' },
        { p: [-5.55, 0.9, -0.8], kind: 'strobe' }, { p: [5.55, 0.9, -0.8], kind: 'strobe' }, { p: [0, 1.45, 3.9], kind: 'beacon' },
        { p: [-1.5, 0.8, -1.6], kind: 'landing' },
      ],
    }
  }
  // helicopter
  add(new SphereGeometry(1, 14, 8).scale(1.25, 1.3, 3.0).translate(0, 0, -0.6), [0.14, 0.17, 0.24])
  add(new BoxGeometry(1.5, 0.6, 1.2).translate(0, 0.35, -2.6), 0.06)
  add(new CylinderGeometry(0.38, 0.18, 6.5, 10).rotateX(Math.PI / 2).translate(0, 0.35, 5), [0.14, 0.17, 0.24])
  add(new BoxGeometry(0.1, 1.5, 0.9).translate(0, 1.0, 8.1), [0.14, 0.17, 0.24])
  add(new BoxGeometry(2.0, 0.08, 0.5).translate(0, 0.4, 7.4), [0.14, 0.17, 0.24])
  for (const s of [1, -1]) add(new BoxGeometry(0.1, 0.1, 3.6).translate(s * 1.0, -1.55, -0.4), 0.2)
  add(new CylinderGeometry(0.2, 0.25, 0.6, 8).translate(0, 1.5, -0.4), 0.2)
  const rotor = mergeGeometries([0, 1, 2, 3].map(i => prep(new BoxGeometry(5.6, 0.05, 0.36).translate(2.8, 0, 0).rotateY((i * Math.PI) / 2), 0.08)))
  return {
    geo: mergeGeometries(parts), rotor, rotorPos: [0, 1.82, -0.4],
    lights: [
      { p: [-1.3, 0.2, 0], kind: 'red' }, { p: [1.3, 0.2, 0], kind: 'green' }, { p: [0, 0.8, 8.6], kind: 'tail' },
      { p: [0, 2.0, 1.0], kind: 'beacon' }, { p: [0, -1.4, -0.5], kind: 'beacon' }, { p: [0, -1.2, -3.0], kind: 'landing' },
    ],
  }
}

// Luminous intensities (cd) and chromaticities normalised to unit luminance.
const lum = (r: number, g: number, b: number): [number, number, number] => { const y = 0.2126 * r + 0.7152 * g + 0.0722 * b; return [r / y, g / y, b / y] }
const COL = { red: lum(1, 0.06, 0.02), green: lum(0.08, 1, 0.55), white: lum(1, 0.96, 0.9), xenon: lum(0.9, 0.94, 1), halogen: lum(1, 0.88, 0.72) }

// --- component ---------------------------------------------------------------------
const _m = new Matrix4(), _m2 = new Matrix4(), _b = new Matrix4(), _v = new Vector3(), _v2 = new Vector3(), _v3 = new Vector3()
const _f = new Vector3(), _r = new Vector3(), _u = new Vector3()

/** Model-frame basis (x right, y up, z back) for a heading/pitch/bank in a frame given by east/north/up. */
function attitude(e: Vector3, n: Vector3, up: Vector3, heading: number, pitch: number, bank: number, out: Matrix4): Matrix4 {
  _f.set(0, 0, 0).addScaledVector(e, Math.sin(heading) * Math.cos(pitch)).addScaledVector(n, Math.cos(heading) * Math.cos(pitch)).addScaledVector(up, Math.sin(pitch))
  _r.crossVectors(_f, up).normalize()
  _u.crossVectors(_r, _f).normalize()
  const cb = Math.cos(bank), sb = Math.sin(bank)
  const rx = _r.x * cb - _u.x * sb, ry = _r.y * cb - _u.y * sb, rz = _r.z * cb - _u.z * sb
  const ux = _u.x * cb + _r.x * sb, uy = _u.y * cb + _r.y * sb, uz = _u.z * cb + _r.z * sb
  return out.set(rx, ux, -_f.x, 0, ry, uy, -_f.y, 0, rz, uz, -_f.z, 0, 0, 0, 0, 1)
}

export const Traffic: FC = () => {
  const scene = useThree(s => s.scene)
  const geos = useMemo(birdGeometries, [])
  const birdMat = useMemo(() => new MeshBasicMaterial({ vertexColors: true, side: DoubleSide }), [])
  const birdMeshes = useMemo(() => {
    const mk = (g: BufferGeometry): InstancedMesh => {
      const m = new InstancedMesh(g, birdMat, MAX_BIRDS)
      m.frustumCulled = false
      m.count = 0
      m.setColorAt(0, new Color(1, 1, 1))
      return m
    }
    return { body: mk(geos.body), inR: mk(geos.inR), inL: mk(geos.inL), outR: mk(geos.outR), outL: mk(geos.outL) }
  }, [geos, birdMat])
  const birdGroup = useMemo(() => { const g = new Group(); Object.values(birdMeshes).forEach(m => g.add(m)); return g }, [birdMeshes])

  const models = useMemo(() => ({ airliner: aircraftModel('airliner'), approach: aircraftModel('approach'), light: aircraftModel('light'), heli: aircraftModel('heli') }), [])
  const acMat = useMemo(() => new MeshBasicMaterial({ vertexColors: true }), [])
  const acGroup = useMemo(() => new Group(), [])
  const pool = useRef<Record<AircraftKind, { obj: Object3D; rotor?: Mesh }[]>>({ airliner: [], approach: [], light: [], heli: [] })
  const groundRef = useRef<number | null>(null)
  const birds = useRef<BirdPose[]>([])
  const planes = useRef<Aircraft[]>([])

  useEffect(() => {
    scene.add(birdGroup, acGroup)
    return () => { scene.remove(birdGroup, acGroup) }
  }, [scene, birdGroup, acGroup])

  const getPlane = (kind: AircraftKind, i: number): { obj: Object3D; rotor?: Mesh } => {
    const list = pool.current[kind]
    while (list.length <= i) {
      const md = models[kind]
      const obj = new Mesh(md.geo, acMat)
      obj.matrixAutoUpdate = false
      obj.frustumCulled = false
      let rotor: Mesh | undefined
      if (md.rotor != null) {
        rotor = new Mesh(md.rotor, acMat)
        rotor.position.set(...md.rotorPos!)
        obj.add(rotor)
      }
      acGroup.add(obj)
      list.push({ obj, rotor })
    }
    return list[i]
  }

  useFrame(() => {
    const { project, ui } = getState()
    const cam = runtime.camera as PerspectiveCamera | null
    skyTraffic.nLights = 0
    skyTraffic.nTrail = 0
    if (cam == null) return
    const v = runtime.values
    // birds & aircraft clock: timeline time scaled by the (keyframable) speed multiplier
    const t = integratedTime(project.tracks, 'airSpeed', runtime.exportMode ? runtime.exportTime : ui.time, v.airSpeed ?? 1)
    const seed = project.trafficSeed * 7919
    const birdDensity = v.birds ?? 0
    const airDensity = v.aircraft ?? 0
    const camGeo = ecefToGeo(cam.position)
    const placed = project.placedLife ?? []
    const placedBirds = placed.filter(l => l.kind === 'birds')
    const placedAir = placed.filter(l => l.kind === 'aircraft')

    const cosRef = Math.cos(Math.floor(camGeo.lat / 5) * 5 * Math.PI / 180 + 2.5 * Math.PI / 180)
    // ground level for the sky traffic, fixed in the world (see stableGround)
    const gStable = stableGround(camGeo.lon, camGeo.lat, camGeo.alt, runtime.agl, !runtime.exportMode)
    if (gStable != null) groundRef.current = gStable
    const ground = groundRef.current ?? camGeo.alt - Math.max(0, runtime.agl)

    // --- birds ---------------------------------------------------------------------
    const bm = birdMeshes
    if ((birdDensity > 0.001 || placedBirds.length > 0) && camGeo.alt - ground < 3000) {
      const ci = Math.floor((camGeo.lon * M_PER_DEG * cosRef) / BIRD_CELL), cj = Math.floor((camGeo.lat * M_PER_DEG) / BIRD_CELL)
      const cLon = ((ci + 0.5) * BIRD_CELL) / (M_PER_DEG * cosRef), cLat = ((cj + 0.5) * BIRD_CELL) / M_PER_DEG
      geoToECEF(cLon, cLat, ground, birdGroup.position)
      const { east, north, up } = enu(birdGroup.position)
      _m.makeBasis(east, north, up)
      birdGroup.quaternion.setFromRotationMatrix(_m)
      birdGroup.visible = true
      const list = birds.current
      list.length = 0
      if (birdDensity > 0.001) for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const start = list.length
        cellBirds(seed, ci + di, cj + dj, t, birdDensity, project.birdSpecies, list)
        for (let k = start; k < list.length; k++) { list[k].x += di * BIRD_CELL; list[k].y += dj * BIRD_CELL }
      }
      // hand-placed flocks, in the same local frame (metres from this cell's centre)
      for (const pl of placedBirds) {
        const x = pl.lon * M_PER_DEG * cosRef - (ci + 0.5) * BIRD_CELL, y = pl.lat * M_PER_DEG - (cj + 0.5) * BIRD_CELL
        if (Math.abs(x) > 8000 || Math.abs(y) > 8000) continue
        placedFlock(pl, x, y, pl.groundAlt + pl.height - ground, t, list)
      }
      const n = Math.min(MAX_BIRDS, list.length)
      const E = new Vector3(1, 0, 0), N = new Vector3(0, 1, 0), U = new Vector3(0, 0, 1)
      const col = new Color()
      for (let i = 0; i < n; i++) {
        const b = list[i]
        attitude(E, N, U, b.heading, b.pitch, b.bank, _b)
        _b.scale(_v.setScalar(b.span)).setPosition(b.x, b.y, b.z)
        bm.body.setMatrixAt(i, _b)
        const fl = b.flap
        _m.copy(_b).multiply(_m2.makeRotationZ(fl)); bm.inR.setMatrixAt(i, _m)
        _m.multiply(_m2.makeTranslation(0.27, 0, 0)).multiply(_m2.makeRotationZ(fl * 0.45 - b.fold * 0.9)).multiply(_m2.makeRotationY(-b.fold * 1.25))
        bm.outR.setMatrixAt(i, _m)
        _m.copy(_b).multiply(_m2.makeRotationZ(-fl)); bm.inL.setMatrixAt(i, _m)
        _m.multiply(_m2.makeTranslation(-0.27, 0, 0)).multiply(_m2.makeRotationZ(-(fl * 0.45 - b.fold * 0.9))).multiply(_m2.makeRotationY(b.fold * 1.25))
        bm.outL.setMatrixAt(i, _m)
        const S = SPECIES[b.species]
        col.setRGB(S.albedo[0], S.albedo[1], S.albedo[2])
        for (const m of Object.values(bm)) m.setColorAt(i, col)
      }
      for (const m of Object.values(bm)) {
        m.count = n
        m.instanceMatrix.needsUpdate = true
        if (m.instanceColor != null) m.instanceColor.needsUpdate = true
      }
    } else birdGroup.visible = false

    // --- aircraft --------------------------------------------------------------------
    const used: Record<AircraftKind, number> = { airliner: 0, approach: 0, light: 0, heli: 0 }
    const planesList = planes.current
    planesList.length = 0
    let nL = 0, nT = 0
    if (airDensity > 0.001 || placedAir.length > 0) {
      const ai = Math.floor((camGeo.lon * M_PER_DEG * cosRef) / AIR_CELL), aj = Math.floor((camGeo.lat * M_PER_DEG) / AIR_CELL)
      if (airDensity > 0.001) for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const start = planesList.length
        cellAircraft(seed, ai + di, aj + dj, t, airDensity, planesList)
        const cLon = ((ai + di + 0.5) * AIR_CELL) / (M_PER_DEG * cosRef), cLat = ((aj + dj + 0.5) * AIR_CELL) / M_PER_DEG
        for (let k = start; k < planesList.length; k++) {
          const g = offsetGeo(cLon, cLat, planesList[k].x, planesList[k].y)
          planesList[k].x = g.lon; planesList[k].y = g.lat // now lon/lat
        }
      }

      // hand-placed aircraft: positions come back as metres from the placed point, alt absolute
      for (const pl of placedAir) {
        const a = placedAircraft({ ...pl, t0: integratedTime(project.tracks, 'airSpeed', pl.t0, v.airSpeed ?? 1) }, t)
        const g = offsetGeo(pl.lon, pl.lat, a.x, a.y)
        a.x = g.lon; a.y = g.lat
        if (a.kind !== 'airliner') a.alt -= ground
        planesList.push(a)
      }

      // atmosphere: Koschmieder visibility from haze / fog / rain
      const vis = 80000 * Math.pow(1 - Math.min(0.97, v.haze ?? 0), 2) * (1 - 0.95 * (v.fog ?? 0)) * (1 - 0.7 * (v.rain ?? 0)) * (1 - 0.8 * (v.snow ?? 0)) + 1200
      const beta = 3.912 / vis
      const H = runtime.composer?.inputBuffer?.height ?? 1080
      const omegaPx = Math.pow((2 * Math.tan((cam.fov * Math.PI) / 360)) / H, 2)
      const lightScale = CD_TO_UNITS / omegaPx
      const pxAngle = Math.sqrt(omegaPx)
      const viewInv = cam.matrixWorldInverse
      const coverage = v.coverage ?? 0
      const life = 12 + 260 * Math.min(1, coverage * 1.2 + (v.haze ?? 0) * 0.6)
      skyTraffic.contrailVis = Math.pow(1 - Math.min(0.98, coverage), 1.3)
      const windAlt = 15 + 30 * (v.wind ?? 0.3)

      for (const a of planesList) {
        const lon = a.x, lat = a.y
        const alt = a.kind === 'airliner' ? a.alt : ground + a.alt
        const pos = geoToECEF(lon, lat, alt, _v3)
        const hd = pos.distanceTo(cam.position)
        if (hd > 90000) continue
        const md = models[a.kind]
        const slot = getPlane(a.kind, used[a.kind]++)
        const obj = slot.obj
        obj.visible = true
        const { east, north, up } = enu(pos)
        attitude(east, north, up, a.heading, a.pitch, a.bank, obj.matrix)
        obj.matrix.setPosition(pos)
        obj.matrixWorld.copy(obj.matrix)
        if (slot.rotor != null) { slot.rotor.rotation.y = (t * 5.3 * Math.PI * 2) % (Math.PI * 2); slot.rotor.updateMatrix() }
        obj.updateMatrixWorld(true)

        // lights
        const tt = t + (a.id % 997) * 0.0137
        const strobeOn = ((tt % 1.2) < 0.05) || ((tt % 1.2) > 0.12 && (tt % 1.2) < 0.17)
        const beaconOn = ((tt * 0.95) % 1) < 0.12
        const aglKm = (alt - ground) / 1000
        const pathScale = 0.3 + 0.7 * Math.exp(-aglKm / 2.5) // less haze aloft
        for (const L of md.lights) {
          if (nL >= MAX_LIGHTS) break
          _v.set(L.p[0], L.p[1], L.p[2]).applyMatrix4(obj.matrixWorld)
          // direction to camera in the aircraft's own frame (x right, y up, z back)
          _v2.copy(cam.position).sub(_v).normalize()
          _m.copy(obj.matrixWorld).setPosition(0, 0, 0).transpose()
          _v2.applyMatrix4(_m)
          const az = Math.atan2(_v2.x, -_v2.z) * 180 / Math.PI // 0 = ahead, + = right
          let I = 0
          let c = COL.white
          switch (L.kind) {
            case 'red': if (az <= 2 && az >= -110) { I = 60; c = COL.red } break
            case 'green': if (az >= -2 && az <= 110) { I = 60; c = COL.green } break
            case 'tail': if (Math.abs(az) >= 108) { I = 20 } break
            case 'strobe': if (strobeOn) { I = 1600; c = COL.xenon } break
            case 'beacon': if (beaconOn) { I = 300; c = COL.red } break
            case 'landing': {
              if (!a.landingLights) break
              const cosA = -_v2.z * Math.cos(0.05) - _v2.y * Math.sin(0.05) // beam tilted slightly down
              if (cosA > 0) I = 280000 * Math.pow(cosA, 90) + 1500 * Math.pow(cosA, 6)
              c = a.kind === 'heli' ? COL.halogen : COL.white
              break
            }
          }
          if (I <= 0) continue
          _v2.copy(_v).applyMatrix4(viewInv)
          if (_v2.z > -1) continue
          const d = _v2.length()
          const E = (I * Math.exp(-beta * d * pathScale)) / (d * d)
          const rad = E * lightScale
          if (rad < 1e-9) continue
          skyTraffic.lightPos[nL * 3] = _v2.x; skyTraffic.lightPos[nL * 3 + 1] = _v2.y; skyTraffic.lightPos[nL * 3 + 2] = _v2.z
          skyTraffic.lightRad[nL * 3] = rad * c[0]; skyTraffic.lightRad[nL * 3 + 1] = rad * c[1]; skyTraffic.lightRad[nL * 3 + 2] = rad * c[2]
          nL++
        }

        // contrails: two engine plumes that roll up into the wing-tip vortex pair,
        // sink with the wake, spread and drift with the wind aloft.
        if (a.contrail && project.contrails && nT < MAX_TRAIL_VERTS - 600) {
          const N = 40
          const fwdE = Math.sin(a.heading), fwdN = Math.cos(a.heading)
          const windE = windAlt * 0.8, windN = windAlt * 0.3
          for (const side of [-1, 1]) {
            let prev: { x: number; y: number; z: number; w: number; o: number } | null = null
            let prevSide: Vector3 | null = null
            for (let k = 0; k <= N; k++) {
              const age = 0.12 + life * Math.pow(k / N, 2.2)
              const back = a.speed * age
              const spread = age < 8 ? 5.8 + (13.5 - 5.8) * (age / 8) * (age / 8) * (3 - 2 * age / 8) : age < 70 ? 13.5 : 13.5 * Math.max(0, 1 - (age - 70) / 60)
              const de = -fwdE * back + fwdN * spread * side + windE * age
              const dn = -fwdN * back - fwdE * spread * side + windN * age
              const dz = -Math.min(age, 90) * 1.3
              const g = offsetGeo(lon, lat, de, dn)
              geoToECEF(g.lon, g.lat, alt + dz, _v).applyMatrix4(viewInv)
              let w = 2.5 + 0.55 * Math.pow(age, 1.1)
              const onset = Math.min(1, Math.max(0, (age - 0.15) / 0.5))
              // optical depth: dense young plume, thinning as it spreads; persistence
              // (ice supersaturation) set by humidity → coverage = 1 - e^-τ
              const tau = 1.1 * onset * Math.pow(1 + age / 60, -0.4) * Math.exp(-age / life)
              let o = 1 - Math.exp(-tau)
              // sub-pixel plumes: keep ≥1.5 px wide and conserve their energy
              const minW = 1.5 * pxAngle * Math.max(1, _v.length())
              if (w < minW) { o *= w / minW; w = minW }
              const cur = { x: _v.x, y: _v.y, z: _v.z, w, o }
              if (prev != null) {
                // camera-facing side vector
                const tx = cur.x - prev.x, ty = cur.y - prev.y, tz = cur.z - prev.z
                const sv = new Vector3(tx, ty, tz).cross(new Vector3(-cur.x, -cur.y, -cur.z)).normalize()
                const ps = prevSide ?? sv
                if (cur.z < -1 || prev.z < -1) {
                  const verts = [
                    [prev, ps, -1], [prev, ps, 1], [cur, sv, 1],
                    [prev, ps, -1], [cur, sv, 1], [cur, sv, -1],
                  ] as const
                  for (const [p, s, sgn] of verts) {
                    skyTraffic.trailPos[nT * 3] = p.x + s.x * p.w * 0.5 * sgn
                    skyTraffic.trailPos[nT * 3 + 1] = p.y + s.y * p.w * 0.5 * sgn
                    skyTraffic.trailPos[nT * 3 + 2] = p.z + s.z * p.w * 0.5 * sgn
                    skyTraffic.trailAttr[nT * 2] = p.o
                    skyTraffic.trailAttr[nT * 2 + 1] = sgn
                    nT++
                  }
                }
                prevSide = sv
              }
              prev = cur
            }
          }
        }
      }
    }
    for (const k of Object.keys(pool.current) as AircraftKind[]) pool.current[k].forEach((p, i) => { p.obj.visible = i < used[k] })
    skyTraffic.nLights = nL
    skyTraffic.nTrail = nT
  })
  return null
}
