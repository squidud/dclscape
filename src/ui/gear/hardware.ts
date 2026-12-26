// Small parts that many cameras share: sides to build on, buttons, sockets, threads, vents.

import { Path, type Object3D, type Shape } from 'three'

import { getLens } from '../../lib/lenses'
import { buildLens } from './lenses3d'
import { Kit, cap, rect, ribbed } from './parts'

const PI = Math.PI

export const lensOn = (k: Kit, id: string, parent: Object3D, p: { x?: number; y?: number; z?: number }): number => buildLens(k, getLens(id, []), k.group(p, parent)).length

/** The sides of a camera whose front plane is at z: x runs backwards from it on the left side,
 *  towards it on the right one (so x is minus the distance), y upwards, z out of the side.
 *  On top and below, x runs to the operator's left or right and y backwards. */
export const leftSide = (k: Kit, x: number, z: number, parent: Object3D, lean = 0): Object3D => k.group({ x, z, ry: PI / 2 - lean }, parent)
export const rightSide = (k: Kit, x: number, z: number, parent: Object3D, lean = 0): Object3D => k.group({ x: -x, z, ry: -PI / 2 + lean }, parent)
export const topSide = (k: Kit, y: number, z: number, parent: Object3D): Object3D => k.group({ y, z, rx: -PI / 2 }, parent)
/** x runs to the operator's right */
export const backSide = (k: Kit, z: number, parent: Object3D): Object3D => k.group({ z, ry: PI }, parent)

/** cuts openings into an outline */
export function cut(s: Shape, holes: Shape[]): Shape {
  for (const h of holes) s.holes.push(new Path(h.getPoints(5)))
  return s
}
/** a rounded rectangle around its middle */
export const plate = (x: number, y: number, w: number, h: number, r = Math.min(w, h) / 2): Shape => rect(x - w / 2, y - h / 2, x + w / 2, y + h / 2, r)

/** a cover with openings over a dark hollow */
export function vent(k: Kit, s: Shape, holes: Shape[], x: number, y: number, w: number, h: number, thick: number, m: ReturnType<Kit['plastic']>, parent: Object3D): void {
  k.slab(cut(s, holes), 0, thick, m, 0, 0, {}, parent)
  k.box(w, h, 0.4, 0.1, k.matte(), { x, y, z: 0.1 }, parent)
}

/** a raised pill-shaped button */
export const key = (k: Kit, x: number, y: number, w: number, h: number, parent: Object3D, m = k.rubber('#3a3d42'), high = 1.4): void => {
  k.slab(plate(x, y, w + 1.6, h + 1.6), 0, 0.4, k.matte(), 0.1, 0.1, {}, parent)
  k.slab(plate(x, y, w, h), 0, high, m, 0.3, 0.3, {}, parent)
}
/** a round button in a ring */
export const press = (k: Kit, x: number, y: number, r: number, parent: Object3D, m = k.rubber('#3a3d42')): void => {
  k.turn([[0, r * 1.25], [0.8, r * 1.25], [0.8, r]], k.metal('#6d7075'), { x, y }, parent, 0.1)
  k.knob(r, 1.5, m, { x, y }, parent, 0.2)
}
/** a threaded hole */
export const thread = (k: Kit, x: number, y: number, r: number, parent: Object3D, z = 0): void => {
  k.turn([[0, r * 1.45], [0.5, r * 1.45], [0.5, r]], k.metal('#8f9297'), { x, y, z }, parent, 0.1)
  k.add(cap(r, 0.01, 0.2), k.matte(), { x, y, z }, parent)
}
/** a round multi-pin socket with its ribbed collar */
export const socket = (k: Kit, x: number, y: number, r: number, parent: Object3D, z = 0, pins = 5): void => {
  const g = k.group({ x, y, z }, parent)
  k.turn([[0, r * 1.22], [1, r * 1.22], [1, r * 0.8]], k.metal('#4a4d52'), {}, g, 0.1)
  k.add(ribbed(1, 3.4, r, 24, 0.35), k.metal('#33363a'), {}, g)
  k.turn([[3.3, r], [3.8, r * 0.95], [3.8, r * 0.72], [1.2, r * 0.7]], k.metal('#8f9297'), {}, g, 0.1)
  k.add(cap(r * 0.72, 0.01, 1.6), k.matte(), {}, g)
  for (let i = 0; i < pins; i++) k.knob(r * 0.09, 0.8, k.metal('#c9ccd0'), { x: Math.cos(i * 2 * PI / pins) * r * 0.4, y: Math.sin(i * 2 * PI / pins) * r * 0.4, z: 1.6 }, g, 0)
}
/** a BNC video socket */
export const bnc = (k: Kit, x: number, y: number, parent: Object3D, z = 0, r = 4.9): void => {
  const g = k.group({ x, y, z }, parent), steel = k.metal('#c4c7cb')
  k.turn([[0, r * 1.5], [1.6, r * 1.5], [1.6, r]], k.metal('#6d7075'), {}, g, 0.1)
  k.turn([[1.5, r], [12, r], [12, r * 0.78], [6, r * 0.76]], steel, {}, g, 0.1)
  k.add(cap(r * 0.77, 0.01, 7), k.matte(), {}, g)
  k.knob(r * 0.16, 3, steel, { z: 7 }, g, 0)
  for (const s of [-1, 1]) k.rod([0, s * r * 0.9, 9], [0, s * r * 1.35, 9], 0.9, 0.9, steel, g)
}
