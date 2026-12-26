// What of the traffic can be in the picture. Everything else is not placed, drawn or handed to the render engine:
// over a city that is five cars of six.
import { Box3, Frustum, Sphere, type Matrix4 } from 'three'
import type { Path } from '../sim/ground'

const view = new Frustum(), ball = new Sphere(), box = new Box3()

/** the picture, from the traffic's own metres to clip space */
export const setPicture = (toClip: Matrix4): void => { view.setFromProjectionMatrix(toClip) }

/** Whether a vehicle at p, its shadow or its light can be in it (`reach`: how far they go, m; `dist` from the camera: room for lens blur). */
export function shows(p: { x: number; y: number; z: number }, reach: number, dist: number): boolean {
  ball.center.set(p.x, p.y, p.z)
  ball.radius = reach + 0.1 * dist
  return view.intersectsSphere(ball)
}

/** Whether anything of a road's cars can be in it, seen from (x, y, z): they turn, throw shadows and shine a little past its ends. */
export function roadShows(r: Path, x: number, y: number, z: number): boolean {
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < r.h.length; i++) { const h = r.h[i]; if (h < lo) lo = h; if (h > hi) hi = h }
  if (!(hi >= lo)) return true
  const far = Math.hypot(Math.max(r.maxX - x, x - r.minX), Math.max(r.maxY - y, y - r.minY), Math.max(hi - z, z - lo))
  box.min.set(r.minX, r.minY, lo); box.max.set(r.maxX, r.maxY, hi)
  return view.intersectsBox(box.expandByScalar(100 + 0.1 * far))
}
