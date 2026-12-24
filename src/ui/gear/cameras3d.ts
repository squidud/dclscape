// 3D camera models, built from the makers' published dimensions (millimetres) and
// photos of the outside. Simplified, and without any maker's logo or lettering.
// Front along +Z, up along +Y; the operator's left is +X.

import type { Object3D } from 'three'

import type { CameraBody } from '../../lib/bodies'
import { getLens } from '../../lib/lenses'
import { buildLens } from './lenses3d'
import { Kit, blade, cap, glassStack, loft, ribbed } from './parts'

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
  glassStack(k, 6.2, 3.4, 6, '#62ff9c', 0.9, { blades: 0, curve: 1, open: 1 }, k.group({ y: -4, z: 8 }, h))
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
      k.turn([[-18, 17], [18, 17]], mg, { x: s * 184, y: 80, z: z * 0.95 }, g)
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
  glassStack(k, 10.4, 7, 11, '#8a7bff', 1.7, { blades: 0, curve: 1, open: 1 }, e)
  k.box(13, 2, 10, 2.6, k.plastic('#26282a', 0.5), { x: -18, y: 21.2 }, g)
  k.turn([[0, 3.8], [0.6, 3.8], [0.6, 2.9]], k.paint('#c4362f'), { x: -18, y: 22, rx: -PI / 2 }, g, 0.1)
  k.box(9, 1.6, 8, 2.2, k.plastic('#26282a', 0.5), { x: 2, y: 21.2 }, g)
  k.box(2, 26, 17, 2.4, k.plastic('#333538', 0.65), { x: 32.2, y: 0 }, g)
}

function fx3(k: Kit): void {
  const g = k.root, grey = '#4a4c4f'
  const body = k.plastic(grey, 0.58, 0.8), dark = k.plastic('#1b1c1e', 0.55, 0.5)
  k.box(122, 74, 42, 7, body, {}, g)
  k.add(loft([{ z: -16, w: 35, h: 71, n: 4 }, { z: 10, w: 34, h: 70, n: 3.6 }, { z: 32, w: 27, h: 66, x: -1, n: 3 }, { z: 41, w: 17, h: 58, x: -2, n: 2.6 }]), k.leather('#1c1d1f'), { x: -47, y: -2 }, g)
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
  const g = k.root
  const body = k.plastic('#17181a', 0.58, 0.9), skin = k.leather('#141416')
  // shoulders slope down from the finder hump
  k.add(loft([{ z: -22, w: 132, h: 70, n: 5 }, { z: -14, w: 136, h: 74, n: 5 }, { z: 14, w: 134, h: 74, n: 5 }, { z: 20, w: 128, h: 70, n: 5 }]), body, { y: -6 }, g)
  k.add(loft([{ z: -34, w: 36, h: 24, n: 4 }, { z: -20, w: 44, h: 32, n: 3.6 }, { z: 6, w: 50, h: 36, n: 3 }, { z: 25, w: 42, h: 26, y: -3, n: 2.8 }, { z: 31, w: 30, h: 14, y: -7, n: 2.6 }]), body, { x: 6, y: 33 }, g)
  k.add(loft([{ z: -10, w: 38, h: 66, n: 4 }, { z: 16, w: 37, h: 66, n: 3.6 }, { z: 38, w: 29, h: 62, x: -1, n: 3 }, { z: 48, w: 18, h: 54, x: -2, n: 2.6 }]), skin, { x: -50, y: -8 }, g)
  k.box(33, 50, 3, 3, skin, { x: 52, y: -12, z: 19.6 }, g)
  k.box(24, 2, 17, 1.4, k.gloss('#0c0d0c'), { x: -34, y: 32.4, z: -4 }, g)
  k.dial(9, 5, 34, body, k.metal('#26272a', 0.4), { x: -56, y: 30, z: -10, rx: -PI / 2 }, g)
  k.dial(7, 9, 30, body, body, { x: -50, y: 30, z: 20, ry: PI / 2, rx: 0 }, g)
  k.knob(5.4, 3, k.metal('#2b2c2f', 0.32), { x: -52, y: 29, z: 33, rx: -PI / 2 + 0.45 }, g)
  k.knob(3, 1.5, k.paint('#b3201d'), { x: -40, y: 31, z: 12, rx: -PI / 2 }, g)
  k.box(14, 3, 16, 1.5, body, { x: 54, y: 31, z: -4 }, g)
  k.box(20, 4, 20, 0.8, k.metal('#8d9095', 0.35), { x: 6, y: 51.4, z: -10 }, g)
  for (const s of [-1, 1]) k.turn([[-1, 5], [1, 5], [1, 3.2], [-1, 3.2], [-1, 5]], k.metal('#9b9ea2', 0.3), { x: s * 69, y: 22, z: 0, ry: PI / 2 }, g, 0.2)
  k.turn([[0, 35], [5, 35], [5, 27], [2, 26]], k.metal('#c1c4c8', 0.22), { x: 8, y: -6, z: 19 }, g)
  k.turn([[-2, 37], [2, 37], [2, 35]], body, { x: 8, y: -6, z: 19 }, g)
  k.knob(1.6, 0.5, k.paint('#c4242a'), { x: 8, y: 24.6, z: 24, ry: 0 }, g, 0.1)
  lensOn(k, 'canon-rf-24-105', g, { x: 8, y: -6, z: 24 })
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
  k.turn([[0, 20], [14, 25], [16, 23], [16, 14]], k.rubber(), { y: 14, z: -74, ry: PI }, f)
  // battery and base with rods
  k.box(w * 0.72, h * 0.8, 40, 7, k.plastic('#222326', 0.6), { z: -d * 0.42 - 20 }, g)
  k.box(w * 0.8, 20, d * 0.8, 4, mg, { y: -h * 0.42 - 10, z: 0 }, g)
  for (const x of [-30, 30]) k.rod([x, -h * 0.42 - 12, -d * 0.4], [x, -h * 0.42 - 12, d * 0.44 + 120], 7.5, 7.5, k.metal('#33353a', 0.25), g)
  lensOn(k, lens, g, { z: d * 0.44 + 19 })
}

/** a 1960s spring-wound news camera: lens turret and twin-reel magazine */
function film16(k: Kit): void {
  const g = k.root
  const grey = k.paint('#6b6f72', 0.45), skin = k.leather('#17181a'), chrome = k.metal('#c9ccd0', 0.2), dark = k.metal('#232427', 0.4)
  k.add(loft([{ z: -86, w: 74, h: 128, n: 4 }, { z: -78, w: 82, h: 138, n: 4.4 }, { z: 46, w: 82, h: 138, n: 4.4 }, { z: 54, w: 74, h: 128, n: 4 }]), grey, {}, g)
  k.box(85, 92, 104, 6, skin, { y: -8, z: -16 }, g)
  for (const [y, z, r] of [[122, -44, 62], [122, 44, 62]]) {
    k.turn([[-24, r - 3], [-22, r], [22, r], [24, r - 3], [24, 0.01]], grey, { y, z, ry: PI / 2 }, g, 2)
    k.turn([[24, r * 0.8], [25.4, r * 0.8], [25.4, r * 0.74]], chrome, { y, z, ry: PI / 2 }, g, 0.3)
    k.dial(9, 5, 24, dark, chrome, { x: 24, y, z, ry: PI / 2 }, g)
  }
  k.turn([[0, 48], [7, 48], [9, 45], [9, 0.01]], chrome, { y: 2, z: 54 }, g)
  lensOn(k, 'helios-44', g, { y: 26, z: 68 })
  const small = (a: number, len: number, r: number): void => {
    const q = k.group({ x: Math.cos(a) * 27, y: 2 + Math.sin(a) * 27, z: 63 }, g)
    k.turn([[0, r * 0.8], [len * 0.2, r * 0.8], [len * 0.2, r]], chrome, {}, q)
    k.add(ribbed(len * 0.2, len * 0.5, r, 30, 0.8), dark, {}, q)
    k.turn([[len * 0.5, r], [len, r * 1.05], [len, r * 0.8], [len * 0.9, r * 0.75]], chrome, {}, q)
    glassStack(k, r * 0.74, len * 0.92, len * 0.6, '#ffb45e', r * 0.12, { blades: 6, curve: 0.2, open: 1 }, q)
  }
  small(PI * 1.18, 30, 13)
  small(-PI * 0.18, 64, 14)
  k.rod([50, 40, -70], [50, 40, 52], 12, 12, dark, g)
  k.turn([[0, 14], [10, 18], [12, 16], [12, 9]], k.rubber(), { x: 50, y: 40, z: -70, ry: PI }, g)
  k.turn([[0, 10], [2, 26], [6, 26], [6, 8]], chrome, { x: -43, y: -20, z: -20, ry: -PI / 2 }, g)
  k.rod([-49, -20, -20], [-49, 14, 6], 4, 4, chrome, g)
  k.rod([-60, 14, 6], [-47, 14, 6], 6, 6, k.plastic('#1b1c1e'), g)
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
  k.turn([[0, 20], [20, 27], [24, 25], [24, 14]], k.rubber(), { z: -70, ry: PI }, f)
  k.rod([-36, 2, 10], [-10, 0, 10], 7, 7, chrome, f)
  k.rod([0, 88, 96], [0, 88, -8], 10, 10, k.plastic('#141517', 0.9, 1.5), g)
  k.rod([0, 64, 16], [0, 80, 16], 6, 6, chrome, g)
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
  k.turn([[0, 22], [18, 29], [22, 27], [22, 14]], k.rubber(), { z: -84, ry: PI }, f)
  k.rod([-58, 112, -40], [-58, 112, 128], 11, 11, k.plastic('#141517', 0.95, 2), g)
  k.rod([-46, 78, 40], [-58, 104, 40], 6, 6, mg, g)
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

/** view for the picture: yaw and pitch in radians, distance factor */
export const CAMERA_VIEW: Record<string, [number, number, number]> = {
  'sony-fx3': [-0.62, 0.24, 1], 'canon-r5': [-0.62, 0.26, 1], 'red-komodo': [0.75, 0.3, 1], 'tape-composite': [0.72, 0.2, 1],
  'dji-mavic3-pro': [0.62, 0.32, 0.92], 'dji-inspire3': [0.62, 0.26, 0.92], 'dji-mini2': [0.62, 0.32, 0.92], 'gopro-hero11': [0.5, 0.22, 1], 'dji-osmo-action': [0.5, 0.22, 1],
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
