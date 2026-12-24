// 3D camera models, built from the makers' published dimensions (millimetres) and
// photos of the outside. Simplified, and without any maker's logo or lettering.
// Front along +Z, up along +Y; the operator's left is +X.

import { Path, RingGeometry, Shape, type Object3D } from 'three'

import type { CameraBody } from '../../lib/bodies'
import { getLens } from '../../lib/lenses'
import { buildLens } from './lenses3d'
import { Kit, blade, cap, glassStack, loft, outline, rect, ribbed } from './parts'

const PI = Math.PI
const lensOn = (k: Kit, id: string, parent: Object3D, p: { x?: number; y?: number; z?: number }): number => buildLens(k, getLens(id, []), k.group(p, parent)).length

/** a motor with its folding propeller, standing along +Y (down: hangs below) */
function motor(k: Kit, r: number, h: number, prop: number, chord: number, angle: number, p: { x: number; y: number; z: number }, tone: string, tip: string, down = false, parent?: Object3D): void {
  const g = k.group({ ...p, rx: down ? PI : 0 }, parent)
  const up = k.group({ rx: -PI / 2 }, g)
  k.turn([[-h * 0.5, r * 0.7], [0, r * 1.06], [h * 0.25, r * 1.06], [h * 0.25, r * 0.9]], k.plastic(tone), {}, up)
  k.turn([[h * 0.3, r * 0.95], [h, r * 0.95], [h * 1.12, r * 0.8], [h * 1.12, 0.01]], k.metal('#3a3c40', 0.3), {}, up)
  for (let i = 0; i < 12; i++) k.box(r * 0.16, h * 0.4, r * 0.05, 0.1, k.matte(), { x: Math.cos(i * PI / 6) * r * 0.95, z: Math.sin(i * PI / 6) * r * 0.95, y: h * 0.62, ry: -i * PI / 6 + PI / 2 }, g)
  k.turn([[h * 1.12, r * 0.55], [h * 1.35, r * 0.55], [h * 1.42, r * 0.4], [h * 1.42, 0.01]], k.plastic('#1b1c1e', 0.4), {}, up)
  for (const s of [0, PI]) {
    const b = k.group({ y: h * 1.28, ry: angle + s }, g)
    k.add(blade(prop, chord), k.plastic('#2a2c2f', 0.42, 0.1), {}, b)
    k.box(prop * 0.035, 0.9, chord * 0.42, 0.3, k.paint(tip), { x: prop * 0.972, z: chord * 0.03, y: 0.35 }, b)
  }
}

/** small round camera eye of a drone's obstacle sensors */
const eye = (k: Kit, r: number, p: object, parent: Object3D): void => {
  const g = k.group(p, parent)
  k.turn([[-1, r * 1.35], [0.4, r * 1.35], [0.4, r], [-0.8, r * 0.8]], k.plastic('#111214', 0.4), {}, g, 0.2)
  k.add(cap(r, r * 0.35, -0.2), k.glass('#7a6bff', 1), {}, g)
  k.add(cap(r * 0.95, 0.02, -0.9), k.gloss(), {}, g)
}

function mavic3(k: Kit): void {
  const g = k.root, grey = '#5c5f64', dark = '#3d4043'
  const shell = k.plastic(grey, 0.5, 0.35), mid = k.plastic(dark, 0.55, 0.35)
  k.add(loft([{ z: -112, w: 62, h: 44, n: 4 }, { z: -96, w: 76, h: 56, n: 4 }, { z: -30, w: 84, h: 62, n: 4.4 }, { z: 40, w: 88, h: 60, n: 4.4 }, { z: 84, w: 80, h: 50, y: 3, n: 4 }, { z: 104, w: 62, h: 34, y: 8, n: 3.4 }]), shell, { y: 8 }, g)
  // battery with its power key, slid in from behind
  k.box(66, 34, 106, 9, mid, { y: 26, z: -64 }, g)
  k.knob(6.5, 1, k.metal('#8b8e93', 0.35), { y: 43, z: -92, rx: -PI / 2 }, g)
  for (let i = 0; i < 4; i++) k.knob(1.2, 0.4, k.glow('#d9ffe6', 1.4), { x: -9 + i * 6, y: 43, z: -80, rx: -PI / 2 }, g, 0.1)
  // seams, vents and the eyes all around
  k.box(89, 1, 150, 0.3, k.matte('#26282b'), { y: 4, z: -10 }, g)
  for (const s of [-1, 1]) {
    for (let i = 0; i < 7; i++) k.box(1.4, 13, 2.2, 0.5, k.matte(), { x: s * 42.4, y: 12, z: -22 + i * 5 }, g)
    eye(k, 5.4, { x: s * 25, y: 20, z: 103, ry: s * 0.42 }, g)
    eye(k, 5, { x: s * 25, y: 22, z: -113, ry: PI - s * 0.35 }, g)
  }
  // front arms reach forward and up, rear arms back and down
  for (const s of [-1, 1]) {
    k.box(20, 34, 32, 8, mid, { x: s * 44, y: 12, z: 66 }, g)
    k.rod([s * 44, 14, 68], [s * 128, 24, 108], 11.5, 8.5, shell, g)
    motor(k, 15, 19, 118, 25, s * 0.55 + 0.5, { x: s * 134, y: 30, z: 111 }, grey, '#d59a3c', false, g)
    k.rod([s * 133, 22, 111], [s * 136, -42, 114], 8, 5, mid, g)
    k.box(12, 5, 15, 2.4, k.rubber(), { x: s * 136.2, y: -43, z: 114 }, g)
    k.box(18, 28, 30, 8, mid, { x: s * 41, y: -2, z: -62 }, g)
    k.rod([s * 42, -2, -62], [s * 116, 0, -118], 10.5, 8.5, shell, g)
    motor(k, 15, 19, 118, 25, -s * 0.7 + 1.1, { x: s * 121, y: 6, z: -121 }, grey, '#d59a3c', false, g)
    k.knob(3, 1, k.glow('#39ff88', 1.5), { x: s * 121, y: -7, z: -121, rx: PI / 2 }, g)
    k.box(12, 14, 12, 4, mid, { x: s * 121, y: -10, z: -121 }, g)
  }
  mavicHead(k, g, 0, -4, 118)
}

/** the three-lens gimbal head */
function mavicHead(k: Kit, parent: Object3D, x: number, y: number, z: number): void {
  const g = k.group({ x, y, z }, parent), arm = k.metal('#5e6166', 0.4)
  k.box(34, 8, 26, 3, k.plastic('#3a3c40'), { y: 30, z: -18 }, g)
  k.rod([0, 27, -20], [0, 12, -27], 7, 7, arm, g)
  k.box(11, 38, 10, 4, arm, { x: 34, y: -2, z: -18, rx: 0.1 }, g)
  k.box(38, 11, 9, 4, arm, { x: 17, y: 8, z: -26 }, g)
  k.turn([[-6, 11], [5, 11], [6, 9], [6, 0.01]], arm, { x: 34, y: -9, z: -6, ry: PI / 2 }, g)
  k.box(56, 48, 34, 11, k.plastic('#4d5054', 0.42, 0.25), { y: -8, z: -2 }, g)
  k.box(51, 43, 3, 9, k.gloss('#0a0b0c'), { y: -8, z: 15.2 }, g)
  const eyeAt = (r: number, ex: number, ey: number, coat: string): void => {
    const e = k.group({ x: ex, y: ey, z: 16 }, g)
    k.turn([[-1, r * 1.22], [2.4, r * 1.22], [2.4, r * 1.02], [0.6, r]], k.metal('#2b2d30', 0.3), {}, e, 0.4)
    glassStack(k, r, 2, r * 1.1, coat, r * 0.14, { blades: 7, curve: 0.6, open: 1 }, e)
  }
  eyeAt(11.5, 0, -16, '#ff9a5c')
  eyeAt(6.6, -13.5, 5, '#7a8cff')
  eyeAt(6.6, 12.5, 5, '#8f7bff')
}

function mini2(k: Kit): void {
  const g = k.root, light = '#8d8f93'
  const shell = k.plastic(light, 0.5, 0.3), dark = k.plastic('#55585c', 0.55, 0.3)
  k.add(loft([{ z: -70, w: 40, h: 28, n: 4 }, { z: -58, w: 52, h: 38, n: 4 }, { z: 0, w: 58, h: 42, n: 4.4 }, { z: 44, w: 56, h: 38, y: 2, n: 4 }, { z: 66, w: 42, h: 26, y: 5, n: 3.4 }]), shell, { y: 4 }, g)
  k.box(52, 0.8, 96, 0.3, k.matte('#6d6f72'), { y: -2, z: -6 }, g)
  k.box(34, 22, 5, 3, dark, { y: 6, z: -70 }, g)
  for (let i = 0; i < 6; i++) for (const s of [-1, 1]) k.box(1.2, 8, 1.5, 0.4, k.matte(), { x: s * 29, y: 6, z: -14 + i * 3.6 }, g)
  for (const s of [-1, 1]) {
    k.rod([s * 27, 8, 44], [s * 80, 16, 66], 7, 5, shell, g)
    motor(k, 9, 12, 60, 15, s * 0.6 + 0.4, { x: s * 84, y: 19, z: 68 }, light, '#e0a13b', false, g)
    k.rod([s * 84, 14, 68], [s * 86, -24, 70], 5, 3.4, shell, g)
    k.rod([s * 26, 0, -40], [s * 72, 2, -78], 6.4, 5, shell, g)
    motor(k, 9, 12, 60, 15, -s * 0.5 + 1, { x: s * 76, y: 5, z: -81 }, light, '#e0a13b', false, g)
  }
  mini2Head(k, g, 0, -2, 70)
}

function mini2Head(k: Kit, parent: Object3D, x: number, y: number, z: number): void {
  const h = k.group({ x, y, z }, parent), arm = k.metal('#8f9296', 0.38), dark = k.plastic('#55585c', 0.55, 0.3)
  k.box(20, 5, 16, 2, dark, { y: 15, z: -8 }, h)
  k.rod([0, 14, -10], [0, 5, -14], 4, 4, arm, h)
  k.box(5.5, 21, 6, 2.2, arm, { x: 15, y: 0, z: -9 }, h)
  k.box(17, 6, 5.5, 2.2, arm, { x: 7.5, y: 5, z: -13 }, h)
  k.box(23, 20, 17, 5.5, dark, { y: -4, z: 0 }, h)
  k.turn([[0, 8.6], [4, 8.6], [4, 6.6], [2.6, 6]], k.metal('#2b2d30', 0.3), { y: -4, z: 8 }, h)
  glassStack(k, 6.2, 3.4, 2.8, '#62ff9c', 0.9, { blades: 0, curve: 1, open: 1 }, k.group({ y: -4, z: 8 }, h))
}

function inspire3(k: Kit): void {
  const g = k.root, tone = '#3d4044'
  const shell = k.plastic(tone, 0.46, 0.35), mg = k.metal('#5b5e63', 0.42), carbon = k.carbon()
  k.add(loft([{ z: -196, w: 78, h: 60, n: 4 }, { z: -170, w: 104, h: 84, n: 4 }, { z: -60, w: 116, h: 96, n: 4.4 }, { z: 60, w: 112, h: 92, n: 4.2 }, { z: 140, w: 92, h: 70, y: 6, n: 3.8 }, { z: 186, w: 60, h: 38, y: 14, n: 3.2 }]), shell, { y: 10 }, g)
  k.box(117, 1.4, 230, 0.4, k.matte('#1c1d1f'), { y: 16, z: -30 }, g)
  for (const s of [-1, 1]) {
    // twin batteries behind, vents and eyes
    k.box(44, 58, 66, 7, k.plastic('#2a2c2f', 0.5), { x: s * 24, y: 16, z: -178 }, g)
    k.knob(5, 1, k.metal('#8b8e93', 0.35), { x: s * 24, y: 28, z: -211.5, ry: PI }, g)
    for (let i = 0; i < 9; i++) k.box(1.6, 22, 3, 0.6, k.matte(), { x: s * 58.4, y: 22, z: 6 + i * 7 }, g)
    eye(k, 7, { x: s * 25, y: 30, z: 176, ry: s * 0.35, rx: -0.1 }, g)
    // the wing: a carbon spar out to a cross-tube carrying both motors
    k.rod([s * 44, 26, -8], [s * 182, 78, -8], 15, 13, carbon, g)
    k.box(40, 44, 58, 10, mg, { x: s * 52, y: 28, z: -8, rz: s * 0.36 }, g)
    k.rod([s * 184, 80, -172], [s * 184, 80, 156], 12.5, 12.5, carbon, g)
    k.box(36, 36, 52, 9, mg, { x: s * 184, y: 80, z: -8 }, g)
    for (const [z, a] of [[172, 0.45], [-188, 1.2]]) {
      k.turn([[-18, 0.01], [-18, 17], [18, 17], [18, 0.01]], mg, { x: s * 184, y: 80, z: z * 0.95 }, g)
      motor(k, 25, 26, 200, 42, s * a, { x: s * 184, y: 98, z }, tone, '#c7cacd', false, g)
      k.knob(5, 1.6, k.glow(z > 0 ? '#ff4030' : '#39ff88', 1.4), { x: s * 184, y: 80, z: z + (z > 0 ? 8 : -8) * 1.1, ry: z > 0 ? 0 : PI }, g)
    }
    // landing legs under the cross-tubes
    k.rod([s * 184, 74, 96], [s * 198, -88, 132], 8.5, 6.5, carbon, g)
    k.rod([s * 184, 74, -112], [s * 198, -88, -148], 8.5, 6.5, carbon, g)
    for (const z of [132, -148]) k.box(16, 10, 34, 4.5, k.rubber(), { x: s * 198, y: -90, z }, g)
  }
  k.box(18, 11, 20, 4, k.gloss(), { y: 40, z: 172, rx: 0.3 }, g)
  // the camera under the nose, on its three-axis gimbal
  const c = k.group({ y: -62, z: 150 }, g)
  k.turn([[0, 30], [14, 30], [18, 22]], mg, { y: 44, rx: PI / 2, z: -14 }, c)
  k.box(20, 74, 22, 7, mg, { x: 60, y: -2, z: -14 }, c)
  k.box(74, 18, 22, 7, mg, { x: 28, y: 30, z: -18 }, c)
  k.turn([[-10, 23], [9, 23], [11, 19], [11, 0.01]], mg, { x: 62, y: -20, z: -4, ry: PI / 2 }, c)
  k.box(84, 78, 60, 13, k.plastic('#2c2e31', 0.42, 0.3), { y: -20, z: -6 }, c)
  for (let i = 0; i < 6; i++) k.box(1.4, 40, 3, 0.5, k.matte(), { x: -42.2, y: -20, z: -22 + i * 6 }, c)
  k.turn([[0, 34], [5, 34], [5, 29]], k.metal('#a9acb1', 0.28), { y: -20, z: 24 }, c)
  lensOn(k, 'dji-dl-35', c, { y: -20, z: 28 })
}

function gopro(k: Kit): void {
  const g = k.root
  k.box(71.8, 50.8, 26, 6.5, k.plastic('#25282c', 0.72, 0.9), {}, g)
  // ribbed front with the small screen; the lens sits proud on the right
  k.box(68, 47, 2, 5, k.plastic('#1d1f22', 0.7, 0.7), { z: 12.6 }, g)
  for (let i = 0; i < 9; i++) k.box(0.9, 13, 0.8, 0.3, k.plastic('#2c2f34', 0.6), { x: -30 + i * 3.4, y: -15, z: 13.7 }, g)
  k.screen(25, 18, { x: -16, y: 7, z: 13.4 }, g)
  k.box(32, 32, 9, 5, k.plastic('#24272a', 0.55, 0.3), { x: 17.5, y: 6.5, z: 16 }, g)
  k.box(28.6, 28.6, 1.8, 4, k.gloss('#070708'), { x: 17.5, y: 6.5, z: 20.4 }, g)
  const e = k.group({ x: 17.5, y: 6.5, z: 20.8 }, g)
  k.turn([[0, 10.6], [0.9, 10.6], [0.9, 9.4]], k.metal('#3a3c40', 0.3), {}, e, 0.3)
  glassStack(k, 9.2, 1.4, 10, '#a37bff', 2, { blades: 0, curve: 1, open: 1 }, e)
  k.knob(1.2, 0.5, k.glow('#ff3b30', 1.5), { x: -30, y: 19, z: 13.4 }, g, 0.1)
  // shutter key on top, power key and door on the sides, fold-out fingers below
  k.box(16, 2.4, 11, 3, k.plastic('#25282b', 0.5), { x: -14, y: 25.6 }, g)
  k.turn([[0, 3.6], [0.5, 3.6], [0.5, 2.8]], k.paint('#c4362f'), { x: -14, y: 26.6, rx: -PI / 2 }, g, 0.1)
  k.box(2.4, 30, 17, 3, k.plastic('#2f3337', 0.65), { x: -35.6, y: 0 }, g)
  k.box(2.2, 7, 11, 2, k.plastic('#24272a', 0.5), { x: 35.9, y: 8 }, g)
  for (const s of [-1, 1]) {
    k.box(3, 15, 14, 1.4, k.metal('#2a2c2f', 0.45), { x: s * 4.6, y: -30 }, g)
    k.turn([[-1.7, 6.9], [1.7, 6.9], [1.7, 2.6]], k.metal('#2a2c2f', 0.45), { x: s * 4.6, y: -35, ry: PI / 2 }, g)
  }
}

function osmoAction(k: Kit): void {
  const g = k.root
  k.box(65, 42, 25, 5, k.plastic('#3c3e41', 0.6, 0.5), {}, g)
  k.box(63, 40, 2, 4.4, k.plastic('#2a2b2e', 0.5, 0.4), { z: 12.4 }, g)
  k.screen(22.5, 22.5, { x: -16.5, y: 0, z: 13.2 }, g)
  const e = k.group({ x: 15, y: 2.5, z: 12.8 }, g)
  k.add(ribbed(0, 6, 13.2, 48, 0.5, 0.5), k.metal('#2b2d30', 0.4), {}, e)
  k.turn([[5.8, 13.2], [7.4, 12.8], [7.4, 10.8], [6, 10.2]], k.metal('#1f2023', 0.35), {}, e, 0.4)
  glassStack(k, 10.4, 7, 6, '#8a7bff', 1.7, { blades: 0, curve: 1, open: 1 }, e)
  k.box(13, 2, 10, 2.6, k.plastic('#26282a', 0.5), { x: -18, y: 21.2 }, g)
  k.turn([[0, 3.8], [0.6, 3.8], [0.6, 2.9]], k.paint('#c4362f'), { x: -18, y: 22, rx: -PI / 2 }, g, 0.1)
  k.box(9, 1.6, 8, 2.2, k.plastic('#26282a', 0.5), { x: 2, y: 21.2 }, g)
  k.box(2, 26, 17, 2.4, k.plastic('#333538', 0.65), { x: 32.2, y: 0 }, g)
}

function fx3(k: Kit): void {
  const g = k.root, grey = '#4a4c4f'
  const body = k.plastic(grey, 0.58, 0.8), dark = k.plastic('#1b1c1e', 0.55, 0.5)
  k.box(122, 74, 42, 7, body, {}, g)
  k.slab(rect(-17.5, -35.5, 17.5, 35.5, 9), -16, 43, k.leather('#1c1d1f'), 15, 6, { x: -47, y: -2 }, g)
  k.box(66, 4, 40, 2, body, { x: 12, y: 38 }, g)
  // threads in the body, the FX3's signature
  for (const [x, y, z, rx, ry] of [[36, 40.1, 6, -PI / 2, 0], [36, 40.1, -11, -PI / 2, 0], [61.1, 18, 4, 0, PI / 2]]) {
    k.turn([[0, 4.8], [0.5, 4.8], [0.5, 3.2], [-0.4, 3]], k.metal('#a9acb0', 0.3), { x, y, z, rx, ry }, g, 0.2)
    k.add(cap(3.1, 0.01, 0.1), k.matte(), { x, y, z, rx, ry }, g)
  }
  k.dial(8.6, 4.2, 40, dark, k.metal('#2b2d30', 0.35), { x: -44, y: 34, z: 16, rx: -PI / 2 + 0.35 }, g)
  k.turn([[0, 6.8], [2, 6.8], [2, 5.4]], k.paint('#c02a26'), { x: -46, y: 35, z: 0, rx: -PI / 2 }, g)
  k.knob(5.2, 2.8, k.metal('#3a3c3f', 0.35), { x: -46, y: 35, z: 0, rx: -PI / 2 }, g)
  for (let i = 0; i < 4; i++) k.knob(3, 1.6, dark, { x: -30 + i * 9.5, y: 38.6 - (i > 1 ? 0 : 1.4), z: 11 - (i % 2) * 9, rx: -PI / 2 }, g)
  k.box(3, 24, 2, 0.8, k.glow('#c02a26', 0.35), { x: 54, y: 16, z: 20.6 }, g)
  for (let i = 0; i < 8; i++) k.box(1, 1.6, 26, 0.3, k.matte(), { x: 61, y: -24 + i * 3.6, z: -4 }, g)
  k.turn([[0, 33.5], [5, 33.5], [5, 24], [2, 23]], k.metal('#c1c4c8', 0.22), { x: 11, y: -1, z: 21 }, g)
  k.turn([[1.5, 33.7], [1.5, 34.1], [3.4, 34.1], [3.4, 33.7]], k.paint('#e06a1c'), { x: 11, y: -1, z: 21 }, g, 0.1)
  lensOn(k, 'sony-fe-24-70-gm2', g, { x: 11, y: -1, z: 26 })
  // top handle with its audio block
  const h = k.group({ y: 40, x: 10 }, g)
  k.box(26, 12, 26, 3, dark, { y: 5, z: 2 }, h)
  k.rod([0, 6, 8], [0, 43, 14], 8, 9, body, h)
  k.add(loft([{ z: -62, w: 26, h: 21, n: 4 }, { z: -40, w: 27, h: 23, n: 4 }, { z: 26, w: 25, h: 21, n: 4 }, { z: 40, w: 21, h: 17, n: 3.4 }]), dark, { y: 46 }, h)
  k.box(38, 33, 56, 5, body, { x: 26, y: 45, z: -28 }, h)
  for (const z of [-42, -16]) {
    k.turn([[0, 10.4], [2, 10.4], [2, 8.6], [-4, 8.2]], k.metal('#6d7075', 0.35), { x: 45, y: 44, z, ry: PI / 2 }, h)
    k.add(cap(8.2, 0.01, -3), k.matte(), { x: 45, y: 44, z, ry: PI / 2 }, h)
  }
  k.dial(5, 3, 26, dark, k.metal('#2b2d30', 0.35), { x: 34, y: 61.4, z: -14, rx: -PI / 2 }, h)
}

function r5(k: Kit): void {
  const g = k.root, up = { rx: -PI / 2 }
  const body = k.plastic('#2c2d30'), dark = k.plastic('#141517'), skin = k.leather('#1c1d1f'), steel = k.metal('#c9ccd0'), light = k.paint('#d8dade')
  k.slab(outline([[-78, 36, 13], [62, 36, 13], [62, -42, 9], [-78, -42, 9]]), -22, 14, body, 2.6, 1.6, {}, g)
  k.slab(rect(33, -36, 59, 18, 5), 13, 14.9, skin, 0.5, 0.5, {}, g)
  k.box(100, 0.7, 0.6, 0.2, k.matte(), { x: 6, y: -38.8, z: 13.9 }, g)
  // finder hump with the flash shoe on it
  k.slab(outline([[-31, 33, 4], [-22, 50, 6], [-12, 56, 5], [12, 56, 5], [22, 50, 6], [31, 33, 4]]), -20, 25, body, 9, 6, {}, g)
  k.box(21, 3.4, 23, 0.6, steel, { y: 57, z: -6 }, g)
  k.box(14, 1, 21.4, 0.3, k.matte(), { y: 58.5, z: -5 }, g)
  for (const s of [-1, 1]) { k.box(3.4, 2.4, 23, 0.5, steel, { x: s * 8.8, y: 59.2, z: -6 }, g); k.box(1.6, 1, 22, 0.3, steel, { x: s * 6.6, y: 60, z: -6 }, g) }
  for (const [x, z] of [[0, -4], [-3, -9], [3, -9], [-3, -12.5], [3, -12.5]]) k.knob(x === 0 ? 1.3 : 0.8, 0.4, steel, { x, y: 58.9, z, ...up }, g, 0.1)
  // left and right dials, standing on the top plate
  k.knob(11.4, 2.6, body, { x: -61, y: 35, z: -11, ...up }, g)
  k.dial(10, 7, 46, body, dark, { x: -61, y: 37.4, z: -11, ...up }, g)
  k.turn([[0, 3], [0.4, 3], [0.4, 2.3]], light, { x: -61, y: 44.7, z: -11, ...up }, g, 0.05)
  k.knob(10.4, 2.4, body, { x: 45, y: 35.2, z: -4, ...up }, g)
  k.dial(8.8, 4.4, 38, body, dark, { x: 45, y: 37.4, z: -4, ...up }, g)
  k.box(1, 0.4, 4.4, 0.1, light, { x: 45, y: 42.2, z: -7.4 }, g)
  // top display
  k.box(16, 1.6, 21, 0.7, body, { x: -39, y: 36.2, z: -5 }, g)
  k.box(14, 0.8, 19, 0.4, k.gloss(), { x: -39, y: 36.9, z: -5 }, g)
  for (const [x, z, w] of [[-42.2, -11.4, 5.4], [-35.4, -11.4, 3.6], [-40.6, -7, 8.6], [-40.9, 1.6, 8]]) k.box(w, 0.3, 1.3, 0.1, light, { x, y: 37.3, z }, g)
  // grip, its rubber, the dial let into it and the shutter button
  k.slab(outline([[-80, 38, 11], [-46, 38, 11], [-42, -44, 13], [-80, -44, 12]]), -4, 47, dark, 17, 7, {}, g)
  k.slab(outline([[-71.5, 24, 5], [-53.5, 24, 5], [-51, -35, 6], [-71.5, -35, 6]]), 40, 48, skin, 0.7, 0.7, {}, g)
  k.dial(7, 15, 40, dark, dark, { x: -70, y: 36, z: 21, ry: PI / 2 }, g)
  k.knob(7.4, 8, body, { x: -62, y: 32, z: 34, ...up }, g)
  k.knob(5.2, 2.4, steel, { x: -62, y: 39.8, z: 34, ...up }, g)
  k.knob(2.6, 1.6, light, { x: -46, y: 35.6, z: 9.5, ...up }, g)
  // strap lugs: a plate on the body with the frame hanging from it
  for (const [e, s] of [[-78, -1], [62, 1]]) {
    k.box(8, 10, 9, 1.4, steel, { x: e + s * 2, y: 24, z: -7.5 }, g)
    const q = e + s * 8, f = outline([[q - 5.4, 28, 1.4], [q + 5.4, 28, 1.4], [q + 6.6, 11, 1.4], [q - 6.6, 11, 1.4]])
    f.holes.push(new Path(outline([[q - 3.3, 26, 0.8], [q + 3.3, 26, 0.8], [q + 4.3, 13, 0.8], [q - 4.3, 13, 0.8]]).getPoints(4)))
    k.slab(f, -8.8, -6.2, steel, 0.4, 0.4, {}, g)
  }
  // mount and release button
  k.turn([[0, 37], [4, 37], [5, 35.4], [5, 30]], body, { y: -3, z: 13 }, g)
  k.turn([[4, 33.6], [6.6, 33.6], [6.6, 24]], steel, { y: -3, z: 13 }, g)
  k.knob(5, 5, dark, { x: 40, y: -21, z: 13.6 }, g)
  lensOn(k, 'canon-rf-24-105', g, { y: -3, z: 19.6 })
}

function komodo(k: Kit): void {
  const g = k.root, S = 101.6
  const body = k.plastic('#1d1e20', 0.5, 0.5), mg = k.metal('#2a2b2e', 0.46)
  k.box(S, S, S - 6, 9, body, {}, g)
  // milled corner posts and front ring
  for (const x of [-1, 1]) for (const y of [-1, 1]) {
    k.box(13, 13, S - 1, 4, mg, { x: x * (S / 2 - 6), y: y * (S / 2 - 6) }, g)
    k.screw({ x: x * (S / 2 - 7), y: y * (S / 2 - 7), z: S / 2 - 0.6 }, 2.1, g)
  }
  k.turn([[0, 45], [3, 45], [6, 39], [8, 39], [8, 35]], mg, { z: S / 2 - 3 }, g)
  k.turn([[4, 35.5], [10, 35.5], [10, 27], [6, 26]], k.metal('#c1c4c8', 0.22), { z: S / 2 - 3 }, g)
  k.turn([[2.2, 45.2], [2.2, 45.6], [3.6, 44.6]], k.paint('#c4242a'), { z: S / 2 - 3 }, g, 0)
  // touch screen and keys on top, mounting threads and vents at the sides
  k.screen(58, 39, { y: S / 2 + 0.6, z: -4, rx: -PI / 2 }, g)
  for (let i = 0; i < 4; i++) k.knob(3, 1.4, mg, { x: 40, y: S / 2 - 0.2, z: -22 + i * 10, rx: -PI / 2 }, g)
  k.knob(4.6, 2, k.paint('#c4242a'), { x: -40, y: S / 2 - 0.2, z: 12, rx: -PI / 2 }, g)
  for (const s of [-1, 1]) {
    for (let i = 0; i < 8; i++) k.box(1.4, 3, 52, 1, k.matte(), { x: s * (S / 2 - 0.2), y: -26 + i * 6.6, z: -8 }, g)
    for (const z of [-26, 0, 26]) k.turn([[0, 3.6], [0.7, 3.6], [0.7, 2.4]], k.metal('#9a9da1', 0.3), { x: s * (S / 2), y: 36, z, ry: s * PI / 2 }, g, 0.2)
  }
  // rear battery plates
  k.box(74, 80, 34, 5, k.plastic('#141416', 0.6), { z: -S / 2 - 12 }, g)
  lensOn(k, 'canon-rf-24-105', g, { z: S / 2 + 7 })
}

/** ARRI's two bodies share a layout; the ALEXA 35 is bigger, with a side display */
function alexa(k: Kit, w: number, h: number, d: number, big: boolean, lens: string): void {
  const g = k.root
  const body = k.plastic(big ? '#5a5d61' : '#3a3c3f', 0.52, 0.5), dark = k.plastic('#1d1e20', 0.55, 0.4), mg = k.metal('#2a2b2e', 0.44)
  k.box(w * 0.86, h * 0.84, d * 0.8, 10, body, { z: -4 }, g)
  // front collar and lens mount
  k.box(w * 0.9, h * 0.8, d * 0.14, 14, dark, { z: d * 0.38 }, g)
  k.turn([[0, 54], [7, 54], [12, 47], [15, 47], [15, 36]], mg, { z: d * 0.44 }, g)
  k.turn([[10, 45], [19, 45], [19, 33], [14, 31]], k.metal('#bfc2c6', 0.22), { z: d * 0.44 }, g)
  for (const a of [0.8, 3.95]) k.box(24, 9, 6, 2.6, k.metal('#8f9296', 0.3), { x: Math.cos(a) * 52, y: Math.sin(a) * 52, z: d * 0.44 + 13, rz: a }, g)
  // operator's side: display and keys
  const s = k.group({ x: w * 0.43, ry: PI / 2 }, g)
  k.box(d * 0.62, h * 0.6, 5, 5, dark, { z: 1 }, s)
  k.screen(big ? 56 : 40, big ? 35 : 24, { x: d * 0.04, y: h * 0.1, z: 4.6 }, s)
  for (let i = 0; i < (big ? 6 : 4); i++) k.box(8, 5, 2, 1.4, k.rubber('#34363a'), { x: -d * 0.2 + i * (big ? 13 : 15), y: -h * 0.16, z: 4.4 }, s)
  k.dial(8.5, 4.5, 30, dark, mg, { x: -d * 0.23, y: h * 0.1, z: 3.6 }, s)
  k.knob(5.4, 2, k.paint('#c02a26'), { x: d * 0.26, y: -h * 0.16, z: 3.6 }, s)
  // other side: cooling, card door
  for (let i = 0; i < 11; i++) k.box(2, 2.6, d * 0.44, 1, k.matte(), { x: -w * 0.43, y: -h * 0.28 + i * h * 0.052, z: -d * 0.04 }, g)
  // cheese plate, blue-anodised pins, handle and finder
  k.box(w * 0.66, 9, d * 0.74, 2.5, mg, { y: h * 0.44, z: -4 }, g)
  for (let x = -1; x <= 1; x++) for (let z = -3; z <= 3; z++) {
    k.turn([[0, 4.4], [0.4, 4.4], [0.4, 3.4]], k.metal('#74777b', 0.35), { x: x * w * 0.2, y: h * 0.44 + 4.4, z: -4 + z * d * 0.095, rx: -PI / 2 }, g, 0.1)
    k.add(cap(3.3, 0.01, 0.2), k.matte(), { x: x * w * 0.2, y: h * 0.44 + 4.4, z: -4 + z * d * 0.095, rx: -PI / 2 }, g)
  }
  const top = h * 0.44 + 5
  for (const z of [-d * 0.26, d * 0.22]) k.rod([0, top, z], [0, top + 44, z], 8, 8, mg, g)
  k.rod([0, top + 48, -d * 0.4], [0, top + 48, d * 0.38], 11, 11, k.leather('#1a1b1c'), g)
  const f = k.group({ x: w * 0.52, y: h * 0.42, z: d * 0.1 }, g)
  k.rod([-w * 0.3, 14, 10], [2, 14, 10], 6, 6, mg, f)
  k.box(38, 40, 66, 8, dark, { y: 14, z: 2 }, f)
  k.rod([0, 14, -30], [0, 14, -76], 16, 17, dark, f)
  k.turn([[-2, 13], [0, 20], [14, 25], [16, 23], [16, 14]], k.rubber(), { y: 14, z: -74, ry: PI }, f)
  // battery and base with rods
  k.box(w * 0.72, h * 0.8, 40, 7, k.plastic('#222326', 0.6), { z: -d * 0.42 - 20 }, g)
  k.box(w * 0.8, 20, d * 0.8, 4, mg, { y: -h * 0.42 - 10, z: 0 }, g)
  for (const x of [-30, 30]) k.rod([x, -h * 0.42 - 12, -d * 0.4], [x, -h * 0.42 - 12, d * 0.44 + 120], 7.5, 7.5, k.metal('#33353a', 0.25), g)
  lensOn(k, lens, g, { z: d * 0.44 + 19 })
}

/** a 1960s news camera, seen from the crank side: twin film chambers and a lens turret */
function film16(k: Kit): void {
  // here x runs towards the front and z out of the door
  const g = k.group({ ry: -PI / 2 })
  const grey = k.paint('#6f7377'), pale = k.paint('#8a8e93'), skin = k.leather('#1c1d1f'), chrome = k.metal('#c9ccd0'), dark = k.metal('#1c1d20'), light = k.paint('#eceef1')
  k.slab(rect(-26, -78, 18, -68, 2), -16, 16, dark, 0.8, 0.8, {}, g)
  k.slab(outline([[-64, 58, 22], [54, 58, 16], [54, -72, 15], [-64, -72, 15]]), -32, 21, grey, 2, 1.4, {}, g)
  // one closed magazine: two film chambers on a neck that stands on the body
  k.slab(outline([[-62, 94, 2], [56, 94, 2], [40, 54, 2], [-46, 54, 2]]), -13, 13, grey, 0.8, 0.8, {}, g)
  for (const [cx, full] of [[-47, 0.55], [41, 0.92]]) {
    const c = k.group({ x: cx, y: 116 }, g)
    k.turn([[-15, 0.01], [-15, 43.5], [15, 43.5], [15, 0.01]], grey, {}, c, 1)
    // the wound film, seen through three windows in the cover
    k.knob(34, 0.3, k.matte(), { z: 15 }, c, 0.05)
    for (let r = 12; r < 12 + 21 * full; r += 3.4) k.add(new RingGeometry(r, r + 1.7, 72), k.rubber('#4a4d53'), { z: 15.4 }, c)
    const cover = new Shape()
    cover.absarc(0, 0, 41, 0, PI * 2, false)
    for (let i = 0; i < 3; i++) {
      const a = i * PI * 2 / 3 + 0.35, w = new Path()
      w.absarc(0, 0, 32, a - 0.78, a + 0.78, false)
      w.absarc(0, 0, 15, a + 0.62, a - 0.62, true)
      w.closePath()
      cover.holes.push(w)
    }
    k.slab(cover, 14.6, 17.4, grey, 0.4, 0.4, {}, c)
    k.turn([[17.2, 37], [17.8, 37], [17.8, 36.2], [17.2, 36.2]], chrome, {}, c, 0.1)
    for (let i = 0; i < 6; i++) k.screw({ x: Math.cos(i * PI / 3 + 0.2) * 39, y: Math.sin(i * PI / 3 + 0.2) * 39, z: 17.3 }, 1.2, c)
    k.knob(11, 3.4, chrome, { z: 17 }, c)
    k.dial(7, 6, 28, dark, dark, { z: 20.2 }, c)
  }
  // lens turret at the front
  const t = k.group({ x: 53, y: -8, ry: PI / 2 }, g)
  k.add(ribbed(0, 7, 37.4, 90, 0.6), chrome, {}, t)
  k.turn([[6.6, 37], [7.6, 36], [7.6, 0.01]], pale, {}, t)
  k.knob(6, 2, dark, { z: 7.4 }, t)
  k.screw({ z: 9.2 }, 2.6, t)
  for (const a of [0.52, 2.62, 4.71]) k.screw({ x: Math.cos(a) * 31, y: Math.sin(a) * 31, z: 7.5 }, 1.5, t)
  const tube = (x: number, y: number, q: number, len: number): void => {
    const u = k.group({ x, y, z: 7 }, t), n = len / 100
    k.turn([[0, 8.5 * q], [6, 8.5 * q], [6, 5]], chrome, {}, u)
    k.turn([[5.6, 6], [5.6, 11 * q], [6 + 82 * n, 11 * q], [6 + 82 * n, 6]], dark, {}, u)
    k.add(ribbed(6 + 4 * n, 6 + 34 * n, 11.4 * q, 40, 0.7), dark, {}, u)
    k.turn([[6 + 38 * n, 10.6 * q], [6 + 38 * n, 11.8 * q], [6 + 46 * n, 11.8 * q], [6 + 46 * n, 10.6 * q]], chrome, {}, u)
    k.add(ribbed(6 + 48 * n, 6 + 78 * n, 12 * q, 48, 0.6), chrome, {}, u)
    k.turn([[6 + 80 * n, 11 * q], [6 + 80 * n, 13 * q], [6 + len, 13 * q], [6 + len, 11.6 * q], [6 + 88 * n, 10 * q]], chrome, {}, u)
    glassStack(k, 10.4 * q, 6 + 92 * n, Math.max(14, 60 * n), '#ffb45e', 1.3 * q, { blades: 6, curve: 0.2, open: 1 }, u)
  }
  tube(-2, 21, 1, 46)
  tube(18, -16, 0.86, 22)
  tube(-18, -16, 0.86, 30)
  // the door and all that is mounted on it
  k.slab(outline([[-60, 54, 19], [50, 54, 13], [50, -68, 12], [-60, -68, 12]]), 18, 30, pale, 1.6, 1.4, {}, g)
  k.slab(rect(-53, -61, 43, 47, 8), 29, 31, skin, 0.5, 0.5, {}, g)
  k.box(24, 14, 3, 1.4, chrome, { x: -35.5, y: -7.5, z: 31 }, g)
  k.box(20.5, 10.5, 1, 0.4, dark, { x: -35.5, y: -7.5, z: 32.4 }, g)
  k.print('042', '#f0f1f3', 20, 10, 7.6, { x: -35.5, y: -7.7, z: 32.95 }, g)
  k.knob(13, 2.4, chrome, { x: -35.5, y: -38, z: 30.6 }, g)
  for (let i = 0; i < 24; i++) k.box(i % 4 === 0 ? 2.4 : 1.4, 0.45, 0.3, 0.1, k.matte(), { x: -35.5 + Math.cos(i * PI / 12) * 11.2, y: -38 + Math.sin(i * PI / 12) * 11.2, z: 33.05, rz: i * PI / 12 }, g)
  k.dial(8.6, 5, 34, dark, dark, { x: -35.5, y: -38, z: 32.8 }, g)
  k.box(1, 5, 0.4, 0.1, light, { x: -35.5, y: -33.6, z: 38.3 }, g)
  // the crank
  k.add(ribbed(30.4, 33, 23.6, 100, 0.4), chrome, { x: 12, y: -30 }, g)
  k.turn([[32.6, 23], [33.4, 23], [33.4, 20], [32.9, 19.4], [32.9, 0.01]], pale, { x: 12, y: -30 }, g, 0.2)
  k.knob(8.5, 7.4, chrome, { x: 12, y: -30, z: 32.8 }, g)
  const arm = k.group({ x: 12, y: -30, rz: 0.95 }, g)
  k.slab(outline([[-7, 6.4, 5.5], [8, 5.6, 4], [36, 4.4, 4], [41, 0, 3], [36, -4.4, 4], [8, -5.6, 4], [-7, -6.4, 5.5]]), 40, 44, chrome, 0.5, 0.5, {}, arm)
  k.screw({ z: 43.9 }, 2.6, arm)
  k.turn([[43.6, 3], [46, 3], [46, 5.4], [60, 6], [62.4, 4], [62.4, 0.01]], dark, { x: 36 }, arm, 0.8)
  // finder tube on two brackets
  const f = k.group({ x: -66, y: 35, z: 38, ry: PI / 2 }, g)
  k.turn([[0, 0.01], [0, 9], [8, 9.6], [8, 7]], k.rubber(), {}, f)
  k.turn([[7.6, 7.6], [12, 7.6], [12, 6.8], [92, 6.8], [92, 8], [96, 8]], chrome, {}, f)
  k.turn([[95.6, 7], [95.6, 8.8], [111, 8.8], [111, 7.6], [107, 6.8]], dark, {}, f)
  glassStack(k, 6.9, 107, 8, '#7a8cff', 0.8, { blades: 0, curve: 1, open: 1 }, f)
  for (const x of [-37.5, 16.5]) k.box(6, 9, 6, 1, chrome, { x, y: 32, z: 31.6 }, g)
}

/** an early-80s shoulder camcorder */
function tapeCam(k: Kit): void {
  const g = k.root
  const body = k.plastic('#2a2c2f', 0.6, 0.6), face = k.plastic('#4c4f53', 0.55, 0.5), chrome = k.metal('#a7aaae', 0.3)
  k.box(100, 128, 290, 9, body, { z: -70 }, g)
  k.box(103, 58, 180, 4, face, { y: 14, z: -110 }, g)
  // tape door with its window
  k.box(4, 92, 158, 4, face, { x: 51, y: 4, z: -114 }, g)
  k.box(2.6, 34, 92, 2, k.gloss('#101214'), { x: 53, y: 14, z: -114 }, g)
  for (const z of [-138, -90]) k.turn([[0, 13], [0.6, 13], [0.6, 6]], k.plastic('#d8d6cf'), { x: 54.2, y: 14, z, ry: PI / 2 }, g)
  for (let i = 0; i < 6; i++) k.box(15, 4, 10, 1.4, i === 5 ? k.paint('#b3201d') : k.plastic('#141517'), { x: 34, y: 65, z: -190 + i * 17 }, g)
  k.box(66, 86, 20, 8, face, { y: 6, z: 80 }, g)
  const L = 118, q = k.group({ y: 6, z: 88 }, g)
  k.turn([[0, 34], [20, 34], [24, 38], [44, 38]], body, {}, q)
  k.add(ribbed(44, 62, 38, 60, 1.2), k.rubber(), {}, q)
  k.turn([[62, 38], [92, 38]], body, {}, q)
  k.scale(66, 80, 38, ['8', '12', '20', '35', '48'], '#f3f3ef', undefined, 3, 2, q)
  // the square rubber hood, open at the front
  k.box(92, 78, 8, 4, body, { z: 92 }, q)
  for (const s of [-1, 1]) {
    k.box(5, 78, 40, 2.2, body, { x: s * 43.5, z: 110 }, q)
    k.box(92, 5, 40, 2.2, body, { y: s * 36.5, z: 110 }, q)
  }
  k.box(82, 68, 1.4, 0.6, k.matte('#0c0c0e'), { z: 96.4 }, q)
  glassStack(k, 31, L - 17, 60, '#8a7bff', 3, { blades: 6, curve: 0.2, open: 1 }, q)
  // finder tube, microphone, handle
  const f = k.group({ x: 66, y: 66, z: 42 }, g)
  k.rod([0, 0, 44], [0, 0, -70], 17, 17, body, f)
  k.turn([[-2, 14], [0, 20], [20, 27], [24, 25], [24, 14]], k.rubber(), { z: -70, ry: PI }, f)
  k.rod([-36, 2, 10], [-10, 0, 10], 7, 7, chrome, f)
  k.rod([0, 88, 118], [0, 88, 22], 10, 10, k.plastic('#141517', 0.9, 1.5), g)
  k.rod([0, 60, 46], [0, 80, 46], 6, 6, chrome, g)
  k.rod([0, 104, -170], [0, 104, 12], 11, 11, k.rubber('#1b1c1e'), g)
  for (const z of [-160, 0]) k.rod([0, 60, z], [0, 104, z], 8, 8, body, g)
  k.box(60, 10, 96, 5, k.rubber(), { y: -68, z: -96 }, g)
}

/** a 2/3-inch shoulder news camera with its servo zoom */
function engCam(k: Kit): void {
  const g = k.root
  const body = k.plastic('#3a3d42', 0.55, 0.5), dark = k.plastic('#1b1c1e', 0.55, 0.5), mg = k.metal('#2a2b2e', 0.44)
  k.box(104, 150, 196, 8, body, { z: -40 }, g)
  k.box(4, 118, 138, 5, dark, { x: 52, y: 2, z: -44 }, g)
  k.screen(66, 44, { x: 55.4, y: 26, z: -52, ry: PI / 2 }, g)
  for (let i = 0; i < 8; i++) k.box(2.4, 7, 9, 1.4, k.rubber('#5b5e63'), { x: 55, y: -14 - Math.floor(i / 4) * 14, z: -76 + (i % 4) * 16 }, g)
  k.dial(10, 7, 30, dark, mg, { x: 54, y: -50, z: 12, ry: PI / 2 }, g)
  k.box(92, 118, 18, 9, dark, { z: 62 }, g)
  k.turn([[0, 40], [9, 40], [9, 24]], k.metal('#bfc2c6', 0.24), { y: 8, z: 70 }, g)
  lensOn(k, 'canon-j14', g, { y: 8, z: 87 })
  k.rod([0, 118, -120], [0, 118, 66], 12, 12, k.rubber('#1b1c1e'), g)
  for (const z of [-108, 52]) k.box(22, 48, 20, 5, body, { y: 94, z }, g)
  const f = k.group({ x: 62, y: 104, z: 66 }, g)
  k.rod([-58, -6, 0], [0, -4, 0], 7, 7, mg, f)
  k.box(48, 42, 62, 8, dark, {}, f)
  k.rod([0, 0, -30], [0, 0, -84], 20, 18, dark, f)
  k.turn([[-2, 15], [0, 22], [18, 29], [22, 27], [22, 14]], k.rubber(), { z: -84, ry: PI }, f)
  k.rod([-58, 112, -40], [-58, 112, 128], 11, 11, k.plastic('#141517', 0.95, 2), g)
  k.rod([-46, 68, 40], [-58, 104, 40], 6, 6, mg, g)
  k.box(92, 116, 56, 7, dark, { y: 4, z: -166 }, g)
  k.box(76, 18, 118, 8, k.rubber(), { y: -82, z: -52 }, g)
}

/** lenses that are part of a camera: shown as the gimbal head or camera they sit in */
export function buildBuiltIn(k: Kit, lensId: string): boolean {
  if (lensId.startsWith('dji-mavic3')) mavicHead(k, k.root, 0, 0, 0)
  else if (lensId === 'dji-mini2-24') mini2Head(k, k.root, 0, 0, 0)
  else if (lensId === 'gopro-hero11-wide') gopro(k)
  else if (lensId === 'dji-osmo-action-wide') osmoAction(k)
  else return false
  return true
}

const LEGACY: Record<string, string> = { 'pro-drone': 'dji-mavic3-pro', 'cine-drone': 'dji-inspire3', 'fpv-action': 'gopro-hero11', cinewhoop: 'dji-osmo-action', 'heli-s35': 'red-komodo', 'heli-ff': 'arri-mini-lf', 'cinema-s35-43': 'arri-alexa35' }

/** where the picture is taken from: yaw and pitch in radians */
export const CAMERA_VIEW: Record<string, [number, number]> = {
  'sony-fx3': [-0.56, 0.26], 'canon-r5': [-0.52, 0.28], 'red-komodo': [0.75, 0.3], 'tape-composite': [0.72, 0.2], 'film-16-bw': [-1.07, 0.2],
  'dji-mavic3-pro': [0.62, 0.36], 'dji-inspire3': [0.62, 0.28], 'dji-mini2': [0.62, 0.36], 'gopro-hero11': [0.42, 0.22], 'dji-osmo-action': [0.42, 0.22],
}

export function buildCamera(k: Kit, body: CameraBody): void {
  switch (LEGACY[body.id] ?? body.id) {
    case 'dji-mavic3-pro': mavic3(k); break
    case 'dji-inspire3': inspire3(k); break
    case 'dji-mini2': mini2(k); break
    case 'gopro-hero11': gopro(k); break
    case 'dji-osmo-action': osmoAction(k); break
    case 'sony-fx3': fx3(k); break
    case 'canon-r5': r5(k); break
    case 'red-komodo': komodo(k); break
    case 'arri-mini-lf': alexa(k, 140, 143, 188, false, 'zeiss-mp-35'); break
    case 'arri-alexa35': alexa(k, 147, 152.5, 203, true, 'panavision-c40'); break
    case 'film-16-bw': film16(k); break
    case 'tape-composite': tapeCam(k); break
    case 'eng-interlaced': engCam(k); break
    default: komodo(k)
  }
}
