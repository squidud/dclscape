// Hand-held cameras and action cameras (millimetres), from the makers' manual drawings and published sizes.
// The body's front plane is at z = 0; the operator's left is +X.

import { Path, type Object3D, type Shape } from 'three'

import { backSide, cut, key, leftSide, lensOn, plate, press, rightSide, thread, topSide, vent } from './hardware'
import { Kit, cap, glassStack, loft, outline, rect, ribbed } from './parts'

const PI = Math.PI

/** an outline with a round opening, so that the lens can be seen through it */
function bored(s: Shape, r: number, x = 0, y = 0): Shape {
  const p = new Path()
  p.absarc(x, y, r, 0, PI * 2, true)
  s.holes.push(p)
  return s
}

/** an accessory shoe: two rails over a contact plate */
function shoe(k: Kit, x: number, y: number, p: Object3D, z = 0): void {
  const steel = k.metal('#c9ccd0'), g = k.group({ x, y, z }, p)
  k.box(20, 18.6, 1, 0.2, k.matte(), {}, g)
  for (const s of [-1, 1]) { k.box(2, 19, 2.8, 0.2, steel, { x: s * 9.8, z: 0.8 }, g); k.box(3.6, 19, 0.9, 0.2, steel, { x: s * 8.9, z: 2.4 }, g) }
  for (const [a, b] of [[0, -1], [-3.4, 4], [3.4, 4]]) k.knob(a === 0 ? 1.3 : 0.9, 0.5, steel, { x: a, y: b, z: 0.4 }, g, 0)
}
/** a hand grip standing upright: sections run from its foot to its top, y is towards the back */
const upright = (k: Kit, x: number, parent: Object3D): Object3D => k.group({ x, rx: -PI / 2 }, parent)

/** the flip-out screen on the back, seen from behind */
function flipScreen(k: Kit, x: number, y: number, w: number, h: number, B: Object3D): void {
  k.slab(rect(x - w / 2, y - h / 2, x + w / 2, y + h / 2, 3), 0, 6, k.plastic('#2a2c2f'), 0.8, 0.8, {}, B)
  k.screen(w - 7, h - 7, { x: x + 0.5, y, z: 6.2 }, B)
  k.box(3, h * 0.62, 5, 0.6, k.metal('#4a4d52'), { x: x - w / 2 - 1.4, y, z: 2.6 }, B)
}

export function fx3(k: Kit): void {
  const g = k.root, body = k.plastic('#4a4c4f'), dark = k.plastic('#1f2022'), steel = k.metal('#a9acb0'), skin = k.leather('#1c1d1f'), btn = k.rubber('#33363a')
  const H = 38.9, back = -46, mx = 13.3, my = -3.4
  // a flat box with softly rounded edges and no hump
  k.slab(rect(-62, -H, 64.85, H, 6), back, 0, body, 3, 2.4, {}, g)
  k.slab(rect(-24.4, -36, -23.8, 36.4, 0.2), -1, 0.2, k.matte(), 0, 0, {}, g)
  // grip: a rounded post with a flat, sloping top that carries the record lever
  const u = upright(k, -45, g)
  k.add(loft([{ z: -38.4, w: 36, h: 62, y: 6, n: 4 }, { z: -34, w: 39, h: 66, y: 6, n: 4.2 }, { z: -8, w: 38, h: 65, y: 5.6, n: 3.8 }, { z: 14, w: 37.4, h: 62, y: 5, n: 3.8 }, { z: 24, w: 37.6, h: 62, y: 5, n: 4 }, { z: 33.4, w: 37.6, h: 60, y: 4, n: 4 }, { z: 35.6, w: 34, h: 55, y: 2.6, n: 4 }]), dark, {}, u)
  k.slab(rect(-60, -33, -31, 13, 7), 24, 28, skin, 2, 1.6, {}, g)
  const top = k.group({ x: -46, y: 34.6, z: 13, rx: -PI / 2 + 0.22 }, g)
  k.knob(10.4, 1.6, body, {}, top, 0.2)
  k.add(ribbed(1.6, 5.4, 9.4, 40, 0.5), k.metal('#4a4d52'), {}, top)
  k.slab(outline([[-3.4, 6, 2], [3.4, 6, 2], [2.6, 15.6, 2], [-2.6, 15.6, 2]]), 2, 5, k.metal('#4a4d52'), 0.4, 0.4, {}, top)
  k.turn([[5.2, 7.4], [6.2, 7.4], [6.2, 6.2]], k.paint('#c02a26'), {}, top, 0.1)
  k.knob(6.2, 7.2, btn, {}, top, 0.3)
  // the front dial, half sunk into the grip
  k.dial(9, 5, 34, dark, dark, { x: -46, y: 21, z: 18.6, rx: -PI / 2 }, g)
  // lamp and infrared window beside the mount, custom button below it
  k.slab(plate(-15, 32, 9.6, 4.6), -0.2, 0.4, k.gloss(), 0.1, 0.1, {}, g)
  k.knob(1, 0.3, k.glow('#fff'), { x: -13, y: 32, z: 0.3 }, g, 0)
  press(k, 55.4, -26.4, 3.8, g, btn)
  key(k, -20, -20, 5, 9, g, btn, 3)
  // mount
  k.turn([[0, 36.4], [3, 35], [3, 31]], body, { x: mx, y: my }, g, 0.4)
  k.turn([[2.4, 32], [5, 32], [5, 24], [1, 23]], k.metal('#c1c4c8'), { x: mx, y: my }, g)
  k.turn([[3, 32.4], [3, 33], [5, 33], [5, 32]], k.paint('#e06a1c'), { x: mx, y: my }, g, 0.1)
  lensOn(k, 'sony-fe-24-70-gm2', g, { x: mx, y: my, z: 5 })
  // top plate: shoe between threaded holes, two lamps, the buttons behind the grip
  const T = topSide(k, H, 0, g)
  shoe(k, mx - 1, 26, T, -0.4)
  for (const [x, y] of [[-10, 14], [36, 14], [48, 28]]) thread(k, x, y, 3.2, T)
  for (const x of [-4, 30]) k.slab(plate(x, 30, 4, 1.6), 0, 0.3, k.glow('#fff', 0.6), 0, 0, {}, T)
  press(k, -52, 33, 6.4, T, k.metal('#4a4d52')); press(k, -33, 33, 4.6, T, btn)
  for (const [x, y] of [[-46, 19.6], [-37, 21], [-28, 19.6]]) press(k, x, y, 2.9, T, btn)
  // left side: thread, strap lug, the socket doors
  const L = leftSide(k, 64.85, 0, g)
  thread(k, 11, 27.6, 3.2, L)
  k.slab(rect(18, 8, 34, 34, 2), -0.2, 1, dark, 0.3, 0.3, {}, L); k.slab(rect(18, -34, 34, 5, 2), -0.2, 1, dark, 0.3, 0.3, {}, L)
  k.slab(rect(37, -34, 44, 34, 1.4), -0.2, 0.7, dark, 0.2, 0.2, {}, L)
  k.box(8, 5, 5, 1, steel, { x: 39, y: 38, z: -3 }, L)
  // right side: thread, the card door with its latch
  const R = rightSide(k, 64, 0, g)
  thread(k, -26, 27, 3.2, R, -0.6)
  k.slab(rect(-45, -32, -20, 19, 3), -1.6, 0, dark, 0.3, 0.3, {}, R)
  k.slab(rect(-40, -11, -33, 6, 2), -0.2, 0.8, body, 0.3, 0.3, {}, R)
  k.box(8, 5, 5, 1, steel, { x: -39, y: 38, z: -3 }, R)
  // back: screen, wheel and buttons
  const B = backSide(k, back, g)
  flipScreen(k, -20, -5, 82, 63, B)
  k.dial(6.2, 3, 26, dark, dark, { x: 49, y: 33 }, B)
  for (const [x, y] of [[29, 24], [29, 13], [29, -30], [41, -30]]) press(k, x, y, 2.8, B, btn)
  k.dial(9.6, 2.4, 44, dark, dark, { x: 35, y: -9 }, B); k.knob(4.4, 1.4, btn, { x: 35, y: -9, z: 2.6 }, B, 0.2)
  k.slab(plate(-44, 33.6, 10, 5), 0, 1.2, dark, 0.3, 0.3, {}, B); press(k, -30, 33.6, 2.6, B, btn); press(k, 9, 33.6, 2.6, B, btn)
  k.add(loft([{ z: 0, w: 14, h: 50, n: 3 }, { z: 5, w: 11, h: 42, n: 3 }, { z: 7, w: 5, h: 30, n: 2.6 }]), skin, { x: 56, y: 4 }, B)
  handle(k, k.group({ x: mx - 1, y: H, z: -26 }, g))
}

/** the FX3's sound handle: an arched foot in the shoe, a bar along the camera, the audio box at its front */
function handle(k: Kit, h: Object3D): void {
  const body = k.plastic('#3a3c3f'), dark = k.plastic('#1f2022'), steel = k.metal('#a9acb0'), btn = k.rubber('#4a4d52')
  k.box(24, 7, 24, 1.4, dark, { y: 4 }, h)
  // a cross plate held to the camera by two knurled screws
  k.slab(outline([[-30, 7, 3], [31.6, 7, 3], [30, 13, 3], [9, 17, 6], [-8, 17, 6], [-28, 13, 3]]), 2, 14, body, 1, 1, {}, h)
  for (const x of [-22, 23.6]) { k.rod([x, 0, 8], [x, 8, 8], 3.2, 3.2, steel, h); k.dial(5.4, 6, 24, steel, steel, { x, y: 12, z: 8, rx: -PI / 2 }, h) }
  const side = k.group({ ry: PI / 2 }, h)
  // side view: x runs backwards
  k.slab(outline([[-15, 6, 2], [15, 6, 2], [12, 20, 9], [22, 47, 10], [-46, 47, 6], [-20, 36, 12], [-9, 20, 9]]), -7, 7, body, 1.2, 1.2, {}, side)
  k.slab(outline([[-66, 45, 3], [84, 45, 5], [84, 60, 4], [-66, 60, 3]]), -11.5, 11.5, body, 1.4, 1.2, {}, side)
  const T = k.group({ y: 60, rx: -PI / 2 }, h)
  shoe(k, 0, 71, T); for (const y of [20, 44]) thread(k, 0, y, 3.2, T)
  const box = k.group({ y: 72, z: 36 }, h)
  k.slab(rect(-21, -13, 30, 13, 5), -42, 42, dark, 1.6, 1.4, {}, box)
  const F = k.group({ x: 30, ry: PI / 2 }, box)
  k.slab(rect(-39, -11, 39, 11, 4), -0.2, 1.2, k.gloss(), 0.4, 0.4, {}, F)
  for (const x of [-22, 2, 26]) k.dial(4.6, 2.4, 22, btn, dark, { x, y: -4.6, z: 1.2 }, F)
  for (const x of [-33, -22, -11, 2, 14, 27]) k.slab(plate(x, 5, 6, 2.6), 1.1, 2.2, btn, 0.2, 0.2, {}, F)
  // two microphone sockets on the other side, the microphone clamp above
  const X = k.group({ x: -21, ry: -PI / 2 }, box)
  for (const x of [-20, 6]) {
    k.turn([[0, 11], [3, 11], [3, 8.4], [-3, 8]], steel, { x }, X, 0.2)
    k.add(cap(8.2, 0.01, 0.4), k.matte(), { x }, X)
    for (let i = 0; i < 3; i++) k.knob(1, 1, steel, { x: x + Math.cos(i * 2.1 + 0.5) * 3.6, y: Math.sin(i * 2.1 + 0.5) * 3.6, z: 0.4 }, X, 0)
  }
  const m = k.group({ x: -8, y: 29, z: 14 }, box)
  k.box(12, 8, 22, 1.4, dark, { y: -13 }, m)
  k.turn([[-16, 13], [-16, 16], [16, 16], [16, 13]], dark, {}, m, 0.6)
  k.turn([[-15.4, 13], [-15.4, 10.4], [15.4, 10.4], [15.4, 13]], k.rubber(), {}, m, 0.2)
  k.box(7, 6, 14, 1, dark, { x: 16 }, m); k.rod([16, 2, 0], [16, 10, 0], 3.4, 3.4, steel, m)
  k.turn([[-56, 0.01], [-56, 9.6], [30, 9.6], [30, 0.01]], k.metal('#33363a'), {}, m, 0.8)
  k.add(ribbed(30, 78, 10, 30, 0.4), k.rubber('#2a2c2f'), {}, m)
  k.turn([[77.6, 10.2], [82, 10.2], [84, 7], [84, 0.01]], k.metal('#33363a'), {}, m, 0.5)
}

export function r5(k: Kit): void {
  const g = k.root, body = k.plastic('#2e3033'), dark = k.plastic('#1a1b1d'), skin = k.leather('#1c1d1f'), steel = k.metal('#c9ccd0'), btn = k.rubber('#3a3d42'), light = k.paint('#d8dade')
  const back = -44, mx = 9, my = -9, low = -48.75
  // body with sloping shoulders
  k.slab(outline([[-66, 27, 9], [-20, 31, 6], [36, 31, 6], [69, 27, 8], [69, low, 9], [-66, low, 9]]), back, 0, body, 5, 3.6, {}, g)
  // finder hump: leans out over the mount and narrows towards the eyecup
  k.add(loft([{ z: -52, w: 34, h: 38, y: 24, n: 4 }, { z: -44, w: 43, h: 43, y: 23, n: 3.8 }, { z: -24, w: 53, h: 45, y: 23.4, n: 3.6 }, { z: -4, w: 57, h: 43, y: 23, n: 3.4 }, { z: 5, w: 56, h: 33, y: 20, n: 3.2 }, { z: 9, w: 50, h: 19, y: 14, n: 3 }], 72, 8), body, { x: mx }, g)
  const T = topSide(k, 0, 0, g)
  shoe(k, mx, 22, T, 45.6)
  // grip with a rest for the forefinger; its sloping front carries the shutter button
  const u = upright(k, -47, g)
  k.add(loft([{ z: low + 0.4, w: 37, h: 62, y: 2, n: 4 }, { z: low + 4, w: 43, h: 68, y: 3, n: 3.8 }, { z: -20, w: 42, h: 69, y: 5, n: 3.4 }, { z: 6, w: 41, h: 66, y: 4, n: 3.2 }, { z: 14, w: 42, h: 69, y: 5, n: 3.2 }]), skin, {}, u)
  k.add(loft([{ z: 13, w: 42.6, h: 70, y: 5, n: 3.2 }, { z: 24, w: 42, h: 69, y: 5.4, n: 3.2 }, { z: 31, w: 39, h: 62, y: 5, n: 3.2 }, { z: 33.6, w: 33, h: 54, y: 5, n: 3 }]), body, {}, u)
  const sh = k.group({ x: -48, y: 28.4, z: 23.4, rx: -0.95 }, g)
  k.turn([[-2, 8], [3.4, 7.4], [3.4, 5.8]], body, {}, sh, 0.4); k.knob(5.6, 5, steel, {}, sh, 0.8)
  k.dial(8.2, 13, 36, dark, dark, { x: -54, y: 29.6, z: 6, ry: PI / 2 }, g)
  // right shoulder: mode button inside its dial, display, two small buttons
  k.dial(10.4, 4.4, 48, body, dark, { x: -48, y: 33.6, z: -21, rx: -PI / 2 }, g)
  k.knob(5.4, 5.6, btn, { x: -48, y: 33.6, z: -21, rx: -PI / 2 }, g, 0.3)
  k.slab(rect(-34.6, 11, -21.6, 33, 1.6), 29, 34.6, k.gloss(), 0.4, 0.4, {}, T)
  for (const [y, w] of [[13, 7], [17.6, 5], [22.4, 8], [27.4, 4.6]]) k.box(w, 1.1, 0.2, 0, light, { x: -28, y: y + 1.6, z: 34.7 }, T)
  for (const [x, y] of [[-37, 4], [-60, 8]]) press(k, x, y, 2.4, k.group({ z: 33 }, T), btn)
  // left shoulder: power lever
  k.knob(7.4, 1.6, body, { x: 54, y: 28.6, z: -23, rx: -PI / 2 }, g)
  k.turn([[1, 6.6], [6, 6.6], [6, 0.01]], k.metal('#3a3d42'), { x: 54, y: 28.6, z: -23, rx: -PI / 2 }, g, 0.4)
  k.slab(outline([[-2.6, -1, 2], [2.6, -1, 2], [2, 11.4, 2], [-2, 11.4, 2]]), 3, 6.4, k.metal('#3a3d42'), 0.4, 0.4, { x: 54, y: 28.6, z: -23, rx: -PI / 2, rz: 0.7 }, g)
  // strap lugs on both shoulders
  for (const [x, y, s] of [[67, 19, 1], [-66, 19, -1]]) k.slab(cut(outline([[-8, 0, 1], [8, 0, 1], [6, 9.4, 2.4], [-6, 9.4, 2.4]]), [plate(0, 5.6, 8, 2.6, 1.2)]), 0, 2.4, steel, 0.3, 0.3, { x, y, z: -24, ry: s * PI / 2, rx: 0 }, g)
  // front: lamp, mount, release and preview buttons, remote socket cover
  k.turn([[0, 38], [4, 36.4], [4, 31]], body, { x: mx, y: my }, g, 0.5)
  k.turn([[3, 33.4], [6, 33.4], [6, 27], [1, 26]], k.metal('#c1c4c8'), { x: mx, y: my }, g)
  k.knob(1.2, 0.3, k.paint('#c02a26'), { x: mx, y: my + 31.6, z: 5.8 }, g, 0)
  k.slab(plate(50, my - 4, 8, 15, 3.6), -0.4, 4.6, btn, 1, 0.8, {}, g)
  k.knob(5, 2.4, btn, { x: -25.4, y: my - 24, z: -0.4 }, g)
  k.knob(2.6, 0.6, k.gloss(), { x: -25, y: 20, z: 0 }, g, 0.1)
  k.slab(plate(47, -39, 18, 9, 4), -0.2, 1, k.rubber(), 0.3, 0.3, {}, g)
  lensOn(k, 'canon-rf-24-105', g, { x: mx, y: my, z: 6 })
  // socket covers
  const L = leftSide(k, 69, 0, g)
  for (const [x0, y0, x1, y1] of [[11, -6, 22, 18], [11, -30, 22, -8], [24, -10, 37, 18], [24, -34, 37, -12]]) k.slab(rect(x0, y0, x1, y1, 2.4), -0.6, 0.9, k.rubber('#2a2c2f'), 0.3, 0.3, {}, L)
  // back
  const B = backSide(k, back, g)
  flipScreen(k, -22, -13, 80, 57, B)
  const eye = k.group({ x: -mx, y: 30 }, B)
  k.add(loft([{ z: 4, w: 40, h: 28, n: 4 }, { z: 9, w: 46, h: 34, n: 4 }, { z: 13, w: 44, h: 32, n: 4 }]), k.rubber('#1b1c1e'), {}, eye)
  k.slab(rect(-13, -9, 13, 9, 3), 12.8, 13.4, k.gloss(), 0.1, 0.1, {}, eye)
  k.dial(4, 3, 18, btn, dark, { x: 27, y: 25 }, B)
  for (const [x, y, r] of [[37, 26, 4], [49, 26, 3.4], [58, 25, 3.4], [29, 12, 3], [41, 9, 3], [26, 0, 3], [30, -39, 3], [44, -39, 3], [-52, 23, 3], [-42, 23, 3]]) press(k, x, y, r, B, btn)
  k.dial(13, 2.4, 60, dark, dark, { x: 40, y: -16 }, B); k.knob(6, 1.4, btn, { x: 40, y: -16, z: 2.6 }, B, 0.3)
}

/** GoPro's camera: a rounded block, a small front screen and the square lens cover standing proud of it */
export function gopro(k: Kit): void {
  const g = k.root, body = k.plastic('#2c2e31'), dark = k.plastic('#17181a'), btn = k.rubber('#3a3d42')
  const W = 35.9, H = 25.4, d = 25.2
  k.slab(rect(-W, -H, W, H, 7), -d, 0, body, 3.4, 2.6, {}, g)
  // front screen, stepped around the lens cover
  k.slab(outline([[-32.6, 20.6, 3.4], [-6.4, 20.6, 1], [-6.4, -12.6, 3.4], [-32.6, -12.6, 3.4]]), -0.4, 0.5, k.gloss(), 0.1, 0.1, {}, g)
  k.screen(17.4, 17.4, { x: -19.5, y: 5.2, z: 0.6 }, g)
  k.knob(0.9, 0.3, k.glow('#fff', 0.8), { x: -29.6, y: 17.6, z: 0.5 }, g, 0)
  for (let i = 0; i < 9; i++) k.knob(0.62, 0.15, k.matte(), { x: 9 + (i % 3) * 2.6, y: -14.4 - Math.floor(i / 3) * 2.6, z: 0 }, g, 0)
  // lens cover
  const c = k.group({ x: 14.4, y: 5.6 }, g)
  k.slab(bored(rect(-17, -16.4, 17, 16.4, 6), 10.8), -1, 5.4, body, 1.4, 1.2, {}, c)
  k.slab(bored(rect(-14.6, -14, 14.6, 14, 4.4), 10.2), 5, 6, dark, 0, 0, {}, c)
  k.slab(bored(rect(-13.2, -12.6, 13.2, 12.6, 3.6), 10.2), 5.9, 6.3, k.gloss(), 0, 0, {}, c)
  k.turn([[6, 10.6], [7.2, 10.6], [7.2, 9.4], [6.4, 8.8]], k.metal('#4a4d52'), {}, c, 0.2)
  glassStack(k, 8.9, 6.9, 6.4, '#8a7bff', 1.4, { blades: 0, curve: 1, open: 1 }, c)
  // top: shutter button in its ring, microphones
  const T = topSide(k, H, 0, g)
  k.slab(plate(-15, 12.6, 21, 13, 5), -0.2, 1.4, body, 0.5, 0.5, {}, T); k.slab(plate(-15, 12.6, 14, 8.6, 4.2), 1.2, 2.2, btn, 0.4, 0.4, {}, T)
  for (let i = 0; i < 3; i++) k.slab(plate(12 + i * 3.4, 12.6, 1.4, 5), 0, 0.2, k.matte(), 0, 0, {}, T)
  // the battery door with its latch, the mode button opposite
  const L = leftSide(k, W, 0, g), R = rightSide(k, W, 0, g)
  k.slab(rect(4.4, -20.6, 21, 9.6, 3), -0.4, 0.5, body, 0.2, 0.2, {}, L); k.slab(plate(12.7, -4, 7, 13, 2.4), 0.3, 0.9, dark, 0.2, 0.2, {}, L)
  for (const y of [-7, -4, -1]) k.box(5, 0.8, 0.5, 0, btn, { x: 12.7, y, z: 1 }, L)
  k.slab(plate(-12.6, 4, 7, 14, 3), -0.2, 1, btn, 0.3, 0.3, {}, R)
  // back screen
  const B = backSide(k, -d, g)
  k.slab(rect(-32.6, -21, 32.6, 21, 4), -0.2, 0.7, k.gloss(), 0.2, 0.2, {}, B); k.screen(52, 32, { y: 1.4, z: 0.8 }, B)
  // folding fingers in the base
  for (const x of [-3.6, 3.6]) {
    k.slab(outline([[-7, 0, 1], [7, 0, 1], [7, -14, 7], [-7, -14, 7]]), -1.5, 1.5, body, 0.4, 0.4, { x, y: -H + 0.6, z: -12.4, ry: PI / 2 }, g)
    k.turn([[-2, 3.8], [-2, 2.4], [2, 2.4], [2, 3.8]], k.metal('#8f9297'), { x, y: -H - 7.4, z: -12.4, ry: PI / 2 }, g, 0.1)
  }
}

/** DJI's action camera: the round lens cover reaches over the top edge */
export function osmoAction(k: Kit): void {
  const g = k.root, body = k.plastic('#3a3d41'), dark = k.plastic('#1f2022'), btn = k.rubber('#4a4d52')
  const W = 32.5, H = 21, d = 24
  k.slab(rect(-W, -H, W, H, 5), -d, 0, body, 2.2, 1.8, {}, g)
  k.slab(rect(-W + 0.4, -H + 0.4, W - 0.4, H - 0.4, 4.6), -7.4, -6.9, k.matte(), 0, 0, {}, g)
  k.slab(rect(-31, -13.6, 2, 18.6, 2), -0.4, 0.6, k.gloss(), 0.2, 0.2, {}, g)
  k.screen(23.4, 23.4, { x: -15.4, y: 2.6, z: 0.7 }, g)
  // the ribbed cover, with cooling slots below it
  const c = k.group({ x: 16.4, y: 7 }, g)
  k.turn([[-1, 16.4], [1.4, 16.4], [1.4, 14]], dark, {}, c, 0.3)
  k.add(ribbed(1.2, 9, 15.4, 46, 0.8), dark, {}, c)
  k.turn([[8.8, 15.2], [10.6, 14.8], [10.6, 12.8], [9, 12.2]], k.metal('#4a4d52'), {}, c, 0.3)
  k.add(cap(13.4, 0.01, 0.8), k.matte(), {}, c); k.turn([[1, 12.6], [8.8, 12.6], [8.8, 9]], k.plastic('#141517'), {}, c, 0)
  k.turn([[8.6, 9.6], [9.4, 9.6], [9.4, 7.4]], k.metal('#33363a'), {}, c, 0.1)
  glassStack(k, 7.5, 9.1, 7.6, '#6a78ff', 1.3, { blades: 0, curve: 1, open: 1 }, c)
  for (let i = 0; i < 9; i++) k.slab(plate(6 + i * 2.7, -16.6, 1.2, 4.6), -0.1, 0.2, k.matte(), 0, 0, {}, g)
  // top: shutter button, status lamp, power button
  const T = topSide(k, H, 0, g)
  k.turn([[0, 6.8], [1, 6.8], [1, 5.6]], dark, { x: -19, y: 12 }, T, 0.2); k.knob(5.5, 2, btn, { x: -19, y: 12 }, T, 0.4)
  k.slab(plate(-6.4, 12, 9, 1.8), 0, 0.4, k.glow('#fff', 0.8), 0, 0, {}, T); k.slab(plate(5, 12, 8, 7, 1.8), -0.1, 1.3, btn, 0.4, 0.4, {}, T)
  // sides: quick switch and socket cover, the loudspeaker
  const L = leftSide(k, W, 0, g), R = rightSide(k, W, 0, g)
  k.slab(plate(15.4, 11, 8, 8, 1.6), -0.2, 1, btn, 0.3, 0.3, {}, L); k.slab(rect(9.8, -17, 21, 4, 2), -0.4, 0.6, dark, 0.2, 0.2, {}, L); k.box(6, 0.8, 0.6, 0, btn, { x: 15.4, y: 1, z: 0.7 }, L)
  vent(k, rect(-20.4, -12, -10.4, 13, 2), Array.from({ length: 7 }, (_, i) => plate(-15.4, 10 - i * 3.2, 6.6, 1.3)), -15.4, 0.4, 9, 22, 0.8, dark, R)
  const B = backSide(k, -d, g)
  k.slab(rect(-30.6, -18.4, 30.6, 18.4, 3), -0.2, 0.7, k.gloss(), 0.2, 0.2, {}, B); k.screen(50, 28, { z: 0.8 }, B)
}
