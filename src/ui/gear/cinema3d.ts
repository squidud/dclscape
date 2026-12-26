// Cinema cameras, built from the makers' own dimension drawings (millimetres).
// The mount's contact face is at z = 0; the operator's left is +X.

import { type Object3D } from 'three'

import { backSide, bnc, cut, key, leftSide, lensOn, plate, press, rightSide, socket, thread, topSide, vent } from './hardware'
import { Kit, cap, outline, rect } from './parts'

const PI = Math.PI

export function komodo(k: Kit): void {
  const g = k.root, H = 95.25 / 2, F = 0, back = -100
  const body = k.plastic('#2a2c2f'), panel = k.plastic('#3a3d41'), dark = k.plastic('#17181a'), steel = k.metal('#8f9297')
  // the shell: a square tube with bevelled ends
  const square = (e: number, r: number): ReturnType<typeof outline> => rect(-H + e, -H + e, H - e, H - e, r)
  k.slab(square(0, 7), -88, -9, body, 0.4, 0.4, {}, g)
  k.slab(square(0.4, 8), back, -87.6, body, 5, 4, {}, g)
  // front frame: ribs run from the mount to the corners, teeth above and below
  const arc = (r: number, a0: number, a1: number, n = 5): [number, number, number][] => Array.from({ length: n + 1 }, (_, i) => { const a = (a0 + (a1 - a0) * i / n) * PI / 180; return [Math.cos(a) * r, Math.sin(a) * r, 0] })
  const holes = []
  for (const sy of [-1, 1]) {
    for (let i = 0; i < 6; i++) holes.push(rect(-28.6 + i * 10, sy * 37.6 - 3.6, -21.4 + i * 10, sy * 37.6 + 3.6, 1.6))
    for (const sx of [-1, 1]) {
      const flip = (p: [number, number, number][]): [number, number, number][] => p.map(([x, y, r]) => [x * sx, y * sy, r])
      holes.push(outline(flip([[41, 1.4, 1], [41, 33, 2.4], [38.4, 32.4, 1.4], ...arc(36.4, 42, 3, 5)])))
      holes.push(outline(flip([[33.6, 32.4, 1.2], [15.5, 32.4, 0.6], ...arc(35.6, 64, 49, 3)])))
    }
  }
  k.slab(cut(square(0.4, 7), holes), -9, F, body, 0, 0, {}, g)
  k.slab(square(5, 4), -9.4, -4.6, dark, 0.2, 0.2, {}, g)
  // mount with its knurled release
  k.turn([[-5, 35.4], [0.95, 35.4], [0.95, 33.6], [0.2, 33.4], [0.2, 31]], body, {}, g)
  k.turn([[0, 32.6], [1, 32.6], [1, 27], [-4, 26.4]], k.metal('#c1c4c8'), {}, g)
  k.slab(plate(36.6, 0, 7.4, 13, 3), 0, 1.8, k.leather('#1a1b1d'), 0.5, 0.5, {}, g)
  for (const [x, y] of [[-31.5, -31.5], [26.5, -31.5]]) k.knob(1.6, 0.4, steel, { x, y }, g, 0)
  // the operator's left: exhaust, card door, headphone and microphone sockets
  const slots = (x: number, y0: number, n: number, w: number, step: number): ReturnType<typeof plate>[] => Array.from({ length: n }, (_, i) => plate(x, y0 - i * step, w, 1.9))
  const L = leftSide(k, H, F, g), side = (): ReturnType<typeof rect> => outline([[11.5, 41.6, 4], [93, 41.6, 4], [93, -41.6, 4], [11.5, -41.6, 4]])
  const mesh = []
  for (let c = 0; c < 6; c++) for (let r = 0; r < 9; r++) { const y = 21.4 - r * 5.7 - (c % 2) * 2.7; if (y > -24.5) mesh.push(plate(33.8 + c * 4.2, y, 3, 4.4)) }
  vent(k, side(), [...slots(19.2, 32.6, 17, 11, 3.3), ...mesh], 32, -1, 50, 78, 3, panel, L)
  k.slab(cut(rect(29.6, -28, 59, 27, 3), [rect(31, -26.6, 57.6, 25.6, 2)]), 2.8, 3.8, panel, 0, 0, {}, L)
  k.slab(rect(61.6, -26.4, 90.6, 34.8, 1.4), 2.8, 4.4, body, 0.3, 0.3, {}, L)
  for (let i = 0; i < 17; i++) k.box(23, 1, 0.5, 0.1, k.matte(), { x: 76, y: 31.6 - i * 3.4, z: 4.3 }, L)
  k.slab(rect(66.5, -1.6, 76.5, 12, 1.4), 4.3, 5.6, panel, 0.3, 0.3, {}, L)
  k.slab(rect(68.6, 0.4, 72.6, 10, 1), 5.5, 6.2, steel, 0.2, 0.2, {}, L)
  k.turn([[3, 5.4], [3.5, 5.4], [3.5, 0.01]], dark, { x: 21.5, y: -31 }, L, 0.1)
  for (let i = 0; i < 12; i++) k.knob(0.55, 0.2, steel, { x: 21.5 + Math.cos(i * PI / 4.5) * (i < 9 ? 3.6 : 1.4), y: -31 + Math.sin(i * PI / 4.5) * (i < 9 ? 3.6 : 1.4), z: 3.5 }, L, 0)
  for (const x of [37, 49]) thread(k, x, -36, 2, L, 3)
  k.knob(1.4, 0.4, k.glow('#fff'), { x: 67, y: -36, z: 3 }, L, 0)
  const corners = (p: Object3D, sx: number, z: number): void => { for (const x of [15, 89.6]) for (const y of [-38, 38]) k.screw({ x: x * sx, y, z }, 2.2, p) }
  corners(L, 1, 3)
  // the operator's right: intake, power switch, record button, antenna
  const R = rightSide(k, H, F, g), M = (x: number, y: number, w: number, h: number, r?: number): ReturnType<typeof plate> => plate(-x, y, w, h, r)
  const mesh2 = []
  for (let c = 0; c < 9; c++) for (let r = 0; r < 11; r++) { const y = 25 - r * 5.6 - (c % 2) * 2.7; if (y > -30) mesh2.push(M(34.4 + c * 3.4, y, 2.4, 4.3)) }
  vent(k, rect(-93, -41.6, -11.5, 41.6, 4), [...Array.from({ length: 21 }, (_, i) => M(18.6, 34 - i * 3.3, 11, 1.9)), ...mesh2, ...[36.6, 33].map(y => M(70, y, 15, 1.9)), ...[-34, -37.4].map(y => M(74, y, 12, 1.9))], -45, 0, 66, 78, 3, panel, R)
  k.slab(cut(M(48, -1.8, 33, 64, 3), [M(48, -1.8, 30.4, 61.4, 2)]), 2.8, 3.8, panel, 0, 0, {}, R)
  corners(R, -1, 3)
  k.slab(M(86.6, 21, 8, 15, 3), 2.8, 3.6, dark, 0.2, 0.2, {}, R)
  k.knob(2.6, 2, steel, { x: -86.6, y: 24, z: 3.4 }, R)
  k.turn([[2.8, 6.2], [3.8, 6.2], [3.8, 5]], steel, { x: -65.4, y: -33.6 }, R, 0.1)
  k.knob(5, 2, k.rubber('#4a4d52'), { x: -65.4, y: -33.6, z: 2.8 }, R)
  k.slab(outline([[-84, 1, 3], [-61, 1, 3], [-61, -21, 9], [-67, -28, 6], [-78, -28, 6], [-84, -21, 9]]), 2.8, 12, dark, 5, 3.4, {}, R)
  k.rod([-72.5, -1, 7.4], [-72.5, 7, 7.4], 6.2, 5.4, body, R)
  k.add(cap(4.4, 0.02, 7.6, 6), steel, { x: -72.5, y: 5, z: 7.4, rx: -PI / 2 }, R)
  k.rod([-72.5, 7, 7.4], [-72.5, 14.5, 7.4], 4.2, 4.2, steel, R)
  k.rod([-72.5, 14, 7.4], [-72.5, 32, 7.4], 3.6, 3.4, k.rubber(), R)
  // top: display, five keys, threads and the accessory contacts on the front strip
  const T = topSide(k, H, F, g)
  k.slab(rect(-41.5, 19, 41.5, 91.5, 2), -0.2, 0.7, panel, 0.2, 0.2, {}, T)
  k.screen(55, 61, { x: 4.8, y: 56, z: 0.8 }, T)
  for (const y of [32.2, 44.3, 56, 68.4, 80]) { k.slab(plate(-34, y, 12.4, 10.4, 1.6), 0.5, 1, dark, 0.1, 0.1, {}, T); k.slab(plate(-34, y, 8.4, 5.6, 1.2), 0.8, 2, k.rubber('#4a4d52'), 0.4, 0.4, {}, T) }
  for (const x of [-39, 39]) for (const y of [23, 89]) k.screw({ x, y, z: 0.6 }, 1.9, T)
  k.slab(rect(-41, 1.6, 41, 17.6, 2), -0.2, 0.5, dark, 0.1, 0.1, {}, T)
  for (const [x, y] of [[-25, 13], [25, 13], [-35, 7.5], [35, 7.5]]) thread(k, x, y, 2.9, T, 0.4)
  k.slab(outline([[-12, 13, 1], [-9, 17, 1], [9, 17, 1], [12, 13, 1], [9, 9, 1], [-9, 9, 1]]), 0.4, 1.2, steel, 0.2, 0.2, {}, T)
  k.slab(rect(-8.4, 10.4, 8.4, 15.6, 0.6), 1, 1.4, k.matte(), 0.1, 0.1, {}, T)
  // tripod threads below
  const B = k.group({ y: -H, rx: PI / 2 }, g)
  k.slab(plate(0, -41, 18, 30, 8), -0.2, 0.6, dark, 0.1, 0.1, {}, B)
  thread(k, 0, -35, 3, B, 0.5)
  thread(k, 0, -47.5, 4.6, B, 0.5)
  // rear: two battery bays, their latches, the row of sockets
  const A = backSide(k, back, g)
  for (const x of [-20, 20]) {
    k.slab(rect(x - 18.6, -20, x + 18.6, 43, 2), -0.2, 1.2, dark, 0.3, 0.3, {}, A)
    k.slab(rect(x - 3.2, -4, x + 3.2, 40, 1), 1, 2.2, body, 0.2, 0.2, {}, A)
    k.slab(rect(x - 16.6, -20, x + 16.6, -12, 1.4), 1, 4.4, panel, 0.4, 0.4, {}, A)
    for (const y of [-6, 13, 32]) for (const q of [-9, 9]) k.slab(outline([[x + q - 3.4, y + 2.6, 0], [x + q, y + 0.6, 0], [x + q + 3.4, y + 2.6, 0], [x + q, y - 2.8, 0]]), 1, 1.6, panel, 0.1, 0.1, {}, A)
  }
  for (const s of [-1, 1]) k.slab(outline([[s * 47, 19, 1], [s * 40.6, 13, 1], [s * 40.6, -13, 1], [s * 47, -19, 1]]), -8, 3, panel, 0.8, 0.8, {}, A)
  k.slab(rect(-40.6, -40, 40.6, -25, 1.6), -0.2, 0.8, dark, 0.2, 0.2, {}, A)
  socket(k, -29.3, -32.6, 4.6, A, 0.6, 9)
  bnc(k, -8, -32.6, A, -6, 5)
  k.turn([[0.6, 7.6], [1.6, 7.6], [1.6, 5.2]], steel, { x: -8, y: -32.6 }, A, 0.1)
  socket(k, 32, -32.6, 4.6, A, 0.6, 2)
  lensOn(k, 'canon-rf-24-105', g, { z: 1.4 })
}

/** the LPL lens mount with its two locking levers, reaching 33 mm forward */
function lplMount(k: Kit, parent: Object3D): void {
  const g = k.group({}, parent), mg = k.metal('#33363a'), steel = k.metal('#c1c4c8')
  k.slab(outline([[-26, 43.5, 4], [26, 43.5, 4], [35, 30, 8], [43.6, 14, 14], [43.6, -14, 14], [35, -30, 8], [26, -41.5, 4], [-26, -41.5, 4], [-35, -30, 8], [-43.6, -14, 14], [-43.6, 14, 14], [-35, 30, 8]]), -1, 5, mg, 1, 1, {}, g)
  for (const [x, y] of [[-27, 36], [27, 36], [-27, -35], [27, -35]]) k.screw({ x, y, z: 4.8 }, 2.6, g)
  k.turn([[4.6, 38.6], [23, 38.6], [23, 36.6], [24.4, 36.6]], mg, {}, g)
  k.turn([[24, 38], [24, 41], [32.6, 41], [32.6, 37]], mg, {}, g)
  for (let i = 0; i < 12; i++) k.screw({ x: Math.cos(i * PI / 6 + 0.26) * 39.2, y: Math.sin(i * PI / 6 + 0.26) * 39.2, z: 32.5 }, 1, g)
  k.turn([[30, 37.2], [33.4, 37.2], [33.4, 30], [20, 29]], steel, {}, g)
  // the levers of the locking ring
  for (const a of [2.2, 3.5]) {
    const q = k.group({ rz: a }, g)
    k.slab(outline([[36, -6, 2], [46, -4.6, 2], [55, -4.6, 2.4], [55, 5, 2.4], [46, 5, 2], [36, 7, 2]]), 25.6, 31, steel, 0.8, 0.8, {}, q)
    k.slab(plate(52, 0.2, 7, 9.6, 2.4), 29, 39, steel, 1, 1, {}, q)
  }
}

export function alexa35(k: Kit): void {
  const g = k.root
  const body = k.plastic('#5d6166'), panel = k.plastic('#4a4d52'), dark = k.plastic('#232528'), steel = k.metal('#8f9297')
  // the core, from its outline seen from the side: feet at the front and back, arched between them
  const C = leftSide(k, 0, 0, g)
  k.slab(outline([[0, 58, 4], [3, 73, 5], [41, 73.2, 1.5], [44, 70.6, 1], [162, 70.6, 3], [162, -60.3, 2], [76, -60.3, 8], [46, -73.2, 6], [4, -73.2, 5], [0, -62, 4]]), -60.8, 60.8, body, 2, 2, {}, C)
  k.slab(outline([[140, -58, 1], [162, -58, 1], [161, -72.7, 2], [141.5, -72.7, 2]]), -46, 46, dark, 1, 1, {}, C)
  // the operator's side leans outwards to the back
  const T0 = topSide(k, 0, 0, g)
  k.slab(outline([[50, 3, 1], [59, 3, 2], [74, 160, 3], [50, 161, 1]]), -61, 65.7, body, 3, 3, {}, T0)
  const lean = Math.atan2(15, 157), L = leftSide(k, 59 - 3 * Math.tan(lean), 0, g, lean)
  k.slab(cut(outline([[7, 63, 9], [141, 63, 3], [141, -57, 3], [76, -57, 8], [46, -60, 8], [7, -60, 9]]), [plate(89, 43, 42, 33.6, 3)]), -0.6, 0.9, panel, 0, 0, {}, L)
  k.screen(37, 28.6, { x: 89, y: 43, z: 0.1 }, L)
  for (const y of [54, -54]) { k.slab(plate(21.5, y, 20, 8.4), 0.7, 1.6, steel, 0.2, 0.2, {}, L); for (const x of [-6, 0, 6]) thread(k, 21.5 + x, y, 1.7, L, 1.5) }
  const K = k.group({ z: 0.8 }, L)
  press(k, 44.6, 45, 3, K)
  for (const x of [24.2, 42.5]) for (const y of [27, 8.6, -9.7]) key(k, x, y, 12, 6.6, K)
  k.knob(2.4, 0.5, k.glow('#fff'), { x: 28, y: -25 }, K, 0)
  press(k, 39.8, -35.5, 6.4, K, k.rubber('#6a6d72'))
  k.turn([[0, 12], [0.8, 12], [0.8, 10]], dark, { x: 127, y: 45 }, K, 0.1)
  k.dial(9.4, 6, 18, dark, steel, { x: 127, y: 45 }, K)
  for (const y of [57.6, -51.6]) k.screw({ x: 135.6, y, z: 0 }, 2, K)
  // the card door at the back, its latch and the power switch
  k.slab(rect(144, -58.6, 159.4, 33, 2), -0.4, 2, panel, 0.6, 0.6, {}, L)
  k.slab(rect(146.4, -9, 153.6, 12, 1.6), 1.8, 3.4, dark, 0.4, 0.4, {}, L)
  k.slab(plate(153, 45, 6.4, 12, 2.4), -0.4, 1, dark, 0.2, 0.2, {}, L)
  k.knob(2, 2, steel, { x: 153, y: 47.4, z: 0.6 }, L)
  k.knob(1.6, 0.6, k.glow('#fff'), { x: 153, y: 58, z: 0 }, L, 0)
  // the other side: two slanted banks, sockets on the faces that look back
  k.slab(outline([[-50, 4, 1], [-61.5, 5, 2], [-77.5, 70, 2], [-74, 76, 2], [-60, 79, 1], [-50, 79, 1]]), -57, 65.7, body, 3, 3, {}, T0)
  k.slab(outline([[-50, 78, 1], [-60.6, 80, 1], [-74, 122, 2], [-70, 127, 2], [-60, 131, 1], [-50, 131, 1]]), -38, 63, body, 2, 2, {}, T0)
  k.slab(outline([[-50, 127, 1], [-62, 128, 1], [-62, 160, 3], [-50, 161, 1]]), -57, 65.7, body, 2, 2, {}, T0)
  const R1 = k.group({ x: -61.3, z: -5, ry: -PI / 2 + Math.atan2(16, 65) }, g)
  for (const y of [54, -54]) { k.slab(plate(-19, y, 20, 8.4), -0.4, 1, steel, 0.2, 0.2, {}, R1); for (const x of [-6, 0, 6]) thread(k, -19 + x, y, 1.7, R1, 0.9) }
  for (const y of [27, 8.6, -9.7]) key(k, -19, y, 12, 6.6, R1)
  k.slab(plate(-50, 9, 13, 56, 2.4), -0.4, 0.5, panel, 0.2, 0.2, {}, R1)
  const R2 = k.group({ x: -60.3, z: -80, ry: -PI / 2 + Math.atan2(13.6, 42) }, g)
  k.slab(plate(-23, 17, 32, 90, 3), -0.4, 0.5, panel, 0.2, 0.2, {}, R2)
  // a face looking back and outwards: x runs outwards
  const S1 = k.group({ x: -67, z: -77.4, ry: PI + 0.2 }, g), S2 = k.group({ x: -66, z: -129, ry: PI + 0.4 }, g)
  for (const [y, r] of [[56, 3.6], [37.6, 4.4], [18.6, 4.4], [0, 4.4], [-19, 5.6]]) socket(k, 0.6, y, r, S1)
  k.slab(rect(-7, -31, 7, -57, 2), -3, 1, panel, 0.3, 0.3, {}, S1)
  socket(k, 0.6, -44, 6.4, S1, 1)
  socket(k, 0, 56, 4.2, S2)
  for (const y of [37, 17.4, -1.4]) bnc(k, 0, y, S2)
  socket(k, 0, -20, 4.2, S2)
  // front: the plain plate, its three sockets and the oval badge
  for (const [x, y] of [[-50.6, 48], [50.6, 48], [50.6, -48]]) socket(k, x, y, 5.2, g, 0)
  k.turn([[-0.5, 8], [0.8, 8], [0.8, 0.01]], steel, { y: 59.6 }, g, 0.1).scale.y = 0.68
  for (const [x, y] of [[-36.6, 49], [36.6, 49], [-36.6, -49.4], [36.6, -49.4]]) k.screw({ x, y }, 2.2, g)
  lplMount(k, g)
  // top: the fan behind eight windows, the bridge with its threads, two antennas
  const T = topSide(k, 70.6, 0, g), fan = []
  for (let i = 0; i < 4; i++) for (const m of [0, 1]) {
    const a = i * PI / 2, c = Math.cos(a), s = Math.sin(a)
    const q: [number, number][] = m === 0 ? [[-31, 38], [-6, 38], [-8, 18], [-20, 18]] : [[-2, 38], [20, 38], [14, 17], [-4, 17]]
    fan.push(outline(q.map(([x, y]) => [10 + x * c - y * s, 95 + x * s + y * c, 2.4])))
  }
  vent(k, outline([[-54, 48, 3], [-34, 40, 4], [-34, 26, 3], [36, 26, 3], [36, 40, 4], [56, 48, 3], [56, 140, 5], [-54, 140, 5]]), fan, 10, 95, 78, 78, 1.6, panel, T)
  k.dial(17, 0.7, 40, k.metal('#4a4d52'), dark, { x: 10, y: 95, z: 0.3 }, T)
  const T1 = topSide(k, 73, 0, g)
  k.slab(outline([[-59, 9, 3], [-59, 45, 3], [-43, 45, 3], [-43, 26, 3], [-32, 22, 3], [32, 22, 3], [43, 26, 3], [43, 45, 3], [59, 45, 3], [59, 9, 3]]), -0.4, 1.2, steel, 0.3, 0.3, {}, T1)
  for (const x of [-51, 51]) for (const y of [13, 27, 41]) thread(k, x, y, y === 27 ? 1.6 : 2.6, T1, 1.1)
  k.slab(plate(0, 16.5, 22, 5.4), 1, 1.8, dark, 0.2, 0.2, {}, T1)
  for (let i = 0; i < 5; i++) k.knob(1.2, 0.5, steel, { x: -8 + i * 4, y: 16.5, z: 1.7 }, T1, 0)
  for (const x of [-34.8, 24.8]) {
    k.turn([[0, 7.4], [1.6, 7.4], [1.6, 6]], dark, { x, y: 151 }, T, 0.2)
    k.turn([[1.5, 6], [6, 5.8], [21, 4], [24, 2.6], [24.6, 0.01]], k.rubber(), { x, y: 151 }, T)
  }
  k.slab(plate(-5, 151, 22, 9), -0.2, 1, steel, 0.2, 0.2, {}, T)
  for (const x of [-7, 0, 7]) thread(k, -5 + x, 151, 1.9, T, 0.9)
  // rear: the battery plate with its seven screws and contacts
  const A = backSide(k, -162, g)
  k.slab(outline([[-42, 34, 4], [14, 34, 4], [24, 45, 5], [52, 45, 4], [52, -47, 4], [28, -47, 4], [20, -39, 4], [-42, -39, 4]]), -1, 3, panel, 0.6, 0.6, {}, A)
  for (const [x, y] of [[-35, 56.2], [45, 56.2], [36.3, 39.5], [-25.9, 16.4], [-25.9, -19.4], [36.3, -39.5], [5, -48.8]]) { k.knob(5, 4, dark, { x, y }, A, 0.2); k.screw({ x, y, z: 4 }, 2.4, A) }
  k.slab(plate(36.3, 0, 9.4, 38, 3), 2.8, 3.6, dark, 0.2, 0.2, {}, A)
  for (const x of [34.2, 38.4]) for (let i = 0; i < 8; i++) k.knob(1.3, 0.6, steel, { x, y: -15.4 + i * 4.4, z: 3.5 }, A, 0)
  lensOn(k, 'panavision-c40', g, { z: 34 })
}

export function alexaMiniLf(k: Kit): void {
  const g = k.root
  const body = k.plastic('#4a4d52'), panel = k.plastic('#3a3d41'), dark = k.plastic('#232528'), steel = k.metal('#8f9297')
  // the shell seen from above, softly rounded over its top and bottom; a notch at the right rear holds the sockets
  const T0 = topSide(k, 0, 0, g)
  k.slab(outline([[-57, 0, 5], [-62.5, 14, 14], [-62.4, 96, 20], [-60.6, 112, 4], [-38, 122, 5], [-35.4, 128, 4], [-35.4, 152, 5], [58, 152, 6], [61.6, 120, 20], [62.5, 40, 30], [57, 0, 5]]), -70, 70, body, 6, 3.4, {}, T0)
  // seams around the shell
  for (const d of [38.6, 95]) k.slab(rect(-62.75, -70.3, 62.75, 70.3, 5), -d - 0.35, -d + 0.35, k.matte(), 0, 0, {}, g)
  // left: a strip of keys by the front edge, the card door behind
  const L = leftSide(k, 62.2, 0, g)
  k.slab(outline([[18, 45, 5], [38, 47, 2], [38, -47, 2], [18, -45, 5], [16, -36, 4], [16, 36, 4]]), -0.8, 0.9, dark, 0.3, 0.3, {}, L)
  const K = k.group({ z: 0.8 }, L)
  for (const y of [33.5, 17.4, 5.2, -6.8]) key(k, 27, y, 13, 6, K)
  press(k, 27.2, -27, 6.8, K, k.rubber('#6a6d72'))
  k.knob(1.4, 0.5, k.glow('#fff'), { x: 21, y: 25.6 }, K, 0)
  for (const y of [-16.6, -39.4]) k.knob(1.8, 0.5, steel, { x: 33, y }, K, 0)
  k.slab(rect(98, -49, 147, 49, 5), -1.4, 0.8, panel, 0.4, 0.4, {}, L)
  k.slab(plate(140, 0, 6, 28, 2.4), 0.6, 2.2, dark, 0.4, 0.4, {}, L)
  // right: two fans behind a slotted cover
  const R = rightSide(k, 61.4, 0, g)
  vent(k, rect(-102, -60, -37, 60.4, 8), Array.from({ length: 17 }, (_, i) => plate(-67.4, 47 - i * 5.86, 46.4, 3.9)), -67.4, 0, 52, 108, 3.2, panel, R)
  for (const y of [23.2, -27.8]) { k.turn([[0.3, 24], [1.2, 24], [1.2, 22.6], [0.3, 22.6]], steel, { x: -67.4, y }, R, 0); k.turn([[0.3, 9], [1.2, 9], [1.2, 0.01]], body, { x: -67.4, y }, R, 0) }
  for (const x of [-41, -98]) for (const y of [54, -54]) k.screw({ x, y, z: 3.1 }, 2, R)
  const S = k.group({ x: -49.6, z: -118.6, ry: PI + 0.42 }, g)
  socket(k, 1.6, 51, 3.4, S)
  socket(k, 0, 32, 5.4, S)
  bnc(k, 0, 13, S)
  bnc(k, 0, -7, S)
  socket(k, 0, -28.5, 6.6, S)
  socket(k, 0, -51, 6.6, S)
  // top and bottom: ears with two threads each
  for (const up of [1, -1]) {
    const E = k.group({ y: up * 69.6, rx: -up * PI / 2 }, g)
    for (const x of [-43, 43]) { k.slab(outline([[x - 6, up * 6, 3], [x + 6, up * 6, 3], [x + 6, up * 38, 2], [x - 6, up * 38, 2]]), -0.6, 1.2, steel, 0.3, 0.3, {}, E); for (const y of [12.6, 32.6]) thread(k, x, up * y, 2.2, E, 1.1) }
  }
  // front: the socket for lens motors, screws
  for (const [x, y] of [[-46, 50], [46, 50], [-46, -50], [46, -50]]) k.screw({ x, y, z: -0.2 }, 2, g)
  socket(k, -47, -24, 5, g, 0)
  lplMount(k, g)
  // rear: battery plate
  const A = backSide(k, -152, g)
  k.slab(rect(-52, -56, 34, 56, 6), -0.6, 2.4, panel, 0.6, 0.6, {}, A)
  for (const [x, y] of [[-40, 46], [22, 46], [-40, -46], [22, -46]]) k.screw({ x, y, z: 2.2 }, 2.4, A)
  k.slab(plate(-9, 0, 9.4, 38, 3), 2.2, 3.2, dark, 0.2, 0.2, {}, A)
  k.box(30, 4, 1.6, 0.4, dark, { x: -9, y: -36, z: 2.6 }, A)
  lensOn(k, 'zeiss-mp-35', g, { z: 34 })
}
