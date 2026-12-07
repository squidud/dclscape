import { Raycaster, Vector3 } from 'three'
import { ecefToGeo, geoToECEF } from '../lib/geo'
import { runtime } from '../state/runtime'

const ray = new Raycaster()
ray.firstHitOnly = true
ray.far = 20000
const top = new Vector3(), down = new Vector3()

/** Ellipsoidal height of the topmost streamed surface, including rooftops. */
export function groundAlt(lon: number, lat: number): number | null {
  if (runtime.tiles == null) return null
  geoToECEF(lon, lat, 9000, top)
  geoToECEF(lon, lat, -500, down).sub(top).normalize()
  ray.set(top, down)
  const hit = ray.intersectObject(runtime.tiles.group, true)[0]
  return hit == null ? null : ecefToGeo(hit.point).alt
}

export const PRESET_CLEARANCE = 8 // metres above a streamed surface
