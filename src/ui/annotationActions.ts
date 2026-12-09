// Adding, editing and removing labels and building boxes.

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { buildingBoxAt, type Annotation } from '../render/annotations'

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
    add({ id: crypto.randomUUID(), kind: 'box', style: 'callout', t0: null, t1: null, ...b })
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
