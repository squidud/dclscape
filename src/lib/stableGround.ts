// Ground height for effects that sit on the terrain around the camera (sky
// traffic, ground fog, the rain volume). The camera's height-above-ground is a
// single ray that hits roofs, trees and gaps differently every frame, so
// anything placed at "camera altitude − AGL" jumped around constantly. Here
// each 700 m cell keeps the LOWEST confirmed reading: the street or the bare
// ground between buildings, fixed in the world. (Keeping the first reading
// instead left the fog on a rooftop for a whole cell whenever the first ray
// hit a roof: in a downtown shot the fog sat ~150 m too high, then sank as
// the camera reached a cell whose first reading was a street.)
//
// A ray through a gap in the tiles can read hundreds of metres too low (seen:
// −408 m under a downtown camera, street ≈ 113 m). So a reading sets or lowers
// a cell's ground by more than a few tens of metres only once four readings
// from camera positions at least 25 m apart agree on it (the street is the
// one height that recurs everywhere; roofs differ building to building). Until a cell has a
// confirmed ground, the last confirmed ground is used (at the very start,
// the cell's most-seen reading, the higher one on a tie: a roof is a safer
// guess than a gap).

const CELL = 700 // m
const M_PER_DEG = 111320
const DROP_FREE = 40 // m: lower readings within this are taken at once
const AGREE = 15 // m: readings this close are one cluster
const SPREAD = 25 // m: camera travel between readings that count (wider than most roofs)
const CONFIRM = 4
interface Cluster { v: number; n: number; x: number; y: number }
interface Cell { g: number | null; clusters: Cluster[] }
const cells = new Map<string, Cell>()
let lastGood: number | null = null

/**
 * Stable ground height (ellipsoidal m) under the camera, or null before any
 * sample. Pass the camera's geodetic position and its current AGL reading
 * (≤ 0 = no reading); `sample` = false freezes the cache (export).
 */
export function stableGround(lon: number, lat: number, camAlt: number, agl: number, sample = true): number | null {
  const cosRef = Math.cos(Math.floor(lat / 5) * 5 * Math.PI / 180 + 2.5 * Math.PI / 180)
  const x = lon * M_PER_DEG * cosRef, y = lat * M_PER_DEG
  const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`
  let c = cells.get(key)
  // only plausible readings (a ray through a tile gap, or a broken pose, can read kilometres)
  if (sample && agl > 0 && Number.isFinite(camAlt - agl) && camAlt - agl > -450 && camAlt - agl < 9000) {
    const r = camAlt - agl
    if (c == null) {
      c = { g: null, clusters: [] }
      cells.set(key, c)
      if (cells.size > 4096) cells.clear()
    }
    if (c.g != null && r >= c.g) {
      // a roof or a tree: the ground is lower
    } else if (c.g != null && c.g - r <= DROP_FREE) c.g = r
    else {
      let k = c.clusters.find(q => Math.abs(q.v - r) <= AGREE)
      if (k == null) {
        k = { v: r, n: 1, x, y }
        c.clusters.push(k)
        if (c.clusters.length > 6) c.clusters.splice(c.clusters.reduce((m, q, i, a) => (q.n < a[m].n ? i : m), 0), 1)
      } else if (Math.hypot(x - k.x, y - k.y) >= SPREAD) {
        k.n++; k.x = x; k.y = y; k.v = Math.min(k.v, r)
        const v = k.v
        if (k.n >= CONFIRM && (c.g == null || v < c.g)) { c.g = v; c.clusters = c.clusters.filter(q => q.v < v - AGREE) }
      }
    }
  }
  if (c?.g != null) lastGood = c.g
  if (lastGood != null || c == null || c.clusters.length === 0) return lastGood
  return c.clusters.reduce((b, q) => (q.n > b.n || (q.n === b.n && q.v > b.v) ? q : b)).v
}
