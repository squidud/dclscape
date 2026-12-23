import { useEffect, useState, type FC } from 'react'
import { PerspectiveCamera, Sphere, Vector3, type BufferGeometry, type Mesh, type Object3D } from 'three'
import { cityNet } from '../render/CityLights'
import { distanceMeters, ecefToGeo, enu } from '../lib/geo'
import { runtime } from '../state/runtime'
import { useSettings } from '../state/settings'
import { useStore } from '../state/store'

// Google has no 3D scan of some places (Dubai, Mumbai, Beijing, Cairo...): only
// satellite images laid over a plain terrain grid. What tells the two apart is how
// many triangles a map tile holds, not how many walls it has (a real scan of a low
// suburb is as flat as Dubai). Measured in tiles with an error of 16 m or finer:
// plain terrain up to ~300 per tile, scans ~600 and up. Coarser tiles don't tell
// (from 2.5 km up a scanned suburb is also a plain grid), so from high up a second,
// invisible camera near the ground asks for a few detailed ones first.
const FINE_ERROR = 17
const SCAN_TRIS = 450
const RADIUS = 1000 // metres around the middle of the frame
const MIN_TILES = 3

interface TileLike { geometricError: number; engineData?: { scene?: Object3D | null; boundingVolume?: { getSphere?: (s: Sphere) => void } } }

const _p = new Vector3(), _d = new Vector3(), _s = new Sphere()

/** the ground in the middle of the frame, or below the camera when that is sky or far away */
function groundPoint(out: Vector3): boolean {
  const cam = runtime.camera
  if (cam == null || runtime.tiles == null) return false
  cam.updateMatrixWorld()
  out.setFromMatrixPosition(cam.matrixWorld)
  const reach = Math.max(4000, runtime.agl * 4)
  if (runtime.centerDepth < reach) out.addScaledVector(cam.getWorldDirection(_d), runtime.centerDepth)
  else out.addScaledVector(enu(out).up, -runtime.agl)
  return true
}

/** 'flat' or 'scan' for the area around p; null: no tiles detailed enough to tell */
function coverageAt(p: Vector3): 'flat' | 'scan' | null {
  const tiles = runtime.tiles
  if (tiles == null) return null
  let n = 0, dense = 0
  for (const tile of tiles.visibleTiles as unknown as Set<TileLike>) {
    if (tile.geometricError > FINE_ERROR || tile.engineData?.scene == null || tile.engineData.boundingVolume?.getSphere == null) continue
    tile.engineData.boundingVolume.getSphere(_s)
    _s.applyMatrix4(tiles.group.matrixWorld)
    if (_s.center.distanceTo(p) - _s.radius > RADIUS) continue
    let tris = 0
    tile.engineData.scene.traverse(o => {
      const g = (o as Mesh).isMesh ? (o as Mesh).geometry as BufferGeometry : null
      if (g != null) tris += (g.index?.count ?? g.attributes.position?.count ?? 0) / 3
    })
    if (tris === 0) continue
    n++
    if (tris > SCAN_TRIS) dense++
  }
  if (dense > 0 && dense / n >= 0.05) return 'scan'
  return n >= MIN_TILES ? 'flat' : null
}

/** the street map, when it is loaded here, says this is open country: nothing is missing */
function isCountryside(lon: number, lat: number): boolean {
  const net = cityNet.active ? cityNet.net : null
  return net != null && distanceMeters(net.lon0, net.lat0, lon, lat) < 1300 && cityNet.urban < 0.15
}

/**
 * Says so once when the shot is over a place without 3D buildings. Looks only
 * while the camera rests and the map has finished loading, and never during
 * playback or a render.
 */
export const CoverageNotice: FC = () => {
  const [place, setPlace] = useState<{ lon: number; lat: number } | null>(null)
  const on = useSettings(s => s.coverageAlert)
  const exporting = useStore(s => s.ui.exporting)

  useEffect(() => {
    if (!on) { setPlace(null); return }
    let rest: { lon: number; lat: number; since: number } | null = null
    let checked: { lon: number; lat: number } | null = null
    let probe: { cam: PerspectiveCamera; tiles: NonNullable<typeof runtime.tiles>; at: number } | null = null
    const dropProbe = (): void => { if (probe != null) { probe.tiles.deleteCamera(probe.cam); probe = null } }

    const look = (): void => {
      const { ui, project } = useStore.getState()
      if (ui.playing || ui.exporting || runtime.exportMode) { dropProbe(); rest = null; return }
      const type = project.source.type
      if ((type !== 'google' && type !== 'ion') || !groundPoint(_p)) { dropProbe(); return }
      const { lon, lat } = ecefToGeo(_p)
      // left the place the card is about
      setPlace(c => (c != null && distanceMeters(c.lon, c.lat, lon, lat) > 3000 ? null : c))
      const now = performance.now()
      if (rest == null || distanceMeters(rest.lon, rest.lat, lon, lat) > 150) { dropProbe(); rest = { lon, lat, since: now }; return }
      if (checked != null && distanceMeters(checked.lon, checked.lat, lon, lat) < 1000) return
      if (now - rest.since < 1500 || runtime.tilesBusy() || (probe != null && now - probe.at < 1500)) return
      const found = coverageAt(_p)
      if (found == null && probe == null) {
        // too high for detailed tiles: ask for a few, from 600 m above the middle of the frame
        const cam = new PerspectiveCamera(40, 1, 1, 5000)
        const f = enu(_p)
        cam.position.copy(_p).addScaledVector(f.up, 600)
        cam.up.copy(f.north)
        cam.lookAt(_p)
        cam.updateMatrixWorld()
        const tiles = runtime.tiles!
        tiles.setCamera(cam)
        tiles.setResolution(cam, 400, 400)
        probe = { cam, tiles, at: now }
        return
      }
      dropProbe()
      checked = { lon, lat }
      setPlace(found === 'flat' && !isCountryside(lon, lat) ? { lon, lat } : null)
    }
    const id = window.setInterval(look, 500)
    return () => { window.clearInterval(id); dropProbe() }
  }, [on])

  if (place == null || !on || exporting) return null
  return (
    <aside className="update-note coverage-note" role="status" onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <h3>No 3D buildings here</h3>
      <p>Google has no 3D scan of this area, only satellite images on plain terrain. Buildings will look flat, and window lights and glass reflections won't show.</p>
      <div className="actions">
        <button onClick={() => setPlace(null)}>OK</button>
        <span className="spacer" />
        <button className="quiet" onClick={() => useSettings.getState().setSettings({ coverageAlert: false })}>Don't show again</button>
      </div>
    </aside>
  )
}
