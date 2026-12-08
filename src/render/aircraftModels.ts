// Aircraft geometry for Traffic.tsx. Bodies are lofted through cross-sections
// (smooth normals), wings and tail surfaces are lofted airfoil sections with
// taper, sweep and dihedral, so the silhouettes read like real aircraft from any
// angle. Colours are albedo in a vertex attribute; the atmosphere lights them.
// Model frame: x right, y up, z back (the nose points to -z), metres.

import { BufferGeometry, CylinderGeometry, Float32BufferAttribute, Quaternion, SphereGeometry, BoxGeometry, Vector3 } from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { AircraftKind } from '../sim/traffic'

export interface LightDef { p: [number, number, number]; kind: 'red' | 'green' | 'tail' | 'strobe' | 'beacon' | 'landing' }
export interface AircraftModel { geo: BufferGeometry; rotor?: BufferGeometry; rotorPos?: [number, number, number]; lights: LightDef[] }

type RGB = [number, number, number]
type Paint = RGB | ((p: Vector3) => RGB)
const grey = (v: number): RGB => [v, v, v]

/** Give a geometry the shared layout (non-indexed; position, normal, color) and paint it. */
function finish(g: BufferGeometry, paint: Paint): BufferGeometry {
  const ng = g.index != null ? g.toNonIndexed() : g
  for (const k of Object.keys(ng.attributes)) if (k !== 'position' && k !== 'normal') ng.deleteAttribute(k)
  const pos = ng.attributes.position
  const c = new Float32Array(pos.count * 3)
  const p = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    const col = typeof paint === 'function' ? paint(p.fromBufferAttribute(pos, i)) : paint
    c[i * 3] = col[0]; c[i * 3 + 1] = col[1]; c[i * 3 + 2] = col[2]
  }
  ng.setAttribute('color', new Float32BufferAttribute(c, 3))
  return ng
}

const centroid = (r: Vector3[]): Vector3 => r.reduce((a, p) => a.add(p), new Vector3()).multiplyScalar(1 / r.length)

/** A closed surface through rings of points (same count each), capped at both ends, facing outward. */
function skin(rings: Vector3[][], paint: Paint): BufferGeometry {
  const n = rings[0].length
  const pos: number[] = []
  const idx: number[] = []
  for (const r of rings) for (const p of r) pos.push(p.x, p.y, p.z)
  const cents = rings.map(centroid)
  const whole = centroid(cents)
  const P = (i: number): Vector3 => new Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
  const e1 = new Vector3(), e2 = new Vector3()
  const tri = (a: number, b: number, c: number, inside: Vector3): void => {
    const pa = P(a), pb = P(b), pc = P(c)
    const nrm = e1.subVectors(pb, pa).cross(e2.subVectors(pc, pa))
    const out = pa.add(pb).add(pc).multiplyScalar(1 / 3).sub(inside)
    if (nrm.dot(out) >= 0) idx.push(a, b, c)
    else idx.push(a, c, b)
  }
  for (let i = 0; i < rings.length - 1; i++) {
    const mid = cents[i].clone().add(cents[i + 1]).multiplyScalar(0.5)
    for (let j = 0; j < n; j++) {
      const a = i * n + j, b = i * n + ((j + 1) % n), c = (i + 1) * n + j, d = (i + 1) * n + ((j + 1) % n)
      tri(a, b, c, mid); tri(b, d, c, mid)
    }
  }
  // caps get their own vertices so the side normals stay smooth
  for (const end of [0, rings.length - 1]) {
    const base = pos.length / 3
    for (const p of rings[end]) pos.push(p.x, p.y, p.z)
    const c = cents[end]
    pos.push(c.x, c.y, c.z)
    const ci = base + n
    for (let j = 0; j < n; j++) tri(ci, base + j, base + ((j + 1) % n), whole)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute(pos, 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return finish(g, paint)
}

/** Fuselage-type body: superellipse sections [z, half-width, half-height, centre y]. */
function body(st: [number, number, number, number][], paint: Paint, seg = 32, e = 2.2, x0 = 0): BufferGeometry {
  return skin(st.map(([z, w, h, yc]) => {
    const r: Vector3[] = []
    for (let j = 0; j < seg; j++) {
      const th = (j / seg) * Math.PI * 2, c = Math.cos(th), s = Math.sin(th)
      r.push(new Vector3(x0 + Math.max(w, 0.004) * Math.sign(c) * Math.pow(Math.abs(c), 2 / e), yc + Math.max(h, 0.004) * Math.sign(s) * Math.pow(Math.abs(s), 2 / e), z))
    }
    return r
  }), paint)
}

// NACA 4-digit symmetric thickness (closed trailing edge), as a closed loop of [chord 0..1, half-thickness]
const AIRFOIL: [number, number][] = (() => {
  const N = 12
  const yt = (u: number): number => 5 * (0.2969 * Math.sqrt(u) - 0.126 * u - 0.3516 * u * u + 0.2843 * u ** 3 - 0.1036 * u ** 4)
  const out: [number, number][] = []
  for (let k = N; k >= 0; k--) { const u = (1 - Math.cos((Math.PI * k) / N)) / 2; out.push([u, yt(u)]) }
  for (let k = 1; k < N; k++) { const u = (1 - Math.cos((Math.PI * k) / N)) / 2; out.push([u, -yt(u)]) }
  return out
})()

/** Wing / tail surface through airfoil sections: leading-edge point, chord, thickness ratio. Thickness along y (wings) or x (fins). */
function surface(secs: { le: [number, number, number]; c: number; t: number }[], thick: 'y' | 'x', paint: Paint): BufferGeometry {
  return skin(secs.map(({ le, c, t }) => AIRFOIL.map(([u, h]) => thick === 'y'
    ? new Vector3(le[0], le[1] + h * t * c, le[2] + u * c)
    : new Vector3(le[0] + h * t * c, le[1], le[2] + u * c))), paint)
}

const mirror = (secs: { le: [number, number, number]; c: number; t: number }[]): typeof secs => secs.map(s => ({ ...s, le: [-s.le[0], s.le[1], s.le[2]] }))

/** Round rod between two points. */
function rod(a: [number, number, number], b: [number, number, number], r: number, paint: Paint, seg = 8): BufferGeometry {
  const A = new Vector3(...a), B = new Vector3(...b)
  const d = B.clone().sub(A)
  const g = new CylinderGeometry(r, r, d.length(), seg)
  g.applyQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), d.normalize()))
  g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2)
  return finish(g, paint)
}
/** Wheel with its axle along x. */
const wheel = (x: number, y: number, z: number, r: number, w: number): BufferGeometry =>
  finish(new CylinderGeometry(r, r, w, 14).rotateZ(Math.PI / 2).translate(x, y, z), grey(0.05))

// --- airliner (narrow-body twinjet, ~38 m long, ~36 m span) ---------------------------
function airliner(gear: boolean): AircraftModel {
  const WHITE = grey(0.82), BELLY = grey(0.62), WING = grey(0.68), NAC = grey(0.78), TAIL: RGB = [0.07, 0.15, 0.36]
  const fuse: [number, number, number, number][] = [
    [-18.8, 0.02, 0.02, -0.4], [-18.55, 0.55, 0.5, -0.36], [-18.15, 0.95, 0.92, -0.3], [-17.6, 1.3, 1.3, -0.22], [-17.0, 1.56, 1.58, -0.14],
    [-16.3, 1.76, 1.8, -0.07], [-15.4, 1.9, 1.96, -0.02], [-14.2, 1.97, 2.04, 0], [9.5, 1.97, 2.04, 0], [11.5, 1.88, 1.94, 0.12],
    [13.5, 1.62, 1.62, 0.36], [15.5, 1.26, 1.2, 0.66], [17.2, 0.86, 0.78, 0.98], [18.5, 0.48, 0.42, 1.24], [18.95, 0.22, 0.2, 1.34],
  ]
  const yAt = (z: number): [number, number] => { // centre y, half-height of the fuselage at z
    for (let i = 0; i < fuse.length - 1; i++) if (z <= fuse[i + 1][0]) { const k = (z - fuse[i][0]) / (fuse[i + 1][0] - fuse[i][0]); return [fuse[i][3] + k * (fuse[i + 1][3] - fuse[i][3]), fuse[i][2] + k * (fuse[i + 1][2] - fuse[i][2])] }
    return [fuse[fuse.length - 1][3], fuse[fuse.length - 1][2]]
  }
  const fusePaint = (p: Vector3): RGB => {
    const [yc, h] = yAt(p.z)
    const rel = (p.y - yc) / h
    if (p.z < -15.7 && p.z > -17.3 && rel > 0.22 && rel < 0.62) return grey(0.05) // flight deck windows
    return rel < -0.42 ? BELLY : WHITE
  }
  const parts: BufferGeometry[] = [body(fuse, fusePaint, 40, 2.05)]
  // cabin window band: a thin dark ribbon on each side
  for (const s of [1, -1]) {
    const ang = Math.atan2(0.55 / 2.04 ** 2, 1.897 / 1.97 ** 2)
    parts.push(finish(new BoxGeometry(0.03, 0.26, 23.5).rotateZ(s * ang).translate(s * 1.905, 0.56, -2.4), grey(0.1)))
    parts.push(finish(new BoxGeometry(0.03, 0.9, 0.05).rotateZ(s * ang).translate(s * 1.96, 0.1, -13.8), grey(0.4))) // forward door seam
  }
  // wing-to-body fairing
  parts.push(finish(new SphereGeometry(1, 18, 10).scale(1.95, 0.85, 6.4).translate(0, -1.5, -0.6), BELLY))
  for (const s of [1, -1]) {
    const wing = [
      { le: [1.2, -1.3, -4.3] as [number, number, number], c: 6.6, t: 0.14 },
      { le: [6.3, -0.86, -1.7] as [number, number, number], c: 3.9, t: 0.12 },
      { le: [17.0, 0.12, 3.75] as [number, number, number], c: 1.45, t: 0.1 },
    ]
    parts.push(surface(s > 0 ? wing : mirror(wing), 'y', WING))
    const wl = [{ le: [16.95, 0.08, 3.8] as [number, number, number], c: 1.38, t: 0.09 }, { le: [17.3, 2.35, 5.05] as [number, number, number], c: 0.55, t: 0.09 }]
    parts.push(surface(s > 0 ? wl : mirror(wl), 'x', TAIL))
    // engine nacelle with intake and exhaust
    const x = s * 5.75, y = -2.35
    parts.push(body([[-7.75, 0.86, 0.86, y], [-7.55, 1.02, 1.02, y], [-6.9, 1.08, 1.08, y], [-5.2, 1.04, 1.04, y], [-3.9, 0.84, 0.84, y], [-3.35, 0.56, 0.56, y], [-2.55, 0.16, 0.16, y]], NAC, 24, 2, x))
    parts.push(finish(new CylinderGeometry(0.84, 0.84, 0.06, 24).rotateX(Math.PI / 2).translate(x, y, -7.7), grey(0.04)))
    parts.push(finish(new CylinderGeometry(0.52, 0.52, 0.05, 20).rotateX(Math.PI / 2).translate(x, y, -3.33), grey(0.12)))
    const py = [{ le: [x, -1.45, -6.6] as [number, number, number], c: 4.6, t: 0.12 }, { le: [x, -0.95, -2.9] as [number, number, number], c: 3.4, t: 0.12 }]
    parts.push(surface(py, 'x', WING))
    const hs = [{ le: [0.5, 0.95, 13.4] as [number, number, number], c: 3.9, t: 0.1 }, { le: [6.2, 1.5, 16.95] as [number, number, number], c: 1.4, t: 0.09 }]
    parts.push(surface(s > 0 ? hs : mirror(hs), 'y', WING))
  }
  parts.push(surface([{ le: [0, 1.4, 10.4], c: 6.4, t: 0.11 }, { le: [0, 7.9, 16.3], c: 2.2, t: 0.1 }], 'x', TAIL))
  if (gear) {
    for (const s of [1, -1]) {
      parts.push(rod([s * 3.8, -1.6, 0.9], [s * 3.8, -3.65, 0.9], 0.13, grey(0.55)))
      for (const dx of [-0.35, 0.35]) parts.push(wheel(s * 3.8 + dx, -3.75, 0.9, 0.58, 0.36))
      parts.push(finish(new BoxGeometry(0.06, 1.5, 1.4).translate(s * 2.3, -2.4, 0.9), grey(0.7))) // gear door
    }
    parts.push(rod([0, -1.8, -13.6], [0, -3.65, -13.6], 0.09, grey(0.55)))
    for (const dx of [-0.2, 0.2]) parts.push(wheel(dx, -3.82, -13.6, 0.38, 0.22))
  }
  return {
    geo: mergeGeometries(parts),
    lights: [
      { p: [-17.1, 0.2, 4.4], kind: 'red' }, { p: [17.1, 0.2, 4.4], kind: 'green' }, { p: [0, 1.32, 19.0], kind: 'tail' },
      { p: [-17.1, 0.2, 4.8], kind: 'strobe' }, { p: [17.1, 0.2, 4.8], kind: 'strobe' }, { p: [0, 1.34, 19.05], kind: 'strobe' },
      { p: [0, 2.08, 1.5], kind: 'beacon' }, { p: [0, -2.08, 0.5], kind: 'beacon' },
      { p: [-2.4, -1.35, -3.6], kind: 'landing' }, { p: [2.4, -1.35, -3.6], kind: 'landing' },
    ],
  }
}

// --- light aircraft (high-wing four-seat single, ~8.3 m long, 11 m span) ---------------
function light(): AircraftModel {
  const WHITE = grey(0.86), TRIM: RGB = [0.42, 0.07, 0.06]
  const fuse: [number, number, number, number][] = [
    [-3.62, 0.42, 0.4, 0.0], [-3.2, 0.5, 0.5, 0.04], [-2.6, 0.54, 0.58, 0.1], [-2.25, 0.55, 0.63, 0.15], [-1.9, 0.56, 0.68, 0.19],
    [-1.5, 0.56, 0.7, 0.2], [-1.1, 0.56, 0.7, 0.2], [-0.7, 0.56, 0.69, 0.2], [-0.3, 0.55, 0.67, 0.2], [0.1, 0.53, 0.62, 0.2],
    [0.8, 0.44, 0.5, 0.24], [1.8, 0.33, 0.38, 0.3], [2.9, 0.22, 0.28, 0.35], [3.9, 0.13, 0.2, 0.39], [4.25, 0.05, 0.12, 0.4],
  ]
  const at = (z: number): [number, number] => {
    for (let i = 0; i < fuse.length - 1; i++) if (z <= fuse[i + 1][0]) { const k = (z - fuse[i][0]) / (fuse[i + 1][0] - fuse[i][0]); return [fuse[i][3] + k * (fuse[i + 1][3] - fuse[i][3]), fuse[i][2] + k * (fuse[i + 1][2] - fuse[i][2])] }
    return [0.4, 0.12]
  }
  const paint = (p: Vector3): RGB => {
    const [yc, h] = at(p.z)
    const rel = (p.y - yc) / h
    if (p.z > -2.4 && p.z < -1.75 && rel > 0.3) return grey(0.06) // windscreen
    if (p.z >= -1.75 && p.z < 0.15 && rel > 0.22 && rel < 0.88 && Math.abs(p.x) > 0.3) return grey(0.08) // side windows
    if (rel > -0.22 && rel < -0.06 && p.z > -3.1) return TRIM
    return WHITE
  }
  const parts: BufferGeometry[] = [body(fuse, paint, 32, 3.2)]
  parts.push(body([[-4.15, 0.01, 0.01, 0], [-4.05, 0.13, 0.13, 0], [-3.85, 0.22, 0.22, 0], [-3.62, 0.27, 0.27, 0]], grey(0.8), 16, 2))
  parts.push(finish(new BoxGeometry(0.11, 1.9, 0.03).translate(0, 0, -3.95), grey(0.07))) // propeller
  const wing = [
    { le: [0, 0.88, -1.95] as [number, number, number], c: 1.6, t: 0.13 },
    { le: [2.6, 0.96, -1.95] as [number, number, number], c: 1.6, t: 0.13 },
    { le: [5.5, 1.04, -1.78] as [number, number, number], c: 1.15, t: 0.12 },
  ]
  for (const s of [1, -1]) {
    parts.push(surface(s > 0 ? wing : mirror(wing), 'y', WHITE))
    parts.push(rod([s * 0.5, -0.42, -1.35], [s * 2.6, 0.9, -1.35], 0.04, WHITE, 6)) // wing strut
    parts.push(rod([s * 0.45, -0.45, -0.95], [s * 1.18, -1.02, -0.9], 0.035, grey(0.7), 6)) // main gear leg
    parts.push(wheel(s * 1.22, -1.08, -0.9, 0.25, 0.13))
    const hs = [{ le: [0.1, 0.4, 3.0] as [number, number, number], c: 1.2, t: 0.09 }, { le: [1.7, 0.4, 3.35] as [number, number, number], c: 0.75, t: 0.08 }]
    parts.push(surface(s > 0 ? hs : mirror(hs), 'y', WHITE))
  }
  // fin with a coloured tip: extra sections either side of the colour line keep it crisp
  const fin = (k: number, t: number): { le: [number, number, number]; c: number; t: number } => ({ le: [0, 0.4 + 1.2 * k, 2.55 + k], c: 1.65 - 0.9 * k, t })
  parts.push(surface([fin(0, 0.1), fin(0.64, 0.095), fin(0.66, 0.095), fin(1, 0.09)], 'x', (p: Vector3): RGB => (p.y > 1.18 ? TRIM : WHITE)))
  parts.push(rod([0, -0.4, -3.15], [0, -1.05, -3.2], 0.035, grey(0.7), 6))
  parts.push(wheel(0, -1.1, -3.2, 0.19, 0.1))
  return {
    geo: mergeGeometries(parts),
    lights: [
      { p: [-5.55, 1.04, -1.25], kind: 'red' }, { p: [5.55, 1.04, -1.25], kind: 'green' }, { p: [0, 0.42, 4.3], kind: 'tail' },
      { p: [-5.56, 1.04, -1.1], kind: 'strobe' }, { p: [5.56, 1.04, -1.1], kind: 'strobe' }, { p: [0, 1.63, 3.9], kind: 'beacon' },
      { p: [-1.6, 0.85, -1.96], kind: 'landing' },
    ],
  }
}

// --- helicopter (light single-engine, ~10.5 m rotor) -----------------------------------
function heli(): AircraftModel {
  const NAVY: RGB = [0.11, 0.14, 0.22], STRIPE = grey(0.78)
  const pod: [number, number, number, number][] = [
    [-2.6, 0.12, 0.14, -0.15], [-2.4, 0.5, 0.55, -0.08], [-2.0, 0.76, 0.82, 0.02], [-1.4, 0.86, 0.93, 0.1], [-0.6, 0.88, 0.94, 0.14],
    [0.3, 0.84, 0.9, 0.16], [1.0, 0.66, 0.72, 0.28], [1.6, 0.42, 0.46, 0.42], [2.0, 0.24, 0.26, 0.5],
  ]
  const at = (z: number): [number, number] => {
    for (let i = 0; i < pod.length - 1; i++) if (z <= pod[i + 1][0]) { const k = (z - pod[i][0]) / (pod[i + 1][0] - pod[i][0]); return [pod[i][3] + k * (pod[i + 1][3] - pod[i][3]), pod[i][2] + k * (pod[i + 1][2] - pod[i][2])] }
    return [0.5, 0.26]
  }
  const paint = (p: Vector3): RGB => {
    const [yc, h] = at(p.z)
    const rel = (p.y - yc) / h
    if (p.z < -0.9 && rel > -0.35) return [0.05, 0.06, 0.07] // canopy
    if (p.z >= -0.9 && p.z < 0.2 && rel > 0.05 && rel < 0.7 && Math.abs(p.x) > 0.45) return [0.05, 0.06, 0.07] // door windows
    if (rel > -0.42 && rel < -0.3) return STRIPE
    return NAVY
  }
  const parts: BufferGeometry[] = [body(pod, paint, 32, 2.3)]
  parts.push(body([[-0.7, 0.1, 0.1, 0.85], [-0.4, 0.42, 0.32, 0.95], [0.6, 0.45, 0.35, 0.95], [1.4, 0.3, 0.25, 0.85], [1.7, 0.1, 0.1, 0.8]], NAVY, 20, 2.6)) // engine cowling
  parts.push(body([[1.5, 0.24, 0.24, 0.5], [3.5, 0.17, 0.17, 0.58], [6.0, 0.11, 0.12, 0.68], [6.7, 0.08, 0.09, 0.7]], NAVY, 16, 2))
  parts.push(surface([{ le: [0, 0.6, 5.95], c: 0.95, t: 0.12 }, { le: [0, 1.75, 6.6], c: 0.55, t: 0.12 }], 'x', NAVY))
  parts.push(surface([{ le: [0, 0.65, 6.1], c: 0.7, t: 0.12 }, { le: [0, -0.1, 6.45], c: 0.42, t: 0.12 }], 'x', NAVY))
  for (const s of [1, -1]) {
    const hs = [{ le: [0.1, 0.62, 4.9] as [number, number, number], c: 0.5, t: 0.12 }, { le: [0.9, 0.62, 4.98] as [number, number, number], c: 0.4, t: 0.12 }]
    parts.push(surface(s > 0 ? hs : mirror(hs), 'y', NAVY))
    parts.push(rod([s * 0.98, -1.45, -1.85], [s * 0.98, -1.45, 1.25], 0.05, grey(0.55), 8)) // skid
    parts.push(rod([s * 0.98, -1.45, -1.85], [s * 0.98, -1.2, -2.35], 0.05, grey(0.55), 8))
    for (const z of [-1.05, 0.55]) parts.push(rod([s * 0.5, -0.65, z], [s * 0.98, -1.45, z], 0.045, grey(0.55), 8))
  }
  parts.push(finish(new BoxGeometry(0.03, 1.5, 0.12).translate(-0.18, 1.15, 6.55), grey(0.08))) // tail rotor (blurred blade)
  parts.push(finish(new CylinderGeometry(0.09, 0.12, 0.55, 10).translate(0, 1.45, -0.3), grey(0.25))) // mast
  const blades: BufferGeometry[] = [finish(new CylinderGeometry(0.2, 0.2, 0.16, 12), grey(0.15))]
  for (let i = 0; i < 3; i++) {
    const g = surface([{ le: [0.25, 0, -0.14], c: 0.3, t: 0.12 }, { le: [5.2, 0, -0.14], c: 0.28, t: 0.1 }], 'y', grey(0.09))
    g.rotateY((i * Math.PI * 2) / 3)
    blades.push(g)
  }
  return {
    geo: mergeGeometries(parts), rotor: mergeGeometries(blades), rotorPos: [0, 1.76, -0.3],
    lights: [
      { p: [-0.9, 0.2, -0.3], kind: 'red' }, { p: [0.9, 0.2, -0.3], kind: 'green' }, { p: [0, 0.72, 6.75], kind: 'tail' },
      { p: [0, 1.25, 0.8], kind: 'beacon' }, { p: [0, -0.8, -0.4], kind: 'beacon' }, { p: [0, -0.8, -2.0], kind: 'landing' },
    ],
  }
}

export function aircraftModel(kind: AircraftKind): AircraftModel {
  if (kind === 'airliner') return airliner(false)
  if (kind === 'approach') return airliner(true)
  if (kind === 'light') return light()
  return heli()
}
