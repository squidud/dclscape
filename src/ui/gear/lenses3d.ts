// 3D lens models. Length and front diameter come from the real lens (LensSpec.size);
// the housing type sets the rings, gears, scales and mount. A lens stands on its
// mount at z = 0 and looks along +Z. Millimetres.

import { Shape, type Object3D } from 'three'

import type { LensHousing, LensSpec } from '../../lib/lenses'
import { Kit, cap, glassStack, irisGeometry, ribbed } from './parts'

type P2 = [number, number]
export interface LensBuild { length: number; radius: number }
export interface LensOptions { cutaway?: boolean; tstop?: number }

/** housing for lenses that name none: custom, generic and older ones */
export function housingOf(l: LensSpec): LensHousing {
  if (l.housing != null) return l.housing
  const zoom = l.focalMax > l.focalMin * 1.05
  if (l.tiltMax != null || l.shiftMax != null) return 'tiltshift'
  if (l.maker === 'Aerial') return l.kind === 'fisheye' ? 'action' : 'gimbal'
  if (l.kind === 'fisheye') return 'action'
  if (l.kind === 'anamorphic') return zoom ? 'cinezoom' : 'cine'
  if (zoom) return l.focalMax >= 180 ? 'cinezoom' : (l.coverage ?? 40) < 14 ? 'broadcast' : 'photo'
  return l.barrel === 'silver' || l.barrel === 'bronze' ? 'm42' : (l.coverage ?? 40) < 10 ? 'drone' : 'cine'
}

export function lensSize(l: LensSpec): [number, number] {
  if (l.size != null) return l.size
  const f = Math.sqrt(l.focalMin * l.focalMax), zoom = l.focalMax > l.focalMin * 1.05
  const pupil = l.focalMax / l.tStopMin
  switch (housingOf(l)) {
    case 'drone': return [16, 17]
    case 'action': return [14, 22]
    case 'gimbal': return [44 + (zoom ? 50 : 0) + f * 0.2, Math.max(56, pupil * 1.3)]
    case 'cinezoom': return [Math.min(460, 200 + l.focalMax * 0.7), Math.min(170, Math.max(110, pupil * 1.35))]
    case 'm42': return [38 + f * 0.35, Math.max(56, pupil * 1.25)]
    case 'broadcast': return [170, 88]
    case 'photo': return [70 + l.focalMax * 0.5, Math.max(72, pupil * 1.3)]
    default: return [Math.min(260, 95 + f * 0.45 + (l.kind === 'anamorphic' ? 45 : 0)), Math.min(150, Math.max(95, pupil * 1.3))]
  }
}

const fmt = (v: number): string => v >= 10 ? String(Math.round(v)) : String(Math.round(v * 100) / 100).replace(/^0/, '')
function distances(l: LensSpec): string[] {
  const all = [0.25, 0.3, 0.35, 0.4, 0.5, 0.6, 0.7, 0.8, 1, 1.2, 1.5, 2, 3, 5, 10, 20].filter(v => v >= l.minFocus * 0.98)
  const n = 7, out = all.length <= n ? all : Array.from({ length: n }, (_, i) => all[Math.round(i * (all.length - 1) / (n - 1))])
  return [...out.map(fmt), '∞']
}
function stops(l: LensSpec): string[] {
  const s = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16, 22].filter(v => v > l.tStopMin * 1.05 && v <= l.tStopMax * 1.02)
  return [fmt(l.tStopMin), ...s.map(fmt)]
}
function focals(l: LensSpec): string[] {
  const all = [8.5, 12, 15, 24, 25, 35, 50, 70, 85, 105, 120, 135, 200, 290, 300, 400, 550].filter(v => v > l.focalMin * 1.12 && v < l.focalMax * 0.92)
  return [fmt(l.focalMin), ...all.map(fmt), fmt(l.focalMax)]
}

/** gear ring for a follow focus: 0.8 module, the film standard */
const gear = (k: Kit, z0: number, z1: number, r: number, m = k.plastic('#1a1b1d', 0.5, 0.2), parent?: Object3D): void => {
  k.add(ribbed(z0, z1, r - 1.6, Math.round(2 * Math.PI * r / 2.513), 1.6, 0.42, 0.24), m, {}, parent)
}

export function buildLens(k: Kit, l: LensSpec, parent: Object3D = k.root, o: LensOptions = {}): LensBuild {
  const h = housingOf(l)
  const [L, D] = lensSize(l)
  const R = D / 2
  const zoom = l.focalMax > l.focalMin * 1.05
  const g = k.group({}, parent)
  const open = Math.max(0.1, Math.min(1, l.tStopMin / (o.tstop ?? l.tStopMin)))
  const iris = { blades: l.irisBlades, curve: l.bladeCurvature, open }
  const body = l.barrel === 'silver' ? k.metal('#c4c7cb', 0.3) : l.barrel === 'white' ? k.paint('#e6e5df', 0.4) : l.barrel === 'bronze' ? k.metal('#8a6238', 0.36) : k.metal('#1c1d20', 0.46)
  const satin = k.plastic('#18191b', 0.48, 0.25)
  const steel = k.metal('#b9bcc0', 0.24)
  const T = (p: P2[], m = body, b = 0.6): void => { k.turn(p, m, {}, g, b) }
  const wall = (z0: number, z1: number, r: number, m = body): void => T([[z0, r - 4], [z0, r], [z1, r], [z1, r - 4]], m)
  // the tube the rings sit on, so that no gap shows between them
  const core = (z0: number, z1: number, r: number, m = body): void => { k.turn([[z0, r], [z1, r]], m, {}, g, 0) }
  const line = (z: number, r: number, c: string, w = 1.6): void => T([[z, r - 1], [z, r + 0.25], [z + w, r + 0.25], [z + w, r - 1]], k.paint(c, 0.25), 0.2)
  // a real coating sits on clear glass: blend towards neutral
  const coat = l.coatingColor
  const front = (r: number, z: number, depth: number, sag: number): void => {
    if (o.cutaway === true) elements(k, l, g, L, r, z, iris)
    else glassStack(k, r, z, depth, coat, sag, iris, g, l.kind === 'anamorphic' ? 1.35 : 1)
  }
  const plMount = (rBarrel: number, z: number): void => {
    // steel PL throat with its four lugs, then the shoulder to the barrel
    T([[-16, 24], [-16, 27], [0, 27]], steel, 0.8)
    k.turn([[-15.8, 26], [-15.8, 16]], k.matte(), {}, g, 0)
    k.add(cap(20, 5, -14), k.glass(coat, 0.8), {}, g)
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4
      k.box(20, 5.5, 2.6, 0.6, steel, { x: Math.cos(a) * 28.6, y: Math.sin(a) * 28.6, z: -1.3, rz: a + Math.PI / 2 }, g)
    }
    T([[0, 27], [0, 33], [2.4, 33], [2.4, rBarrel * 0.78], [z, rBarrel * 0.86]], body, 0.8)
  }
  switch (h) {
    case 'drone': {
      const r = R
      T([[0, r * 0.98], [L * 0.7, r * 0.98], [L * 0.72, r], [L, r], [L, r * 0.8], [L * 0.86, r * 0.74]], k.metal('#26282b', 0.35), 0.4)
      line(L * 0.55, r * 0.98, l.accent, 0.7)
      front(r * 0.72, L * 0.9, L * 0.75, r * 0.12)
      break
    }
    case 'action': {
      k.box(D * 1.25, D * 1.25, L * 0.62, 3.2, k.plastic('#26282b', 0.6), { z: L * 0.31 }, g)
      k.box(D * 1.16, D * 1.16, 1.4, 2.6, k.gloss('#08080a'), { z: L * 0.62 + 0.4 }, g)
      T([[L * 0.62, R * 0.86], [L * 0.8, R * 0.86], [L * 0.8, R * 0.72]], k.metal('#3a3c40', 0.3), 0.3)
      front(R * 0.72, L * 0.95, L * 0.7, R * 0.3)
      break
    }
    case 'gimbal': {
      T([[0, R * 0.78], [0, R * 0.92], [3, R * 0.92]], steel, 0.4)
      k.add(cap(R * 0.6, 3, 0.5), k.glass(coat, 0.7), {}, g)
      wall(3, L * 0.3, R * 0.96)
      k.add(ribbed(L * 0.3, L * 0.62, R - 1, 72, 1), satin, {}, g)
      line(L * 0.66, R * 0.97, l.accent, 0.9)
      T([[L * 0.62, R * 0.96], [L * 0.9, R * 0.96], [L, R], [L, R * 0.88], [L * 0.86, R * 0.7]])
      front(R * 0.72, L * 0.88, L * 0.55, R * 0.12)
      break
    }
    case 'cine': {
      const rb = Math.min(R * 0.94, Math.max(40, R * 0.8)), s = l.accent
      plMount(rb, L * 0.12)
      core(L * 0.1, L * 0.8, rb - 2)
      // iris: scale then gear
      wall(L * 0.12, L * 0.25, rb * 0.97)
      k.scale(L * 0.145, L * 0.225, rb * 0.97, stops(l), '#f3f3ef', undefined, 2, 3, g)
      gear(k, L * 0.25, L * 0.25 + Math.max(8, L * 0.075), rb + 1.2, undefined, g)
      line(L * 0.352, rb, s, 1.4)
      wall(L * 0.35, L * 0.6, rb)
      k.scale(L * 0.39, L * 0.57, rb, distances(l), '#f3f3ef', '#f0c53a', 2, 5, g)
      gear(k, L * 0.6, L * 0.6 + Math.max(9, L * 0.09), rb + 1.6, undefined, g)
      T([[L * 0.695, rb - 4], [L * 0.695, rb], [L * 0.76, rb], [L * 0.82, R * 0.985], [L * 0.87, R * 0.985], [L * 0.87, R * 0.97], [L * 0.885, R * 0.97], [L * 0.885, R], [L, R], [L, R * 0.93], [L * 0.95, R * 0.9], [L * 0.92, R * 0.8]])
      for (const a of [0.4, 2.5, 4.6]) k.screw({ x: Math.cos(a) * rb * 0.7, y: Math.sin(a) * rb * 0.7, z: 2.2 }, 1.4, g)
      if (l.kind === 'anamorphic') {
        // the front group's rectangular mask is what gives a scope lens its look
        line(L * 0.79, R * 0.96, l.streakColor, 2)
        front(R * 0.8, L * 0.945, L * 0.4, R * 0.1)
        const bar = new Shape()
        bar.absarc(0, 0, R * 0.86, 0.8, Math.PI - 0.8, false)
        bar.closePath()
        for (const s of [0, Math.PI]) k.slab(bar, L * 0.95, L * 0.95 + 2, k.matte(), 0, 0, { rz: s }, g)
      } else front(R * 0.82, L * 0.945, L * 0.4, R * 0.13)
      break
    }
    case 'cinezoom': {
      const rb = Math.max(48, R * 0.74)
      plMount(rb * 0.8, L * 0.06)
      core(L * 0.1, L * 0.24, rb * 0.92 - 2)
      core(L * 0.2, L * 0.5, rb - 2)
      core(L * 0.6, L * 0.82, R * 0.86 - 2)
      T([[L * 0.06, rb * 0.7], [L * 0.1, rb * 0.92], [L * 0.2, rb * 0.92]])
      k.scale(L * 0.12, L * 0.155, rb * 0.92, stops(l), '#f3f3ef', undefined, 2, 3, g)
      gear(k, L * 0.17, L * 0.2, rb * 0.92 + 2, undefined, g)
      wall(L * 0.2, L * 0.46, rb)
      k.scale(L * 0.25, L * 0.32, rb, focals(l), '#f3f3ef', undefined, 2, 4, g)
      gear(k, L * 0.35, L * 0.385, rb + 2.4, undefined, g)
      line(L * 0.43, rb, l.accent, 2)
      T([[L * 0.46, rb - 4], [L * 0.46, rb], [L * 0.6, R * 0.86], [L * 0.72, R * 0.86], [L * 0.72, R * 0.86 - 4]])
      k.scale(L * 0.625, L * 0.7, R * 0.86, distances(l), '#f3f3ef', '#f0c53a', 2, 5, g)
      gear(k, L * 0.72, L * 0.755, R * 0.86 + 2.4, undefined, g)
      T([[L * 0.755, R * 0.86 - 4], [L * 0.755, R * 0.86], [L * 0.8, R * 0.88], [L * 0.86, R], [L, R], [L, R * 0.94], [L * 0.965, R * 0.9], [L * 0.94, R * 0.82]])
      // the foot that carries it on the rods
      k.box(26, R * 0.34, 34, 3, k.metal('#2a2b2e', 0.4), { y: -rb - R * 0.12, z: L * 0.42 }, g)
      k.box(44, 7, 42, 2, k.metal('#2a2b2e', 0.4), { y: -rb - R * 0.3, z: L * 0.42 }, g)
      if (/fuji/i.test(l.maker)) {
        // servo drive on the operator's side
        k.box(30, 78, 118, 11, satin, { x: -rb - 15, y: -4, z: L * 0.27 }, g)
        k.box(24, 13, 40, 6, k.rubber(), { x: -rb - 17, y: 38, z: L * 0.27 }, g)
        k.knob(4.2, 2.4, k.paint('#b3201d'), { x: -rb - 30, y: 12, z: L * 0.33, ry: -Math.PI / 2 }, g)
      }
      front(R * 0.84, L * 0.955, L * 0.2, R * 0.11)
      break
    }
    case 'photo': {
      const rm = Math.min(R * 0.86, 33)
      T([[-3, rm - 6], [-3, rm - 3], [0, rm - 3], [0, rm], [2.6, rm]], steel, 0.4)
      k.turn([[-2.9, rm - 6], [-2, rm * 0.55]], k.matte(), {}, g, 0)
      k.add(cap(rm * 0.55, 3, -3), k.glass(coat, 0.8), {}, g)
      const rb = R * 0.93
      T([[2.6, rm], [L * 0.09, rb], [L * 0.24, rb], [L * 0.24, rb - 4]], satin)
      k.box(9, 20, 17, 2, k.gloss('#0e0e10'), { x: rb * 0.985 - 3.6, y: 0, z: L * 0.165 }, g)
      for (const y of [-4.5, 4.5]) k.box(2, 4, 7, 0.8, k.metal('#8d9095', 0.4), { x: rb + 1.1, y, z: L * 0.165 }, g)
      core(L * 0.2, L * 0.84, rb - 2, satin)
      if (zoom) {
        k.add(ribbed(L * 0.25, L * 0.45, rb - 0.2, 74, 1.1, 0.62), k.rubber(), {}, g)
        wall(L * 0.45, L * 0.6, rb, satin)
        k.scale(L * 0.48, L * 0.555, rb, focals(l), '#eeeeea', undefined, 3, 1, g)
      } else wall(L * 0.24, L * 0.6, rb, satin)
      k.add(ribbed(L * 0.61, L * 0.78, rb + 0.2, 96, 0.8, 0.5), k.rubber(), {}, g)
      T([[L * 0.78, rb - 4], [L * 0.78, rb], [L * 0.86, R * 0.985], [L * 0.96, R], [L, R], [L, R * 0.93], [L * 0.965, R * 0.9], [L * 0.93, R * 0.78]], satin)
      if (/sony/i.test(l.maker)) k.knob(2.4, 0.5, k.paint(l.accent), { x: rb * 0.99, y: 0, z: L * 0.52, ry: Math.PI / 2 }, g, 0.2)
      else line(L * 0.93, R, l.accent, 1.6)
      front(R * 0.8, L * 0.945, L * 0.5, R * (l.focalMin < 30 ? 0.2 : 0.1))
      break
    }
    case 'tiltshift': {
      const rm = 33
      T([[-3, rm - 6], [-3, rm - 3], [0, rm - 3], [0, rm], [3, rm]], steel, 0.4)
      k.add(cap(rm * 0.6, 3, -2), k.glass(coat, 0.8), {}, g)
      T([[3, rm], [5, R * 0.86], [L * 0.17, R * 0.86]], satin)
      // the two sliding plates: shift, then tilt, with their locking knobs
      const p = k.group({ z: L * 0.17 }, g)
      k.box(R * 1.72, R * 1.62, L * 0.1, 7, satin, { z: L * 0.05 }, p)
      k.box(R * 1.5, R * 1.72, L * 0.085, 7, k.metal('#232427', 0.4), { z: L * 0.14, y: 4 }, p)
      for (const [x, y, z, a] of [[R * 0.86, 0, L * 0.05, 0], [-R * 0.86, 0, L * 0.05, Math.PI], [0, R * 0.92, L * 0.14, Math.PI / 2], [0, -R * 0.78, L * 0.14, -Math.PI / 2]]) {
        const q = k.group({ x, y, z, rz: a }, p)
        const kn = k.group({ ry: Math.PI / 2 }, q)
        k.dial(5.4, 6.5, 22, k.plastic('#151517'), k.metal('#3a3b3f', 0.3), {}, kn)
      }
      const t = k.group({ z: L * 0.37, y: 3, rx: -(l.tiltMax ?? 0) * 0.45 * Math.PI / 180 }, g)
      const M = L * 0.63
      k.turn([[-M * 0.12, R * 0.7], [0, R * 0.74], [M * 0.12, R * 0.84], [M * 0.3, R * 0.84]], satin, {}, t)
      k.turn([[M * 0.2, R * 0.838], [M * 0.68, R * 0.838]], satin, {}, t, 0)
      k.add(ribbed(M * 0.3, M * 0.6, R * 0.86, 70, 1.1, 0.6), k.rubber(), {}, t)
      k.scale(M * 0.14, M * 0.27, R * 0.84, distances(l), '#eeeeea', undefined, 2, 1, t)
      k.turn([[M * 0.6, R * 0.86], [M * 0.72, R * 0.97], [M * 0.84, R * 0.97]], satin, {}, t)
      k.turn([[M * 0.84, R * 0.96], [M * 0.84, R * 0.99], [M * 0.865, R * 0.99], [M * 0.865, R * 0.96]], k.paint(l.accent), {}, t, 0.2)
      k.turn([[M * 0.865, R * 0.97], [M, R], [M, R * 0.93], [M * 0.86, R * 0.8]], satin, {}, t)
      if (o.cutaway === true) elements(k, l, t, M, R * 0.8, M * 0.95, iris)
      else glassStack(k, R * 0.82, M * 0.96, M * 0.75, coat, R * (l.focalMin < 22 ? 0.42 : 0.12), iris, t)
      break
    }
    case 'm42': {
      const chrome = l.barrel === 'silver' ? k.metal('#cfd1d4', 0.22) : body, dark = k.metal('#1b1c1e', 0.4)
      T([[-5, 17], [-5, 20.6], [0, 20.6]], chrome, 0.4)
      for (let i = 0; i < 5; i++) T([[-4.6 + i * 0.9, 20.4], [-4.2 + i * 0.9, 21.1], [-3.8 + i * 0.9, 20.4]], chrome, 0)
      k.add(cap(15, 3, -4), k.glass(coat, 0.8), {}, g)
      T([[0, 20.6], [0, R * 0.92], [L * 0.16, R * 0.92], [L * 0.16, R * 0.82]], chrome)
      k.scale(L * 0.03, L * 0.14, R * 0.92, ['16', '8', '4', '2', '|', '2', '4', '8', '16'], '#1a1a1a', undefined, 1, 1, g)
      core(L * 0.12, L * 0.88, R * 0.84, dark)
      // the deep-scalloped focus ring
      k.add(ribbed(L * 0.17, L * 0.4, R * 0.96, 22, 1.9, 0.6, 0.12), chrome, {}, g)
      wall(L * 0.4, L * 0.56, R * 0.95, dark)
      k.scale(L * 0.415, L * 0.545, R * 0.95, zoom ? focals(l) : distances(l), '#f3f3ef', undefined, 1, 2, g)
      if (zoom) {
        k.add(ribbed(L * 0.57, L * 0.68, R * 0.9, 40, 1.4, 0.55), dark, {}, g)
        k.rod([0, R * 0.9, L * 0.62], [0, R * 0.9 + 26, L * 0.62], 2.4, 3.4, dark, g)
        T([[L * 0.68, R * 0.88], [L * 0.8, R * 0.88]], chrome)
      } else T([[L * 0.56, R * 0.9], [L * 0.62, R * 0.86], [L * 0.72, R * 0.86]], chrome)
      k.add(ribbed(L * (zoom ? 0.8 : 0.72), L * 0.86, R * 0.88, 48, 0.9, 0.5), dark, {}, g)
      T([[L * 0.86, R * 0.9], [L * 0.9, R * 0.95], [L, R * 0.95], [L, R * 0.88], [L * 0.94, R * 0.82], [L * 0.9, R * 0.62]], chrome)
      front(R * 0.66, L * 0.93, L * 0.55, R * 0.16)
      break
    }
    case 'broadcast': {
      const rb = R * 0.72
      T([[-8, 20], [-8, 22], [0, 22], [0, 30], [6, 30], [10, rb]], steel, 0.6)
      wall(10, L * 0.28, rb)
      k.scale(L * 0.13, L * 0.2, rb, stops(l), '#f3f3ef', undefined, 2, 2, g)
      gear(k, L * 0.22, L * 0.28, rb + 2, undefined, g)
      wall(L * 0.28, L * 0.5, rb)
      k.scale(L * 0.31, L * 0.39, rb, focals(l), '#f3f3ef', undefined, 2, 3, g)
      gear(k, L * 0.42, L * 0.48, rb + 2, undefined, g)
      T([[L * 0.5, rb], [L * 0.56, R * 0.9], [L * 0.64, R * 0.9]])
      k.add(ribbed(L * 0.64, L * 0.76, R * 0.9, 60, 1.2, 0.55), k.rubber(), {}, g)
      T([[L * 0.76, R * 0.9], [L * 0.82, R], [L, R], [L, R * 0.92], [L * 0.93, R * 0.8]])
      line(L * 0.8, R * 0.965, l.accent, 1.6)
      // servo grip with the zoom rocker
      k.box(38, 92, 104, 15, satin, { x: -rb - 17, y: -8, z: L * 0.3 }, g)
      k.box(20, 9, 40, 4, k.rubber('#1b1b1d'), { x: -rb - 19, y: 39, z: L * 0.3, rx: 0.12 }, g)
      k.knob(5.2, 2.6, k.paint('#b3201d'), { x: -rb - 36, y: 16, z: L * 0.42, ry: -Math.PI / 2 }, g)
      front(R * 0.82, L * 0.945, L * 0.35, R * 0.14)
      break
    }
  }
  return { length: L, radius: R }
}

/** the glass inside, for the cutaway view */
function elements(k: Kit, l: LensSpec, g: Object3D, L: number, rFront: number, zFront: number, iris: { blades: number; curve: number; open: number }): void {
  const zoom = l.focalMax > l.focalMin * 1.05, ana = l.kind === 'anamorphic'
  const n = Math.round(Math.min(18, 7 + (zoom ? 7 : 0) + (ana ? 4 : 0)))
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n
    const z = L * 0.06 + u * (zFront - L * 0.08)
    const waist = 0.52 + 0.48 * Math.pow(Math.abs(u - 0.42) / 0.58, 1.3)
    const r = rFront * Math.min(1, waist)
    const th = r * (0.1 + 0.05 * ((i * 13) % 5) / 5), convex = (i * 7) % 3 !== 0
    const q = k.group({}, g)
    if (ana && u > 0.55) q.scale.set(1, 0.62, 1)
    k.add(cap(r, convex ? th : -th * 0.5, z), k.glass(l.coatingColor, 1.4), {}, q)
    const back = k.add(cap(r, convex ? th * 0.7 : th * 1.1, -z), k.glass(l.coatingColor, 1.1), {}, q)
    back.rotation.y = Math.PI
    k.turn([[z - th * 0.7, r], [z + 0.2, r], [z + 0.2, r + 1.2], [z - th * 0.7, r + 1.2]], k.matte('#141416'), {}, q, 0)
  }
  k.add(irisGeometry(rFront * 0.72, rFront * 0.5 * iris.open, iris.blades, iris.curve), k.metal('#4a4c52', 0.35), { z: L * 0.42 }, g)
}
