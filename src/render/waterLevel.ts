// The height of the mapped water, measured on the 3D tiles.
//
// OpenStreetMap's water ends with the downloaded street map, 3 km out. Past that a river showed its dark photo
// with a straight edge where the live water stopped (the Hudson behind Lower Manhattan). But water is flat and
// lies at a known height: so past the map, wide, flat, dark ground at that height counts as water
// (WaterMaskPass, engine water_at). A range, not one height: the tiles' water steps by a few metres from tile to
// tile (-31 to -36 m around New York's Upper Bay, -26 to -34 m on the East River). The wider steps still tell a
// bridge's deck from the water under it; past the map only a range under 6 m counts (half of it: y <= 3.3).
import { Matrix4, Vector3 } from 'three'
import type { Network } from '../sim/ground'
import { ecefToGeo } from '../lib/geo'
import { runtime } from '../state/runtime'
import { groundAlt } from './terrain'

const N = 24, R2 = 2 * 6371000
let of: Network | null = null, pts: [number, number][] = [], h: (number | null)[] = [], next = 0, frame = 0
let level: [number, number] | null = null
const v = new Vector3(), inv = new Matrix4()

/** even-odd, over the edges (x0, y0, x1, y1) of one kind of water */
function within(e: Float32Array | undefined, x: number, y: number): boolean {
  let c = false
  if (e != null) for (let i = 0; i < e.length; i += 4) {
    const y0 = e[i + 1], y1 = e[i + 3]
    if ((y0 > y) !== (y1 > y) && x < e[i] + ((y - y0) / (y1 - y0)) * (e[i + 2] - e[i])) c = !c
  }
  return c
}

/** Heights (m, in the street map's frame at its centre) of the water around as [middle, half the range], or null
 *  while unknown or too far apart (a river with a fall, a lake above it). One tile ray every few frames; exports
 *  keep the last value. */
export function waterLevel(net: Network | null, enuToWorld: Matrix4): [number, number] | null {
  if (net !== of) {
    of = net; pts = []; next = 0; level = null
    // (not the small still waters: ponds sit at any height)
    const w = net?.water
    if (w != null) for (let k = 0, s = 1; k < 500 && pts.length < N; k++) {
      s = (s * 48271) % 2147483647; const x = (s / 2147483647 - 0.5) * 5600
      s = (s * 48271) % 2147483647; const y = (s / 2147483647 - 0.5) * 5600
      if (within(w.sea, x, y) || within(w.harbour, x, y) || within(w.river, x, y)) pts.push([x, y])
    }
    h = pts.map(() => null)
  }
  if (net == null || pts.length < 8 || runtime.exportMode || runtime.tiles == null || frame++ % 4 !== 0) return level
  const k = next++ % pts.length, [x, y] = pts[k]
  const g = ecefToGeo(v.set(x, y, 0).applyMatrix4(enuToWorld)), alt = groundAlt(g.lon, g.lat)
  h[k] = null
  if (alt != null) {
    // the surface point back in the map's frame, without the earth's curve
    v.set(x, y, 0).applyMatrix4(enuToWorld)
    const up = v.clone().normalize()
    v.addScaledVector(up, alt - g.alt).applyMatrix4(inv.copy(enuToWorld).invert())
    h[k] = v.z + (x * x + y * y) / R2
  }
  const s = h.filter((a): a is number => a != null).sort((a, b) => a - b)
  if (s.length >= 8 && next >= pts.length) {
    // (bridges and boats stand above it)
    const q = (f: number): number => s[Math.round((s.length - 1) * f)]
    const lo = q(0.05), hi = q(0.85)
    level = hi - lo < 12 ? [(lo + hi) / 2, (hi - lo) / 2 + 0.3] : null
  }
  return level
}
