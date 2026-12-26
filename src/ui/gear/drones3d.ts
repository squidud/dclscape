// Drones, laid out from the makers' manual drawings and published sizes (millimetres):
// motor spacing, arm roots and body widths are measured from the top and front views.

import { BufferAttribute, BufferGeometry, Quaternion, Vector3, type Material, type Object3D } from 'three'
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

import { backSide, cut, leftSide, lensOn, plate, rightSide } from './hardware'
import { Kit, blade, cap, glassStack, loft, outline, rect, ribbed } from './parts'

const PI = Math.PI
type P2 = [number, number]
type P3 = [number, number, number]

/** a faceted shell: each section gives the left half of its outline from top to bottom, the right half mirrors it */
function hull(sections: { z: number; p: P2[] }[]): BufferGeometry {
  const rings = sections.map(({ z, p }) => [...[...p].reverse(), ...p.map(([x, y]): P2 => [-x, y])].map(([x, y]) => new Vector3(x, y, z)))
  const n = rings[0].length, pos: number[] = []
  const tri = (a: Vector3, b: Vector3, c: Vector3): void => { pos.push(...a.toArray(), ...b.toArray(), ...c.toArray()) }
  for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < n; j++) {
    const a = rings[i][j], b = rings[i][(j + 1) % n], c = rings[i + 1][j], d = rings[i + 1][(j + 1) % n]
    tri(a, b, c); tri(c, b, d)
  }
  const first = rings[0], last = rings[rings.length - 1]
  for (let j = 1; j < n - 1; j++) { tri(first[0], first[j + 1], first[j]); tri(last[0], last[j], last[j + 1]) }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.computeVertexNormals()
  return toCreasedNormals(g, 0.2)
}

/** a tapering arm with a rounded-square section between two points */
function beam(k: Kit, a: P3, b: P3, s0: P2, s1: P2, n: number, m: Material, parent: Object3D): void {
  const A = new Vector3(...a), B = new Vector3(...b), L = A.distanceTo(B)
  const o = k.add(loft([{ z: 0, w: s0[0], h: s0[1], n }, { z: L, w: s1[0], h: s1[1], n }], 48, 1), m, {}, parent)
  o.position.copy(A)
  o.quaternion.copy(new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), B.sub(A).normalize()))
}

/** a motor with its folding propeller: ribbed can, two blades on hinges */
function motor(k: Kit, r: number, h: number, prop: number, chord: number, angle: number, p: { x: number; y: number; z: number }, tone: string, parent: Object3D): void {
  const g = k.group(p, parent), up = k.group({ rx: -PI / 2 }, g), steel = k.metal('#8f9297')
  k.turn([[-h * 0.1, r * 0.8], [-h * 0.1, r * 1.04], [h * 0.24, r * 1.04], [h * 0.24, r * 0.9]], k.plastic(tone), {}, up, 0.3)
  k.add(ribbed(h * 0.27, h * 0.5, r * 0.97, 40, r * 0.03), k.metal('#26282b'), {}, up)
  k.turn([[h * 0.5, r * 0.9], [h * 0.5, r], [h * 0.92, r], [h, r * 0.9], [h, 0.01]], k.metal('#4a4d52'), {}, up, 0.2)
  k.turn([[h, r * 0.62], [h * 1.12, r * 0.62], [h * 1.12, 0.01]], k.plastic('#1b1c1e'), {}, up, 0.2)
  k.slab(plate(0, 0, r * 1.7, r * 0.62, r * 0.3), h * 1.08, h * 1.3, k.plastic('#33363a'), 0.4, 0.4, { rz: angle }, up)
  for (const s of [0, PI]) {
    const b = k.group({ y: h * 1.24, ry: angle + s }, g)
    k.knob(r * 0.24, h * 0.16, steel, { x: r * 0.58, y: h * 0.04, rx: -PI / 2 }, b, 0.2)
    k.add(blade(prop, chord), k.plastic('#2a2c2f'), {}, b)
  }
}

/** a round camera eye of the obstacle sensors */
const eye = (k: Kit, r: number, p: object, parent: Object3D, deep = 3): void => {
  const g = k.group(p, parent)
  k.turn([[-deep, r * 1.4], [1.2, r * 1.4], [1.2, r * 1.1], [-0.4, r]], k.plastic('#1b1c1e'), {}, g, 0.2)
  k.add(cap(r * 1.02, r * 0.3, -0.6), k.glass('#7a6bff', 1), {}, g)
  k.add(cap(r, 0.02, -1.2), k.gloss(), {}, g)
}

export function mavic3(k: Kit): void {
  const g = k.root, shell = k.plastic('#54575c'), mid = k.plastic('#3a3d41'), dark = k.plastic('#232527'), tone = '#54575c'
  // a wedge that narrows towards the tail; the brow leans out over the camera
  k.add(hull([
    { z: -117, p: [[17, 19], [30, 10], [32, -10], [21, -21]] }, { z: -101, p: [[22, 30], [37, 15], [38, -13], [27, -29]] },
    { z: -10, p: [[27, 34], [42, 16], [42, -15], [30, -32]] }, { z: 48, p: [[28, 35], [44, 18], [43, -15], [31, -32]] }, { z: 58, p: [[27, 33], [42, 17], [40, -14], [28, -27]] },
  ]), shell, {}, g)
  k.add(hull([
    { z: 36, p: [[27.4, 35.2], [44.6, 19], [44.6, 4], [30, 3]] }, { z: 94, p: [[25, 33.4], [44, 20], [43, 5], [30, 6]] }, { z: 113, p: [[18, 26], [30, 19.6], [29.4, 8.6], [22, 8.4]] },
  ]), shell, {}, g)
  k.slab(outline([[-17, 23.4, 4], [17, 23.4, 4], [26, 18.4, 3], [25.4, 10.6, 3], [-25.4, 10.6, 3], [-26, 18.4, 3]]), 112.6, 114, dark, 0.3, 0.3, {}, g)
  // hollow behind the camera, with cheeks beside it
  k.slab(outline([[-37, 13, 5], [37, 13, 5], [35, -12, 5], [24, -25, 5], [-24, -25, 5], [-35, -12, 5]]), 57.6, 58.6, k.matte(), 0, 0, {}, g)
  for (const s of [-1, 1]) k.add(hull([{ z: 50, p: [[2, 14], [3.4, 10], [3.4, -12], [2, -18]] }, { z: 80, p: [[1.6, 13], [2.6, 9], [2.6, -4], [1.6, -9]] }]), mid, { x: s * 40, y: 0 }, g)
  // battery along the top with its seam, cooling slots by the tail
  k.add(hull([{ z: -99, p: [[13, 31.6], [16, 29], [16, 26]] }, { z: -10, p: [[15, 35.4], [19, 33], [19, 30]] }, { z: 26, p: [[13, 36], [17, 34], [17, 31]] }]), mid, {}, g)
  for (let i = 0; i < 6; i++) k.box(1.8, 1.4, 17, 0.2, k.matte(), { x: -8 + i * 3.2, y: 32, z: -87, rx: -0.042 }, g)
  for (const s of [-1, 1]) {
    eye(k, 6, { x: s * 37.4, y: 14.6, z: 104.4, ry: s * 0.92 }, g, 9)
    eye(k, 5.2, { x: s * 28, y: 21.6, z: -108.6, ry: PI - s * 0.6, rx: 0 }, g, 9)
    const side = s > 0 ? leftSide(k, 41.6, 0, g) : rightSide(k, 41.6, 0, g)
    // slots and seams on the sides (x runs backwards on the left, forwards on the right)
    for (let i = 0; i < 2; i++) k.slab(outline([[0, 0, 1], [5, 0, 1], [1, -14, 1], [-4, -14, 1]].map(([x, y, r]): P3 => [s * (62 + i * 9 + x), 12 + y, r])), -1.4, 0.8, k.matte(), 0, 0, {}, side)
    k.slab(rect(Math.min(s * -44, s * 96), 4.4, Math.max(s * -44, s * 96), 5.2, 0.2), -1, 1.1, k.matte(), 0, 0, {}, side)
    // front arms: out and a little forward from the shoulders; legs under their motors
    k.add(hull([{ z: 12, p: [[6, 13], [9, 8], [9, -8], [6, -13]] }, { z: 48, p: [[6, 14], [10, 9], [10, -9], [6, -14]] }]), mid, { x: s * 43, y: 3 }, g)
    beam(k, [s * 44, 7, 32], [s * 146, 14, 67], [19, 22], [14, 17], 4, shell, g)
    k.turn([[-16, 0.01], [-16, 14.6], [6, 15.6], [6, 0.01]], shell, { x: s * 156, y: 14, z: 70, rx: -PI / 2 }, g, 1.6)
    motor(k, 15.4, 21, 119, 25, s * 0.55 + (s > 0 ? 0.3 : 2.9), { x: s * 156, y: 21, z: 70 }, tone, g)
    beam(k, [s * 156, 2, 70], [s * 158, -61, 73], [17, 22], [9, 11], 3.4, mid, g)
    // rear arms: low on the tail, splayed well behind it, with short feet
    k.turn([[-12, 0.01], [-12, 13], [11, 13], [11, 0.01]], mid, { x: s * 37, y: -10, z: -88, rx: -PI / 2 }, g, 2)
    beam(k, [s * 39, -11, -89], [s * 119, -15, -174], [20, 21], [15, 17], 4, shell, g)
    k.turn([[-22, 0.01], [-20, 9], [-8, 14.6], [6, 15.6], [6, 0.01]], shell, { x: s * 128, y: -13, z: -182, rx: -PI / 2 }, g, 1.4)
    motor(k, 15.4, 21, 119, 25, s * -0.8 + (s > 0 ? 0.2 : 2.8), { x: s * 128, y: -6, z: -182 }, tone, g)
    k.slab(plate(0, 0, 9, 4), 0, 1, k.glow('#fff', 0.7), 0.1, 0.1, { x: s * 128, y: -16, z: -197.6, ry: PI }, g)
  }
  // belly: cooling ribs, two downward eyes and the lamp
  const D = k.group({ y: -32, rx: PI / 2 }, g)
  k.slab(rect(-22, -94, 22, 34, 4), -1, 1.4, mid, 0.4, 0.4, {}, D)
  for (let i = 0; i < 9; i++) k.box(1.2, 116, 0.8, 0, k.matte(), { x: -18 + i * 4.5, y: -30, z: 1.5 }, D)
  for (const y of [18, -46]) { k.slab(plate(0, y, 26, 18, 6), 1, 2.6, dark, 0.3, 0.3, {}, D); eye(k, 5.6, { y, z: 2.4 }, D) }
  k.slab(plate(0, -72, 20, 8), 1, 2.8, k.glow('#fff', 0.6), 0.2, 0.2, {}, D)
  // tail: power key and charge lamps
  const B = backSide(k, -117, g)
  k.slab(outline([[-26, 6, 3], [26, 6, 3], [27, -9, 3], [18, -17, 3], [-18, -17, 3], [-27, -9, 3]]), -0.4, 1.4, mid, 0.4, 0.4, {}, B)
  k.slab(plate(10, -4, 9, 8, 2.4), 1.2, 2.2, dark, 0.3, 0.3, {}, B); for (let i = 0; i < 4; i++) k.box(1.4, 3.4, 0.6, 0, k.glow('#fff', 0.9), { x: -14 + i * 4.6, y: -4, z: 1.5 }, B)
  mavicHead(k, g, 0, -7, 88)
}

/** the three-camera head: a six-sided face with two small windows above a large one */
export function mavicHead(k: Kit, parent: Object3D, x: number, y: number, z: number): void {
  const g = k.group({ x, y, z }, parent), arm = k.metal('#5e6166'), body = k.plastic('#3a3d41'), edge = k.metal('#33363a')
  const six = (e: number): P3[] => [[-15 - e, 21 + e, 4], [15 + e, 21 + e, 4], [22 + e, 6, 5], [16 + e, -19 - e, 5], [-16 - e, -19 - e, 5], [-22 - e, 6, 5]]
  k.slab(outline(six(1)), -14, 15, body, 4, 3, {}, g)
  k.slab(outline(six(-1)), 14.6, 17, k.plastic('#232527'), 0.8, 0.8, {}, g)
  // windows, each over its own lens
  const window = (p: P3[], lx: number, ly: number, r: number, coat: string): void => {
    const grow = p.map(([a, b, q]): P3 => [lx + (a - lx) * 1.12, ly + (b - ly) * 1.12, q])
    k.slab(cut(outline(grow), [outline(p)]), 16.6, 18, edge, 0, 0, {}, g)
    k.slab(outline(p), 16.4, 16.9, k.gloss('#0a0b0c'), 0, 0, {}, g)
    k.turn([[16.8, r * 1.2], [17.4, r * 1.2], [17.4, r]], edge, { x: lx, y: ly }, g, 0.1)
    glassStack(k, r, 17.2, r * 1.2, coat, r * 0.12, { blades: 7, curve: 0.6, open: 1 }, k.group({ x: lx, y: ly }, g))
  }
  window([[-13, -1.6, 3], [13, -1.6, 3], [14.6, -7, 3], [11.6, -17, 3.4], [-11.6, -17, 3.4], [-14.6, -7, 3]], 0, -9.2, 6.6, '#ff9a5c')
  window([[-14, 18, 2], [-1.8, 18, 2], [-1.8, 1.8, 2], [-17.4, 1.8, 2.4], [-18.6, 6, 2]], -9.4, 9.4, 4.6, '#7a8cff')
  window([[14, 18, 2], [1.8, 18, 2], [1.8, 1.8, 2], [17.4, 1.8, 2.4], [18.6, 6, 2]], 9.4, 9.4, 4.6, '#8f7bff')
  // tilt motor on one side, the yoke round the back to the pan motor in the brow
  k.add(ribbed(0, 9, 12.4, 34, 0.7), edge, { x: -21, y: 1, z: 0, ry: -PI / 2 }, g); k.turn([[8.8, 11.6], [10, 10.4], [10, 0.01]], arm, { x: -21, y: 1, ry: -PI / 2 }, g, 0.3)
  k.turn([[0, 11], [8, 11], [9, 9.6], [9, 0.01]], arm, { x: 21, y: 1, ry: PI / 2 }, g, 0.4)
  beam(k, [25, 1, -4], [25, 5, -25], [9, 17], [9, 13], 4, arm, g); beam(k, [28, 6, -25], [-8, 8, -26], [9, 12], [9, 12], 4, arm, g)
  k.turn([[-6, 0.01], [-6, 11], [8, 11], [8, 0.01]], arm, { x: -4, y: 7, z: -24 }, g, 0.8)
  k.rod([-4, 8, -22], [-4, 22, -16], 6, 7, arm, g)
}

export function mini2(k: Kit): void {
  const g = k.root, tone = '#7d8085', shell = k.plastic(tone), dark = k.plastic('#33363a'), mid = k.plastic('#5b5e63')
  k.add(hull([
    { z: -54, p: [[14, 14], [22, 6], [23, -10], [16, -16]] }, { z: -44, p: [[17, 20], [27, 9], [28, -11], [20, -19]] }, { z: 14, p: [[18, 21], [28, 10], [28, -11], [21, -20]] },
    { z: 44, p: [[18, 20], [28, 9], [27, -10], [20, -19]] },
  ]), shell, {}, g)
  // brow with its lamp and the mesh corners
  k.add(hull([{ z: 26, p: [[18.4, 21.2], [28.6, 10.6], [28.6, 3], [20, 2]] }, { z: 66, p: [[17, 20], [27.6, 10], [27, 3.4], [19, 3.6]] }, { z: 82, p: [[12, 15.4], [21, 9.4], [20.4, 4.6], [14, 4.6]] }]), shell, {}, g)
  k.slab(plate(0, 10.6, 16, 2), 81.6, 82.6, k.glow('#fff', 0.9), 0.1, 0.1, {}, g)
  k.slab(outline([[-24, 7, 3], [24, 7, 3], [23, -9, 3], [16, -16, 3], [-16, -16, 3], [-23, -9, 3]]), 43.6, 44.6, k.matte(), 0, 0, {}, g)
  for (const s of [-1, 1]) {
    const m = k.group({ x: s * 24, y: 7, z: 74, ry: s * 1.18 }, g)
    k.slab(plate(0, 0, 12, 5.4, 2.2), -1.6, 0.8, dark, 0.2, 0.2, {}, m)
    for (let i = 0; i < 8; i++) k.knob(0.6, 0.3, k.matte('#77797d'), { x: -3.6 + (i % 4) * 2.4, y: i < 4 ? 1.1 : -1.1, z: 0.7 }, m, 0)
    k.add(hull([{ z: 38, p: [[1.4, 8], [2.4, 5], [2.4, -10], [1.4, -15]] }, { z: 58, p: [[1.2, 7], [2, 4], [2, -5], [1.2, -8]] }]), mid, { x: s * 25.6 }, g)
    const side = s > 0 ? leftSide(k, 28, 0, g) : rightSide(k, 28, 0, g)
    k.slab(plate(s * 25, 6, 16, 4), -0.8, 0.6, k.matte(), 0, 0, { rz: -s * 0.06 }, side)
    k.slab(rect(Math.min(s * -40, s * 44), -1.2, Math.max(s * -40, s * 44), -0.7, 0.1), -1, 0.4, k.matte(), 0, 0, {}, side)
    // front arms with the flat antenna legs
    k.box(9, 19, 20, 3, shell, { x: s * 28, y: 5, z: 38 }, g)
    beam(k, [s * 28, 7, 40], [s * 81, 11, 61], [12, 13], [9.4, 10], 4, shell, g)
    k.turn([[-9, 0.01], [-9, 8.4], [3, 9.8], [3, 0.01]], shell, { x: s * 87, y: 11, z: 63, rx: -PI / 2 }, g, 1)
    motor(k, 9.6, 12, 60, 14, s * 0.6 + (s > 0 ? 0.2 : 3), { x: s * 87, y: 15, z: 63 }, tone, g)
    k.slab(rect(-5.6, -36, 5.6, 12, 3), -2.4, 2.4, mid, 0.8, 0.8, { x: s * 92, y: 6, z: 70, ry: s * 0.6, rx: 0.12 }, g)
    // rear arms on low hinges, curving outwards
    k.turn([[-9, 0.01], [-9, 9], [8, 9], [8, 0.01]], shell, { x: s * 26, y: -7, z: -30, rx: -PI / 2 }, g, 1.4); k.screw({ x: s * 26, y: -16.2, z: -30, rx: PI / 2 }, 2.6, g)
    beam(k, [s * 27, -7, -31], [s * 58, -7, -48], [14, 15], [12, 12], 3.6, shell, g); beam(k, [s * 57, -7, -47.6], [s * 78, -8, -61], [12, 12], [10, 10], 3.6, shell, g)
    k.turn([[-12, 0.01], [-11, 8.6], [3, 9.8], [3, 0.01]], shell, { x: s * 83, y: -7, z: -64, rx: -PI / 2 }, g, 1)
    motor(k, 9.6, 12, 60, 14, s * -0.7 + (s > 0 ? 0.3 : 2.9), { x: s * 83, y: -3, z: -64 }, tone, g)
    beam(k, [s * 17, -14, -46], [s * 19, -25, -50], [6, 10], [3.4, 5], 3.4, shell, g)
  }
  // battery cover and sockets at the tail, downward eyes
  const B = backSide(k, -54, g)
  k.slab(outline([[-13, 11, 3], [13, 11, 3], [17, 4, 3], [15, -6, 3], [-15, -6, 3], [-17, 4, 3]]), -0.4, 1.2, mid, 0.4, 0.4, {}, B); k.slab(plate(0, -10.4, 24, 4, 1.4), -0.4, 0.8, dark, 0.1, 0.1, {}, B)
  const D = k.group({ y: -19.4, rx: PI / 2 }, g)
  k.slab(rect(-15, -34, 15, 36, 3), -1, 1, mid, 0.3, 0.3, {}, D)
  for (const x of [-7, 7]) eye(k, 3.4, { x, y: -22, z: 1 }, D)
  k.slab(plate(0, 26, 9, 6), 0.8, 1.6, dark, 0.2, 0.2, {}, D); for (let i = 0; i < 4; i++) k.knob(0.8, 0.3, k.glow('#fff', 0.9), { x: -4.5 + i * 3, y: 18, z: 1 }, D, 0)
  for (let i = 0; i < 7; i++) k.box(18, 0.9, 0.5, 0, k.matte(), { y: -10 + i * 3.4, z: 1.1 }, D)
  mini2Head(k, g, 0, -4, 66)
}

/** the small camera pod: a rounded block with a square window */
export function mini2Head(k: Kit, parent: Object3D, x: number, y: number, z: number): void {
  const h = k.group({ x, y, z }, parent), arm = k.metal('#6d7075'), body = k.plastic('#4a4d52')
  k.add(loft([{ z: -11, w: 18, h: 13, n: 3.4 }, { z: -8, w: 23, h: 18, n: 3.6 }, { z: 6, w: 24, h: 19.4, n: 3.8 }, { z: 10, w: 22, h: 17.6, n: 4 }]), body, {}, h)
  k.slab(rect(-9.4, -7.2, 9.4, 7.2, 3), 9.6, 11, k.plastic('#26282b'), 0.3, 0.3, {}, h); k.slab(rect(-7.6, -5.6, 7.6, 5.6, 2.2), 10.8, 11.3, k.gloss('#0a0b0c'), 0.1, 0.1, {}, h)
  k.turn([[11.2, 5], [11.8, 5], [11.8, 4.2]], k.metal('#33363a'), {}, h, 0.1)
  glassStack(k, 4.2, 11.6, 6, '#62ff9c', 0.6, { blades: 0, curve: 1, open: 1 }, h)
  k.turn([[0, 7.4], [5.4, 7.4], [6.2, 6.4], [6.2, 0.01]], arm, { x: 11, ry: PI / 2, z: -1 }, h, 0.3); k.knob(5.6, 2.6, arm, { x: -11, ry: -PI / 2, z: -1 }, h, 0.4)
  beam(k, [14, 0, -4], [14, 1, -17], [5.4, 11], [5.4, 9], 4, arm, h); beam(k, [16, 1.4, -17], [-3, 2, -17.6], [6, 9], [6, 9], 4, arm, h)
  k.turn([[-4, 0.01], [-4, 7], [5, 7], [5, 0.01]], arm, { x: -2, y: 1.6, z: -16.4 }, h, 0.6); k.rod([-2, 3, -15], [-2, 13, -11], 4, 5, arm, h)
}

export function inspire3(k: Kit): void {
  const g = k.root, tone = '#4a4d52', shell = k.plastic('#45484c'), mid = k.plastic('#33363a'), dark = k.plastic('#1f2022'), mg = k.metal('#6d7075'), carbon = k.carbon()
  // a tall, narrow body that rises to the nose; the belly steps up in front to clear the camera
  k.add(hull([
    { z: -114, p: [[20, 84], [33, 64], [36, 4], [36, -40], [30, -55]] }, { z: -56, p: [[22, 100], [36, 76], [39, 10], [38, -44], [32, -57]] }, { z: 40, p: [[22, 112], [36, 84], [41, 20], [38, -40], [30, -57]] },
    { z: 84, p: [[20, 113], [33, 84], [36, 34], [33, -4], [25, -22]] }, { z: 126, p: [[17, 109], [27, 84], [29, 48], [26, 22], [20, 10]] }, { z: 192, p: [[11, 97], [17, 82], [17, 58], [15, 38], [10, 29]] },
  ]), shell, {}, g)
  // camera for the pilot on top of the nose
  const p = k.group({ y: 118, z: 160 }, g)
  k.add(hull([{ z: -30, p: [[8, 4], [12, 0], [13, -12], [10, -18]] }, { z: 8, p: [[12, 18], [18, 12], [18, -12], [13, -19]] }, { z: 22, p: [[11, 17], [17, 11], [17, -11], [12, -17]] }]), mid, {}, p)
  k.turn([[21, 12], [27, 12], [27, 10]], dark, {}, p, 0.4); eye(k, 9, { z: 26 }, p)
  // recorder door and power button on the back of the hump
  k.slab(outline([[-15, 22, 8], [15, 22, 8], [18, -10, 8], [10, -24, 8], [-10, -24, 8], [-18, -10, 8]]), -1, 2.4, mid, 0.8, 0.8, { y: 106.4, z: -8, rx: -PI / 2 - 0.12 }, g)
  const B = backSide(k, -114, g)
  k.slab(outline([[-13, 80, 4], [13, 80, 4], [20, 70, 4], [-20, 70, 4]]), -2, 2.4, dark, 0.6, 0.6, {}, B)
  for (const s of [-1, 1]) {
    // twin batteries
    k.slab(rect(s * 18.4 - 17, -52, s * 18.4 + 17, 66, 4), -2, 36, dark, 2.4, 2, {}, B)
    for (const y of [50, -36]) k.slab(plate(s * 18.4, y, 18, 16, 2), 35.6, 36.8, mid, 0.3, 0.3, {}, B)
    for (let i = 0; i < 6; i++) k.box(24, 1.6, 0.8, 0, k.matte(), { x: s * 18.4, y: -14 + i * 9, z: 36.2 }, B)
    // cooling slots along the side
    const side = s > 0 ? leftSide(k, 40, 0, g) : rightSide(k, 40, 0, g)
    for (let i = 0; i < 7; i++) k.slab(outline([[0, 0, 1.4], [6, 0, 1.4], [0, -30, 1.4], [-6, -30, 1.4]].map(([x, y, r]): P3 => [s * (40 + i * 10 + x), y - 2, r])), -4, 0.8, k.matte(), 0, 0, {}, side)
    // the arms: a thick tube and a thinner one behind it, down and out to the bar that carries both motors
    k.turn([[-22, 0.01], [-22, 24], [22, 24], [22, 0.01]], mid, { x: s * 44, y: 54, z: 66, ry: s * 1.2, rx: 0 }, g, 3)
    k.rod([s * 40, 58, 74], [s * 256, -62, 2], 16.5, 16.5, carbon, g); k.rod([s * 52, 51, 70], [s * 84, 33.4, 59.4], 19, 19, mid, g); k.rod([s * 212, -37.6, 16.6], [s * 246, -56.4, 5.4], 18.6, 18.6, mg, g)
    k.rod([s * 36, 48, 30], [s * 252, -64, -44], 11.4, 11.4, carbon, g); k.rod([s * 38, 47, 29], [s * 66, 32.4, 19.6], 13.4, 13.4, mid, g)
    k.rod([s * 38, 4, 40], [s * 246, -106, -22], 5, 5, carbon, g); k.rod([s * 250, -62, -20], [s * 248, -112, -22], 8, 6, mg, g)
    k.rod([s * 304, -66, 206], [s * 229, -66, -208], 11.6, 11.6, carbon, g); k.rod([s * 272.6, -66, 32], [s * 254, -66, -70], 15, 15, mg, g)
    for (const [z0, z1] of [[150, 200], [-200, -150]]) { const at = (z: number): number => 266.4 + z * 0.1812; k.rod([s * at(z0), -66, z0], [s * at(z1), -66, z1], 13.6, 13.6, mid, g) }
    for (const [mx, z, a] of [[307, 222, 0.35], [226, -224, 1.05]]) {
      const m = k.group({ x: s * mx, y: -64, z }, g), f = z > 0 ? 1 : -1
      k.turn([[-22, 0.01], [-22, 21], [10, 24], [10, 0.01]], shell, { rx: -PI / 2 }, m, 2)
      motor(k, 22.6, 30, 209, 40, s * a + (s > 0 ? 0.2 : 2.9), { x: 0, y: 11, z: 0 }, tone, m)
      k.slab(plate(0, -3, 26, 10, 2), 21, 24.6, dark, 0.4, 0.4, { ry: f > 0 ? 0 : PI }, m)
      // tapering landing leg with its light strip and side eye
      k.add(loft([{ z: 0, w: 15, h: 17, n: 3.4 }, { z: 80, w: 22, h: 26, n: 3.4 }, { z: 102, w: 38, h: 40, n: 2.6 }], 48, 4), shell, { y: -117, rx: -PI / 2 }, m); k.box(16, 8, 18, 2.4, k.rubber(), { y: -119 }, m)
      k.box(2, 34, 1.6, 0.2, k.glow('#fff', 0.8), { y: -74, z: f * 11.4, rx: f * -0.05 }, m)
      eye(k, 6.4, { x: s * 18, y: -26, z: f * 4, ry: s * PI / 2 }, m)
    }
  }
  // the camera on its three-axis head: lock ring under the nose, one curved arm, an eight-sided body
  const c = k.group({ y: -97, z: 214 }, g)
  k.turn([[84, 26], [96, 26], [96, 20], [136, 18]], mid, { z: -28, rx: -PI / 2 }, c, 0.6); k.add(ribbed(92, 108, 26.6, 60, 0.8), dark, { z: -28, rx: -PI / 2 }, c); k.turn([[60, 23], [84, 23], [84, 21]], mg, { z: -28, rx: -PI / 2 }, c, 0.6)
  k.slab(outline([[-14, 64, 5], [14, 64, 5], [10, 42, 14], [-12, 30, 18], [-40, 24, 16], [-46, 6, 8], [-46, -14, 8], [-64, -14, 8], [-64, 14, 16], [-54, 36, 18], [-24, 46, 16]]), -40, -22, mg, 2.4, 2, {}, c)
  k.turn([[0, 13], [22, 13], [24, 11], [24, 0.01]], mg, { x: -44, y: 0, z: -8, ry: -PI / 2 }, c, 0.6); beam(k, [-58, 0, -31], [-58, 0, -4], [14, 26], [12, 22], 4, mg, c)
  k.turn([[0, 19], [18, 19], [21, 17], [21, 0.01]], mg, { x: 43, y: 0, z: -8, ry: PI / 2 }, c, 0.6)
  const oct = (r: number): P3[] => [[-r * 0.5, r, 4], [r * 0.5, r, 4], [r, r * 0.5, 4], [r, -r * 0.5, 4], [r * 0.5, -r, 4], [-r * 0.5, -r, 4], [-r, -r * 0.5, 4], [-r, r * 0.5, 4]]
  k.slab(outline(oct(45)), -38, 14, shell, 5, 4, {}, c); k.slab(outline(oct(42)), 13.6, 17, dark, 0.8, 0.8, {}, c)
  for (let i = 0; i < 8; i++) k.screw({ x: Math.cos(i * PI / 4 + PI / 8) * 41, y: Math.sin(i * PI / 4 + PI / 8) * 41, z: 16.8 }, 2.2, c)
  for (let i = 0; i < 7; i++) k.box(26, 1.8, 0.8, 0, k.matte(), { y: -14 + i * 4.8, z: -38.4 }, c)
  k.add(ribbed(16, 22, 37.6, 90, 0.8), mg, {}, c); k.turn([[21.8, 37], [24, 36], [24, 29]], k.metal('#a9acb1'), {}, c, 0.3)
  k.slab(outline([[-4, 35, 2], [4, 35, 2], [3, 47, 3], [-3, 47, 3]]), 18, 23, dark, 0.6, 0.6, { rz: -2.3 }, c)
  lensOn(k, 'dji-dl-35', c, { z: 23 })
}
