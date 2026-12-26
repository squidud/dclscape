// The older cameras: a clockwork 16 mm film camera, a tape camcorder and a shoulder news camera.
// Built from period brochures, photographs and a maker's outline drawing (millimetres).

import { Path, type Object3D } from 'three'

import { backSide, bnc, cut, leftSide, lensOn, plate, press, rightSide, topSide } from './hardware'
import { Kit, cap, glassStack, loft, outline, rect, ribbed } from './parts'

const PI = Math.PI
type P3 = [number, number, number]

/** 16 mm: a leather-covered body with chrome edges, a three-lens turret and a winding crank on the right side */
export function film16(k: Kit): void {
  const g = k.root, skin = k.leather('#1f2022'), chrome = k.metal('#c9ccd0'), dark = k.metal('#1f2022'), black = k.plastic('#26282b'), ink = k.paint('#eceef1')
  const w = 32, D = 149
  const R = rightSide(k, w, 0, g), L = leftSide(k, w, 0, g)
  // the shell seen from the side, with its lower rear corner cut off; a bright rim runs around both faces
  const shell = (e: number, s: number): ReturnType<typeof outline> => outline(([[e, 87 - e, 7], [D - e, 87 - e, 9], [D - e, -62, 10], [D - 13 - e, -88 + e, 9], [e, -88 + e, 7]] as P3[]).map(([x, y, r]) => [x * s, y, r]))
  k.slab(shell(0, 1), -2 * w, 0, k.metal('#3a3d41'), 1.6, 1.4, {}, L)
  for (const [S, s] of [[L, 1], [R, -1]] as [Object3D, number][]) { k.slab(shell(1.4, s), -0.4, 1.4, chrome, 0.4, 0.4, {}, S); k.slab(shell(5, s), 1, 2.2, skin, 0.3, 0.3, {}, S) }
  // the foot under the front half
  k.slab(outline([[2, -87, 1], [92, -87, 1], [84, -110, 3], [4, -110, 3]]), -57, -7, k.metal('#8f9297'), 0.8, 0.8, {}, L)
  for (const [S, s] of [[L, 1], [R, -1]] as [Object3D, number][]) k.slab(outline(([[8, -92, 2], [84, -92, 2], [78, -105, 2], [9, -105, 2]] as P3[]).map(([x, y, r]) => [x * s, y, r])), -7.4, -6.2, skin, 0.2, 0.2, {}, S)
  k.slab(rect(-20, -105, 20, -92, 2), -3.4, -1.6, skin, 0.2, 0.2, {}, g)
  // right side: spring drum, crank, speed dial, counters and levers
  const q = (x: number): number => -x
  k.turn([[2, 27], [3.2, 27], [3.2, 24.6], [2.4, 24]], chrome, { x: q(100), y: 50 }, R, 0.2)
  k.knob(24, 0.6, black, { x: q(100), y: 50, z: 2 }, R, 0)
  for (let i = 0; i < 20; i++) k.box(1.8, 0.4, 0.2, 0, ink, { x: q(100) + Math.cos(i * PI / 10) * 21, y: 50 + Math.sin(i * PI / 10) * 21, z: 2.8, rz: i * PI / 10 }, R)
  k.slab(rect(q(86), 66, q(46), 78, 1.4), 2, 3, chrome, 0.2, 0.2, {}, R)
  k.slab(rect(q(84.6), 67.4, q(47.4), 76.6, 1), 2.9, 3.2, k.metal('#6d7075'), 0, 0, {}, R)
  const arm = k.group({ x: q(80), y: 48, z: 2, rz: -0.1 }, R)
  k.turn([[0, 11], [3, 11], [3, 8], [9, 8], [9, 0.01]], chrome, {}, arm, 0.4); k.screw({ z: 13.4 }, 3, arm)
  k.slab(outline([[-8.4, 9, 8], [8.4, 9, 8], [7, -30, 6], [5.4, -112, 3], [6.4, -148, 6], [-6.4, -148, 6], [-5.4, -112, 3], [-7, -30, 6]]), 8.6, 13, chrome, 0.8, 0.8, {}, arm)
  k.slab(plate(0, -24, 5, 22, 2.4), 12.8, 13.3, dark, 0.1, 0.1, {}, arm)
  k.slab(rect(-6.4, -147, 6.4, -112, 4), 5, 9, skin, 1, 1, {}, arm)
  for (const [x, y, r] of [[40, 48, 5], [28, 21, 5], [18, 10, 5.4], [21, -9, 5], [66, -28, 5]]) { k.turn([[2, r * 1.3], [3, r * 1.3], [3, r]], chrome, { x: q(x), y }, R, 0.1); k.dial(r * 0.92, 5, 18, dark, chrome, { x: q(x), y, z: 2.6 }, R) }
  k.turn([[2, 14.6], [3.2, 14.6], [3.2, 13]], chrome, { x: q(38), y: -27 }, R, 0.2)
  for (let i = 0; i < 12; i++) k.box(2.4, 0.6, 0.3, 0, ink, { x: q(38) + Math.cos(i * PI / 6) * 11.2, y: -27 + Math.sin(i * PI / 6) * 11.2, z: 2.4, rz: i * PI / 6 }, R)
  k.dial(7.6, 7, 26, dark, chrome, { x: q(38), y: -27, z: 2.2 }, R)
  k.slab(plate(q(58), -60, 34, 19, 9), 2, 3.2, chrome, 0.3, 0.3, {}, R); k.slab(plate(q(58), -60, 31, 16, 7.6), 3, 3.6, black, 0.1, 0.1, {}, R)
  k.dial(5, 6, 16, dark, chrome, { x: q(58), y: -60, z: 3.4 }, R)
  for (const [x, y] of [[13, 38], [108, -39], [14, -78], [126, 20]]) { k.turn([[2, 5.8], [3, 5.8], [3, 4.8]], chrome, { x: q(x), y }, R, 0.1); k.screw({ x: q(x), y, z: 2.6 }, 3.6, R) }
  // left side: the film door with its two locks
  for (const [x, y] of [[74, 62], [74, -62]]) { k.turn([[2, 12], [3.4, 12], [3.4, 10]], chrome, { x, y }, L, 0.2); k.slab(plate(x, y, 19, 6, 2.6), 2.4, 6.4, chrome, 0.6, 0.6, {}, L) }
  k.slab(rect(112, -14, 134, 14, 3), 2, 3, chrome, 0.2, 0.2, {}, L)
  // front: turret with its lever, and the release
  k.slab(rect(-w + 1, -87, w - 1, 86, 6), -0.4, 1, chrome, 0.3, 0.3, {}, g)
  k.slab(rect(-w + 4, -84, w - 4, 83, 4), 0.8, 2, skin, 0.2, 0.2, {}, g)
  k.slab(rect(-31, -30, -23, 74, 2), 1.6, 9, black, 0.6, 0.6, {}, g)
  for (let i = 0; i < 3; i++) k.box(0.7, 96, 0.4, 0, k.matte(), { x: -29 + i * 2, y: 22, z: 9.1 }, g)
  const t = k.group({ x: 2, y: 22, z: 2 }, g)
  k.turn([[0, 33], [5, 33], [6.6, 31.6], [6.6, 0.01]], k.metal('#6d7075'), {}, t, 0.3)
  k.knob(5, 3, chrome, { z: 6.4 }, t); k.screw({ z: 9.4 }, 2.6, t)
  k.slab(outline([[-4, -4.4, 3], [40, -3, 3], [40, 3, 3], [-4, 4.4, 3]]), 8, 10.6, chrome, 0.5, 0.5, { rz: PI - 0.12 }, t)
  k.rod([-37, 4.4, 9], [-37, 4.4, 30], 3, 3.6, chrome, t)
  const tube = (x: number, y: number, r: number, len: number, coat: string): void => {
    const u = k.group({ x, y, z: 6 }, t)
    k.turn([[0, 13], [4, 13], [4, 9]], chrome, {}, u, 0.2)
    k.turn([[3, r * 0.7], [8, r * 0.78], [8, r * 0.9], [len * 0.34, r * 0.9]], dark, {}, u, 0.3)
    k.add(ribbed(len * 0.34, len * 0.46, r * 0.98, 60, 0.5), chrome, {}, u)
    k.turn([[len * 0.46, r * 0.92], [len * 0.62, r * 0.92]], dark, {}, u, 0)
    k.scale(len * 0.46, len * 0.6, r * 0.92, ['2', '4', '8', '11', '16'], '#f3f3ef', undefined, 2, 2, u)
    k.add(ribbed(len * 0.62, len * 0.78, r, 54, 0.7), dark, {}, u)
    k.turn([[len * 0.78, r * 0.95], [len * 0.9, r * 1.04], [len, r * 1.04], [len, r * 0.95], [len * 0.9, r * 0.88]], dark, {}, u, 0.3)
    glassStack(k, r * 0.87, len * 0.89, Math.max(12, len * 0.55), coat, r * 0.12, { blades: 6, curve: 0.2, open: 1 }, u)
  }
  tube(0, 20, 18, 76, '#ffb45e'); tube(16, -12, 15, 44, '#8a7bff'); tube(-16, -12, 14, 40, '#ffb45e')
  k.dial(9, 9, 30, chrome, chrome, { x: -18, y: -48, z: 1.6 }, g); k.screw({ x: -18, y: -48, z: 10.4 }, 3, g)
  k.turn([[1.6, 6], [6, 6], [6, 4]], chrome, { x: 14, y: -66 }, g, 0.2)
  // reflex finder along the top, reaching out behind to its rubber eyecup
  const f = k.group({ x: -6, y: 101.4 }, g)
  k.slab(rect(-22, -15, 22, 15, 4), -142, 7, chrome, 0.8, 0.8, {}, f)
  for (const s of [-1, 1]) k.slab(rect(-3, -11.6, 136, 11.6, 3), 21.6, 22.8, skin, 0.2, 0.2, { ry: PI / 2 * s, z: s > 0 ? 0 : -133 }, f)
  k.slab(rect(-18, -11, 18, 11, 3), 6.6, 7.8, skin, 0.2, 0.2, {}, f)
  const e = k.group({ z: -142, ry: PI }, f)
  k.turn([[0, 17], [6, 17], [6, 15]], chrome, {}, e, 0.3); k.add(ribbed(6, 20, 17.4, 40, 0.8), dark, {}, e)
  k.add(loft(Array.from({ length: 13 }, (_, i) => { const a = i / 12, d = i === 12 ? 1.5 : 38 * (1 - a) ** 0.5 + 34 * Math.sin(a * PI) ** 1.2 * (1 - a * 0.55); return { z: 19 + 52 * a, w: d, h: d * 0.97, n: 2 } }), 72, 3), k.rubber('#5b5e63'), {}, e)
  // the leather hand strap, bowed over the finder
  const h = k.group({ x: -6, y: 116.4, ry: PI / 2 }, g)
  const bow: P3[] = [[8, 2, 2], [20, 20, 12], [48, 27, 20], [84, 27, 20], [112, 18, 12], [124, 2, 2]]
  k.slab(outline([...bow, ...bow.map(([x, y, r]): P3 => [x === 8 ? 13 : x === 124 ? 119 : 66 + (x - 66) * 0.9, y - (y > 2 ? 4.6 : 0), r]).reverse()]), -15, 15, skin, 0.8, 0.8, {}, h)
  for (const x of [10, 122]) { k.box(9, 6, 34, 1, chrome, { x, y: 2.4 }, h); k.rod([x, 4, -19], [x, 4, 19], 3, 3, chrome, h) }
}

/** a three-chip tape camcorder: lens barrel in line with the body, handle with the microphone, tilted finder */
export function tapeCam(k: Kit): void {
  const g = k.root, body = k.plastic('#5b5e63'), pale = k.plastic('#74777c'), dark = k.plastic('#1f2022'), rub = k.rubber('#26282b'), chrome = k.metal('#a7aaae'), btn = k.rubber('#33363a')
  // the axis is the lens; the body starts at z = 0
  k.add(loft([{ z: -172, w: 60, h: 84, x: 0, y: -8, n: 4 }, { z: -166, w: 70, h: 100, y: -8, n: 4.4 }, { z: -120, w: 74, h: 112, y: -4, n: 4.6 }, { z: -40, w: 74, h: 108, y: -3, n: 4.4 }, { z: -8, w: 72, h: 92, y: -3, n: 3.8 }, { z: 0, w: 66, h: 82, y: -2, n: 3.4 }]), body, {}, g)
  // left side: the cassette door with its window, a grille above it
  const L = leftSide(k, 37, 0, g)
  k.slab(outline([[34, 32, 9], [146, 34, 12], [164, 26, 9], [165, -50, 12], [44, -56, 12], [36, -44, 8]]), -4, 7, pale, 3, 2.4, {}, L)
  k.slab(outline([[52, 26, 4], [142, 26, 4], [142, 12, 4], [52, 12, 4]]), 6.6, 8, dark, 0.4, 0.4, {}, L)
  for (let i = 0; i < 4; i++) k.box(82, 0.8, 0.5, 0, k.matte(), { x: 97, y: 15 + i * 2.8, z: 8.1 }, L)
  k.slab(rect(74, -24, 128, 1, 3), 6.6, 7.8, k.gloss(), 0.3, 0.3, {}, L)
  k.slab(rect(82, -18, 120, -4, 2), 7.7, 8.1, k.matte(), 0, 0, {}, L)
  for (const x of [91, 111]) { k.turn([[8, 5.4], [8.4, 5.4], [8.4, 2.6]], k.plastic('#d8d6cf'), { x, y: -11 }, L, 0); for (let i = 0; i < 6; i++) k.box(1.4, 0.7, 0.2, 0, k.matte(), { x: x + Math.cos(i * PI / 3) * 3, y: -11 + Math.sin(i * PI / 3) * 3, z: 8.5, rz: i * PI / 3 }, L) }
  k.turn([[-1, 9], [2.4, 9], [2.4, 7]], dark, { x: 16, y: -14 }, L, 0.3); k.dial(6.6, 3, 20, btn, dark, { x: 16, y: -14, z: 1 }, L)
  k.slab(plate(16, 8, 11, 6), 0, 1.6, btn, 0.4, 0.4, {}, L); k.slab(plate(152, 4, 7, 24, 3), 6.6, 8, btn, 0.4, 0.4, {}, L)
  // lens barrel, its rings and the square-mouthed hood
  k.turn([[-4, 37], [6, 37], [6, 35], [42, 35], [42, 37], [46, 37]], chrome, {}, g, 0.4)
  for (const y of [-14, 2]) k.slab(plate(15 + (y > 0 ? 0 : 0), y, 8, 12, 1.6), 33.6, 36.4, btn, 0.5, 0.5, { ry: PI / 2, z: 40 }, g)
  k.slab(plate(28, -6, 8, 26, 2), 33.6, 36.2, btn, 0.5, 0.5, { ry: PI / 2, z: 40 }, g)
  k.turn([[45.6, 36], [45.6, 39.6], [48, 40]], rub, {}, g, 0.2); k.add(ribbed(48, 68, 40, 72, 0.9), rub, {}, g); k.turn([[68, 40], [70, 39.6], [70, 36]], rub, {}, g, 0.2)
  k.turn([[69.6, 38], [96, 38], [96, 41], [102, 41]], chrome, {}, g, 0.3)
  k.scale(76, 92, 38.1, ['8', '12', '20', '35', '48'], '#f3f3ef', undefined, 3, 2, g)
  k.turn([[101, 39], [101, 42], [118, 46], [118, 40]], dark, {}, g, 0.3)
  const mouth = (): ReturnType<typeof rect> => rect(-51, -46, 51, 46, 7), round = new Path(); round.absarc(0, 0, 36.4, 0, PI * 2, true)
  const plateOf = mouth(); plateOf.holes.push(round)
  k.slab(plateOf, 116, 134, dark, 0, 0, {}, g); k.slab(cut(mouth(), [rect(-46, -41, 46, 41, 4)]), 134, 164, dark, 0, 0, {}, g)
  k.turn([[134, 36], [135.6, 36], [135.6, 31]], k.metal('#33363a'), {}, g, 0.2)
  glassStack(k, 31, 135, 60, '#8a7bff', 3, { blades: 6, curve: 0.2, open: 1 }, g)
  // handle, shoe and microphone
  const H = k.group({ ry: PI / 2 }, g)
  k.slab(outline([[-42, 36, 3], [-30, 36, 3], [-32, 62, 6], [-24, 78, 8], [74, 76, 12], [92, 48, 4], [106, 46, 3], [94, 84, 12], [84, 89, 6], [-54, 90, 4], [-54, 76, 4], [-40, 72, 6]]), -9, 9, body, 2.6, 2.2, {}, H)
  const T = topSide(k, 90, 0, g)
  k.box(18, 18, 2.4, 0.3, chrome, { y: -42, z: 1 }, T); for (const s of [-1, 1]) k.box(3, 18, 1.4, 0.2, chrome, { x: s * 7.6, y: -42, z: 3 }, T)
  const m = k.group({ y: 78 }, g)
  k.turn([[40, 0.01], [40, 12], [66, 13.6], [66, 0.01]], chrome, {}, m, 0.4); k.turn([[65, 16.6], [74, 16.6]], chrome, {}, m, 0.4)
  k.add(ribbed(74, 126, 16.8, 26, 0.3), rub, {}, m); k.turn([[125.6, 16.9], [131, 15.6], [133, 11], [133, 0.01]], rub, {}, m, 0.4)
  // finder, tilted up at the back
  const f = k.group({ y: 38, z: -128, rx: -PI / 2 - 0.52 }, g)
  k.add(loft([{ z: -6, w: 42, h: 46, n: 4 }, { z: 22, w: 40, h: 40, n: 4 }, { z: 44, w: 37, h: 36, n: 4 }]), body, {}, f)
  k.add(loft([{ z: 43, w: 40, h: 40, n: 5 }, { z: 76, w: 38, h: 38, n: 5 }]), dark, {}, f)
  for (const z of [50, 56, 62]) k.add(loft([{ z, w: 40.2, h: 40.2, n: 5 }, { z: z + 1.4, w: 40.2, h: 40.2, n: 5 }], 72, 1), k.matte(), {}, f)
  k.turn([[75, 15], [80, 15], [84, 22], [93, 27], [95, 25.6], [88, 18], [88, 0.01]], rub, {}, f, 0.4)
  // right side: the grip with its strap and rocker, the socket strip
  const R = rightSide(k, 37, 0, g)
  k.slab(outline([[-160, 26, 14], [-30, 24, 12], [-24, -30, 14], [-52, -52, 16], [-140, -52, 18], [-160, -26, 14]]), -3, 24, body, 9, 7, {}, R)
  const strap = outline([[-150, 6, 8], [-34, 0, 8], [-28, -34, 10], [-52, -54, 14], [-138, -54, 14], [-154, -30, 10]])
  k.slab(strap, 23, 36, k.leather('#1f2022'), 8, 6, {}, R)
  k.slab(plate(-93, -4, 100, 4, 1.6), 33, 36.6, chrome, 0.4, 0.4, { rz: -0.05 }, R)
  const gt = topSide(k, 26, 0, g)
  k.slab(plate(-52, 66, 15, 52, 7), -3, 4, dark, 1.6, 1.4, {}, gt); k.slab(plate(-52, 58, 9, 26, 4), 3.4, 7, btn, 1.6, 1.4, {}, gt)
  k.slab(rect(-20, -38, -7, 32, 3), -1, 3, dark, 0.6, 0.6, {}, R)
  for (const y of [22, 7, -8, -23]) { k.turn([[2.6, 4.6], [6, 4.6], [6, 3], [3, 2.8]], chrome, { x: -13.6, y }, R, 0.1); k.add(cap(2.9, 0.01, 3.2), k.matte(), { x: -13.6, y }, R) }
  // back: battery and keys
  const B = backSide(k, -170, g)
  k.slab(rect(-24, -46, 24, 14, 4), -2, 12, dark, 2, 1.6, {}, B)
  for (const x of [-15, 0, 15]) k.slab(plate(x, 24, 10, 5), 0, 3, btn, 0.4, 0.4, {}, B)
}

/** a shoulder news camera: side outline after a maker's dimension drawing, 332 × 269 mm */
export function engCam(k: Kit): void {
  const g = k.root, body = k.plastic('#4a4d52'), pale = k.plastic('#5b5e63'), dark = k.plastic('#232527'), rub = k.rubber('#26282b'), btn = k.rubber('#6d7075'), steel = k.metal('#8f9297')
  // distances behind the lens mount, heights from its axis
  const pt = (p: P3[]): ReturnType<typeof outline> => outline(p)
  const L = leftSide(k, 0, 0, g)
  k.slab(pt([[11, 64, 3], [66, 67, 6], [103, 73, 14], [126, 108, 8], [196, 116, 3], [280, 119, 3], [298, 118, 9], [308, 107, 6], [316, 62, 4], [324, 0, 4], [328, -38, 4], [328, -97, 4], [240, -97, 3], [240, -90, 3], [212, -58, 6], [93, -58, 6], [80, -60, 5], [62, -90, 6], [53, -97, 5], [11, -97, 4]]), -48, 50, body, 3, 2.4, {}, L)
  // shoulder pad, arched
  k.slab(pt([[93, -56, 6], [212, -56, 6], [244, -92, 4], [174, -92, 4], [157, -80, 20], [134, -74, 24], [110, -80, 14], [92, -92, 4], [80, -92, 3]]), -36, 38, rub, 5, 4, {}, L)
  // handle on its front leg and rear bracket
  k.slab(pt([[-2, 155, 3], [56, 156, 4], [156, 160, 4], [219, 159, 4], [222, 146, 3], [252, 137, 3], [252, 119, 2], [198, 114, 3], [202, 134, 8], [192, 135, 3], ...[176, 160, 144, 128, 112, 96, 80, 64].map((x, i): P3 => [x, i % 2 ? 134 : 130.4, 5]), [40, 132, 8], [43, 108, 16], [70, 66, 3], [11, 64, 3], [18, 104, 6], [20, 126, 4], [-2, 130, 3]]), -15, 15, body, 3, 2.4, {}, L)
  k.slab(pt([[50, 149, 6], [188, 154, 5], [188, 137, 4], [54, 138, 5]]), -16.4, 16.4, rub, 2, 1.6, {}, L)
  k.screw({ x: 196, y: 151, z: 15 }, 6, L)
  // left side, drawn from the outline sheet
  const S = k.group({ z: 50 }, L)
  k.slab(pt([[62, 66, 4], [104, 72, 12], [128, 106, 8], [192, 112, 3], [192, -16, 8], [130, -17, 14]]), -2, 5, pale, 2, 1.8, {}, S)
  k.slab(pt([[190, 112, 2], [292, 114, 8], [300, 100, 6], [318, -10, 5], [320, -38, 3], [204, -38, 8], [190, -24, 6]]), -2, 4, body, 1.4, 1.2, {}, S)
  k.slab(rect(193, 33, 293, 102, 5), 3.6, 6, pale, 0.8, 0.8, {}, S)
  k.slab(rect(180, 47, 205, 87, 3), 4.6, 7.6, dark, 0.6, 0.6, {}, S)
  k.knob(21, 1, dark, { x: 144, y: 66, z: 4.6 }, S, 0.3)
  for (const [n, r] of [[1, 0], [6, 7], [12, 14]]) for (let i = 0; i < n; i++) k.knob(1.6, 0.2, k.matte(), { x: 144 + Math.cos(i * 2 * PI / n) * r, y: 66 + Math.sin(i * 2 * PI / n) * r, z: 5.6 }, S, 0)
  k.slab(plate(172, 1.6, 56, 24, 9), 3.6, 7, dark, 0.8, 0.8, {}, S); k.slab(rect(153, -5, 186, 9, 2), 6.8, 7.6, k.gloss(), 0.1, 0.1, {}, S)
  k.slab(plate(229, 23, 68, 7), 3.6, 4.6, dark, 0.2, 0.2, {}, S); for (let i = 0; i < 5; i++) k.knob(2.2, 1.6, btn, { x: 201 + i * 14, y: 23, z: 4.4 }, S, 0.2)
  for (const x of [277, 296]) k.dial(8, 6, 26, dark, steel, { x, y: 15.4, z: 3.6 }, S)
  k.slab(rect(249, -31, 301, 1, 3), 3.6, 5, dark, 0.3, 0.3, {}, S)
  for (const y of [-6, -23]) for (const x of [262, 276, 290]) { k.slab(plate(x, y, 4, 9), 4.8, 5.4, k.matte(), 0, 0, {}, S); k.rod([x, y, 5], [x, y + 1.6, 9], 1.3, 1.7, steel, S) }
  // lower front: display, switches, dials, the switch ridge
  k.slab(rect(23, 42, 47, 57, 2), -0.2, 1, k.gloss(), 0.2, 0.2, {}, S)
  for (const [x, y] of [[70, 48], [82, 27], [92, 9]]) press(k, x, y, 6.4, S, btn)
  for (const y of [25, 5.4]) { k.slab(plate(27, y, 27, 12, 6), -0.2, 1, dark, 0.2, 0.2, {}, S); k.knob(4, 3, btn, { x: 30, y, z: 0.8 }, S, 0.3) }
  k.slab(pt([[47, 34, 3], [80, 34, 3], [97, -3, 3], [47, -3, 3]]), -0.2, 1, dark, 0.2, 0.2, {}, S)
  for (const y of [25, 5.4]) { k.slab(plate(58, y, 5, 9), 0.8, 1.2, k.matte(), 0, 0, {}, S); k.rod([58, y, 1], [58, y + 1.6, 5], 1.3, 1.7, steel, S) }
  k.slab(pt([[14, -7, 5], [100, -7, 10], [150, -19, 4], [104, -31, 8], [14, -31, 5]]), -2, 14, body, 4, 3, {}, S)
  k.slab(rect(28, -25, 105, -15, 2), 13.6, 14.4, dark, 0.1, 0.1, {}, S)
  for (const x of [38, 52, 73, 90]) { k.slab(plate(x, -20, 4, 7), 14.2, 14.6, k.matte(), 0, 0, {}, S); k.rod([x, -20, 14], [x, -18.6, 18], 1.2, 1.6, steel, S) }
  k.slab(rect(37, -63, 72, -33, 2), -0.2, 1, dark, 0.2, 0.2, {}, S); for (const [x, y] of [[46, -49], [62, -41]]) k.knob(2.6, 1.4, btn, { x, y, z: 0.8 }, S, 0.2)
  k.turn([[0, 7], [1.4, 7], [1.4, 4.4]], steel, { x: 54, y: -72 }, S, 0.2); k.add(cap(4.5, 0.01, 0.5), k.matte(), { x: 54, y: -72 }, S)
  // front: mount plate, filter wheel, tally, hand button
  const F = k.group({ z: -11 }, g)
  k.slab(rect(-40, -58, 42, 42, 8), -2, 9, dark, 2, 1.6, {}, F)
  k.turn([[8, 44], [12, 44], [12, 30]], k.metal('#bfc2c6'), {}, F, 0.4)
  k.slab(rect(-46, -92, 48, -64, 5), -2, 8, dark, 2, 1.6, {}, F); press(k, 30, -78, 5, k.group({ z: 8 }, F), k.paint('#b3201d'))
  k.dial(12, 5, 30, dark, steel, { x: -30, y: 51, z: 0 }, F)
  lensOn(k, 'canon-j14', g, { z: 2 })
  // finder on its rail: tube, screen housing and eyecup beside the operator's left
  k.rod([-16, 109, -4], [62, 109, -4], 6, 6, steel, g); k.box(26, 26, 22, 2, dark, { x: 0, y: 112, z: -8 }, g)
  const v = k.group({ x: 78, y: 112, z: -6 }, g)
  k.slab(rect(-22, -20, 22, 20, 5), -26, 36, dark, 3, 2.4, {}, v)
  k.turn([[-92, 16], [-88, 19], [-26, 21], [-26, 0.01]], dark, {}, v, 0.6); k.add(ribbed(-60, -44, 21.4, 40, 0.7), rub, {}, v)
  k.turn([[-91, 15], [-94, 20], [-112, 27], [-115, 25], [-104, 17], [-104, 0.01]], rub, {}, v, 0.5)
  for (const y of [-8, 0, 8]) k.knob(2.6, 2.4, btn, { x: 22, y, z: 8, ry: PI / 2 }, v, 0.3)
  // microphone on the other side
  const m = k.group({ x: -44, y: 122, z: 4 }, g)
  k.turn([[-14, 12], [-14, 17], [14, 17], [14, 12]], dark, {}, m, 0.8); k.rod([10, -8, 0], [34, -14, 0], 5, 5, steel, m)
  k.turn([[-60, 0.01], [-60, 11], [24, 11], [24, 0.01]], k.metal('#33363a'), {}, m, 0.6)
  k.add(loft([{ z: 22, w: 30, h: 30, n: 2 }, { z: 32, w: 35, h: 35, n: 2 }, { z: 116, w: 35, h: 35, n: 2 }, { z: 126, w: 26, h: 26, n: 2 }, { z: 129, w: 10, h: 10, n: 2 }]), k.rubber('#33363a'), {}, m)
  // back: battery plate, battery, sockets on the right side
  const B = backSide(k, -322, g)
  k.slab(rect(-40, -70, 42, 92, 5), -8, 6, dark, 1.4, 1.2, { rx: -0.08 }, B); k.slab(rect(-37, -58, 39, 82, 6), 5, 52, k.plastic('#33363a'), 3, 2.4, { rx: -0.08 }, B)
  const R = rightSide(k, 48, 0, g)
  k.slab(rect(-296, -40, -110, 100, 8), -2, 5, pale, 2, 1.8, {}, R); k.slab(rect(-280, 20, -128, 88, 5), 4.6, 6.4, dark, 0.6, 0.6, {}, R)
  for (const y of [-10, 14, 38]) bnc(k, -308, y, R, -0.4, 4.4)
  const T = topSide(k, 160, 0, g)
  k.slab(plate(0, 20, 18, 26, 3), -4, 1.4, steel, 0.4, 0.4, {}, T); for (const [y, z] of [[54, -4.2], [160, -0.4]]) k.turn([[0, 4.4], [0.8, 4.4], [0.8, 3]], steel, { y, z }, T, 0.1)
}
