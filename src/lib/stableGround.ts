// Ground height for effects that sit on the terrain around the camera (sky
// traffic, ground fog). The camera's height-above-ground is a single ray that
// hits roofs, trees and gaps differently every frame, so anything placed at
// "camera altitude − AGL" jumped around constantly. Here the first good sample
// in each 700 m cell is kept, so the ground is fixed in the world and only
// changes when the camera moves into another cell.

const CELL = 700 // m
const M_PER_DEG = 111320
const cells = new Map<string, number>()

/**
 * Stable ground height (ellipsoidal m) under the camera, or null before any
 * sample. Pass the camera's geodetic position and its current AGL reading
 * (≤ 0 = no reading); `sample` = false freezes the cache (export).
 */
export function stableGround(lon: number, lat: number, camAlt: number, agl: number, sample = true): number | null {
  const cosRef = Math.cos(Math.floor(lat / 5) * 5 * Math.PI / 180 + 2.5 * Math.PI / 180)
  const key = `${Math.floor((lon * M_PER_DEG * cosRef) / CELL)},${Math.floor((lat * M_PER_DEG) / CELL)}`
  let g = cells.get(key)
  // only plausible readings (a ray through a tile gap, or a broken pose, can read kilometres)
  if (g == null && sample && agl > 0 && Number.isFinite(camAlt - agl) && camAlt - agl > -450 && camAlt - agl < 9000) {
    g = camAlt - agl
    cells.set(key, g)
    if (cells.size > 4096) cells.clear()
  }
  return g ?? null
}
