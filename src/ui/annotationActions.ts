// Adding, editing and removing labels and building boxes.

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { PerspectiveCamera } from 'three'
import { boxFrame, buildingBoxAt, captureWire, type Annotation } from '../render/annotations'

const list = (): Annotation[] => getState().project.annotations ?? []

function add(a: Annotation): void {
  getState().set(p => ({ annotations: [...(p.annotations ?? []), a] }))
  getState().setUI({ selectedAnnotation: a.id, rightTab: 'output', annotationStatus: '' })
}

/** a callout on the point under the cursor */
export function addLabelAt(geo: { lon: number; lat: number; alt: number }): void {
  const n = list().filter(a => a.kind === 'label').length + 1
  add({ id: crypto.randomUUID(), kind: 'label', text: `Label ${n}`, sub: '', style: 'callout', lon: geo.lon, lat: geo.lat, alt: geo.alt, t0: null, t1: null })
}

/** a box around the building under the cursor (OpenStreetMap footprint, heights from the 3D tiles) */
export async function outlineBuildingAt(geo: { lon: number; lat: number }): Promise<void> {
  getState().setUI({ annotationStatus: 'Finding the building…', rightTab: 'output' })
  try {
    const b = await buildingBoxAt(geo.lon, geo.lat, runtime.tiles)
    // the building's own mesh edges too, so the Wireframe outline is one click away
    if (b.box != null && runtime.tiles != null) { try { b.box.wire = captureWire(runtime.tiles, b.box) } catch { /* not loaded yet: captured when Wireframe is picked */ } }
    add({ id: crypto.randomUUID(), kind: 'box', style: 'callout', t0: null, t1: null, ...b })
  } catch (e) {
    getState().setUI({ annotationStatus: (e as Error).message ?? String(e) })
  }
}

/** (re)capture a building's wireframe from the 3D tiles loaded now, and show it */
/**
 * Load full map detail around a building box, then return. The map only holds the detail the
 * view needs, so a building far from the camera has only a coarse model loaded (the user's
 * Field Building shot: 25 edges until they moved closer). A second camera close to the
 * building, given to the tile renderer for a moment, makes it load the fine tiles there.
 */
async function withDetailAround<T>(box: NonNullable<Annotation['box']>, use: (settled: boolean) => T): Promise<T | null> {
  const tiles = runtime.tiles as unknown as {
    setCamera: (c: PerspectiveCamera) => boolean; deleteCamera: (c: PerspectiveCamera) => boolean
    setResolution: (c: PerspectiveCamera, w: number, h: number) => boolean; dispatchEvent: (e: { type: string }) => void
    addEventListener: (t: string, f: () => void) => void; removeEventListener: (t: string, f: () => void) => void
  } | null
  if (tiles == null) return null
  const f = boxFrame(box)
  // a third of the way round from the east side, a little above the middle: the whole building in a 40° view;
  // near and far planes hug the building so nothing in front or behind is loaded at this detail
  const dist = f.reach / Math.tan(20 * Math.PI / 180) * 1.15
  const cam = new PerspectiveCamera(40, 1, Math.max(1, dist - f.reach * 1.3), dist + f.reach * 1.3)
  cam.position.copy(f.centre).addScaledVector(f.east, dist * 0.8).addScaledVector(f.north, dist * 0.45).addScaledVector(f.up, dist * 0.4)
  cam.up.copy(f.up)
  cam.lookAt(f.centre)
  cam.updateMatrixWorld(true)
  cam.updateProjectionMatrix()
  tiles.setCamera(cam)
  // a large resolution asks for detail well past the preview's (the preview's map detail is coarse)
  tiles.setResolution(cam, 4096, 4096)
  tiles.dispatchEvent({ type: 'needs-update' })
  const t0 = performance.now()
  let last = performance.now()
  const onLoad = (): void => { last = performance.now() }
  tiles.addEventListener('load-model', onLoad)
  // parse more tiles at once while waiting, as the export does (the preview parses ~5 at a time)
  const pq = (runtime.tiles as unknown as { parseQueue?: { maxJobs: number } }).parseQueue
  const prevJobs = pq?.maxJobs
  if (pq != null) pq.maxJobs = Math.max(pq.maxJobs, 32)
  try {
    // done once no tile has arrived for 1.5 s (the preview's own loading elsewhere can keep the
    // map busy for much longer, so the busy flag alone never settles while flying)
    let settled = false
    while (performance.now() - t0 < 90000) {
      await new Promise(r => setTimeout(r, 100))
      tiles.dispatchEvent({ type: 'needs-update' })
      const st = (runtime.tiles as unknown as { stats: { downloading: number; parsing: number } }).stats
      const quiet = performance.now() - last
      if (performance.now() - t0 > 2000 && ((quiet > 1500 && st.downloading + st.parsing === 0) || quiet > 8000)) { settled = quiet <= 8000 || st.downloading + st.parsing === 0; break }
    }
    // used while the camera still holds the fine tiles: once it is gone the next update hides them
    return use(settled)
  } finally {
    tiles.removeEventListener('load-model', onLoad)
    if (pq != null && prevJobs != null) pq.maxJobs = prevJobs
    tiles.deleteCamera(cam)
  }
}

// a wireframe with fewer edges than this came from a coarse tile (a box-like block), not the building's model
const COARSE_EDGES = 150

export async function captureWireframe(id: string, outline: 'wire' | 'simple' = 'wire'): Promise<void> {
  const a = list().find(x => x.id === id)
  if (a?.box == null) return
  if (runtime.tiles == null) { getState().setUI({ annotationStatus: 'The 3D map is not loaded.' }); return }
  getState().setUI({ annotationStatus: 'Loading full map detail around the building…' })
  // what the current view already holds, in case the closer load comes back with less
  let before: ReturnType<typeof captureWire> | null = null
  try { before = captureWire(runtime.tiles, a.box) } catch { /* nothing loaded here yet */ }
  try {
    const got = await withDetailAround(a.box, settled => {
      let wire: ReturnType<typeof captureWire> | null = null
      try { wire = captureWire(runtime.tiles!, a.box!) } catch { /* none */ }
      return { settled, wire }
    })
    const now = list().find(x => x.id === id)
    if (got == null || now?.box == null) return
    const settled = got.settled
    const wire = got.wire == null || (before != null && before.seg.length > got.wire.seg.length) ? before : got.wire
    if (wire == null) throw new Error('No 3D model loaded for this building yet. Move the view closer to it and try again.')
    updateAnnotation(id, { box: { ...now.box, wire }, outline })
    const n = wire.seg.length / 7
    getState().setUI({ annotationStatus: n < COARSE_EDGES
      ? `Only ${n} edges: the map has little detail here${settled ? '' : ' (it was still loading)'}. Try Recapture, or move the view closer first.`
      : settled ? '' : 'The map was still loading; Recapture may find more edges.' })
  } catch (e) {
    getState().setUI({ annotationStatus: (e as Error).message ?? String(e) })
  }
}

export function updateAnnotation(id: string, patch: Partial<Annotation>, history = true): void {
  getState().set(p => ({ annotations: (p.annotations ?? []).map(a => (a.id === id ? { ...a, ...patch } : a)) }), history)
}

export function removeAnnotation(id: string): void {
  getState().set(p => ({ annotations: (p.annotations ?? []).filter(a => a.id !== id) }))
  if (getState().ui.selectedAnnotation === id) getState().setUI({ selectedAnnotation: null })
}

/** a copy of an annotation just after it in the list, with "copy" on its text */
export function duplicateAnnotation(id: string): void {
  getState().set(p => {
    const list = p.annotations ?? []
    const i = list.findIndex(a => a.id === id)
    if (i < 0) return {}
    const copy = { ...structuredClone(list[i]), id: crypto.randomUUID(), text: `${list[i].text} copy` }
    return { annotations: [...list.slice(0, i + 1), copy, ...list.slice(i + 1)] }
  })
}
