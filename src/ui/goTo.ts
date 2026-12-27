// Taking the camera to a place.
import { offsetGeo, readPose } from '../lib/geo'
import type { Location } from '../lib/locations'
import { footprint, footprintOf, standoff, type Place } from '../lib/places'
import { groundAlt } from '../render/terrain'
import { runtime } from '../state/runtime'
import { getState } from '../state/store'

export const POSE = ['lon', 'lat', 'alt', 'heading', 'pitch', 'roll', 'tLon', 'tLat', 'tAlt']

/** Where the camera was sent last: the title over the picture (ArrivalTitle.tsx). */
export interface Arrival { name: string; region: string; at: number }
export const arrival: { now: Arrival | null; listen: Set<() => void> } = { now: null, listen: new Set() }
const announce = (name: string, region: string): void => { arrival.now = { name, region, at: performance.now() }; arrival.listen.forEach(f => f()) }

export function goToLocation(loc: Pick<Location, 'name' | 'region' | 'subject' | 'pose'>): void {
  const st = getState()
  const tracks = { ...st.project.tracks }
  POSE.forEach(id => delete tracks[id])
  st.set(p => ({
    locationName: loc.name,
    presetClearance: false,
    searchArea: null,
    subject: { ...loc.subject },
    values: { ...p.values, ...loc.pose, roll: 0, tLon: loc.subject.lon, tLat: loc.subject.lat, tAlt: loc.subject.alt },
    tracks,
  }))
  st.setUI({ time: 0, playing: false })
  runtime.forceApply = true
  announce(loc.name, loc.region)
}

/**
 * After jumping somewhere with an unknown height, wait for the map to stream
 * in, then put the subject on the actual surface and the camera a sensible
 * height above the ground (heights are ellipsoidal — a city can sit 100s of
 * metres above or below 0), looking at the middle of what stands there: the
 * surface at the place itself is the roof of a tower or the top of a mountain.
 */
function snapToGroundWhenLoaded(lon: number, lat: number, back: number, camAboveGround: number): void {
  let tries = 0
  const from = { ...getState().project.values }
  const tick = (): void => {
    const st = getState()
    if (st.project.values.tLon !== lon || st.project.values.tLat !== lat) return // user moved on
    const g = groundAlt(lon, lat)
    const busy = runtime.tilesBusy?.() ?? false
    if (g == null || (busy && tries < 12)) { if (tries++ < 40) setTimeout(tick, 500); return }
    const v = st.project.values
    const cg = groundAlt(v.lon, v.lat) ?? g
    const alt = Math.max(cg + camAboveGround, g + camAboveGround * 0.35)
    // leave the aim alone once the camera was moved by hand
    const now = runtime.rig != null ? readPose(runtime.rig) : v
    const still = Math.abs(now.lon - from.lon) + Math.abs(now.lat - from.lat) < 1e-5 && Math.abs(now.heading - from.heading) < 0.5 && Math.abs(now.pitch - from.pitch) < 0.5
    const aim = { alt, pitch: Math.max(-60, -Math.atan2(alt - (Math.min(g, cg) + Math.max(g, cg)) / 2, back) * 180 / Math.PI) }
    st.set(p => ({ subject: { lon, lat, alt: g }, values: { ...p.values, tAlt: g, ...(still ? aim : { lon: now.lon, lat: now.lat, heading: now.heading, pitch: now.pitch, alt: Math.max(now.alt, cg + camAboveGround) }) } }), false)
    runtime.forceApply = true
  }
  setTimeout(tick, 600)
}

/** Goes to a place from the search, the saved or recent ones, or the ones nearby. */
export function goToPlace(pl: Place): void {
  const st = getState()
  if (pl.pose != null) { // a saved view
    goToLocation({ name: pl.name, region: pl.detail, subject: pl.subject ?? { lon: pl.lon, lat: pl.lat, alt: pl.pose.alt - 100 }, pose: pl.pose })
    return
  }
  const back = standoff(pl)
  const cam = offsetGeo(pl.lon, pl.lat, 0, -back)
  const camUp = Math.max(120, back * 0.45)
  // heights are unknown until the map streams in: start high, then snap
  const alt = runtime.values.tAlt ?? 0
  goToLocation({
    name: pl.name, region: pl.detail,
    subject: { lon: pl.lon, lat: pl.lat, alt },
    pose: { lon: cam.lon, lat: cam.lat, alt: alt + camUp + 300, heading: 0, pitch: -Math.atan2(camUp, back) * 180 / Math.PI },
  })
  snapToGroundWhenLoaded(pl.lon, pl.lat, back, camUp)
  st.set(() => ({ searchArea: { name: pl.name, lon: pl.lon, lat: pl.lat, rings: footprint({ display_name: pl.name, lon: String(pl.lon), lat: String(pl.lat) }) } }), false)
  // the real footprint outline (one lookup, not per keystroke)
  if (pl.osm != null) {
    void footprintOf(pl.osm).then(rings => {
      const area = getState().project.searchArea
      if (rings != null && area?.lon === pl.lon && area.lat === pl.lat && area.name === pl.name) getState().set(() => ({ searchArea: { ...area, rings } }), false)
    })
  }
}
