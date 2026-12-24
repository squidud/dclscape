// Pictures and live models of the lenses and cameras (geometry in ./gear).

import { useEffect, useState, type FC } from 'react'
import { Box3, Group, Plane, Vector3 } from 'three'

import type { CameraBody } from '../lib/bodies'
import type { LensSpec } from '../lib/lenses'
import { CAMERA_VIEW, buildBuiltIn, buildCamera } from './gear/cameras3d'
import { buildLens, type LensOptions } from './gear/lenses3d'
import { Kit } from './gear/parts'
import { photograph } from './gear/studio'

/** a lens for the live view: millimetres, centred, pointing along +Z */
export function buildLensModel(spec: LensSpec, opts: LensOptions = {}): Group {
  const clip = opts.cutaway === true ? [new Plane(new Vector3(-1, 0, 0), 0)] : []
  const k = new Kit(clip)
  if (opts.cutaway === true || !buildBuiltIn(k, spec.id)) buildLens(k, spec, k.root, opts)
  const model = centred(k.root)
  if (clip.length > 0) model.userData.clip = clip
  return model
}

/** a camera for the live view: millimetres, front along +Z */
export function buildCameraModel(body: CameraBody): Group {
  const k = new Kit()
  buildCamera(k, body)
  return centred(k.root)
}

/** centre at the origin */
function centred(model: Group): Group {
  model.position.sub(new Box3().setFromObject(model).getCenter(new Vector3()))
  const holder = new Group()
  holder.add(model)
  return holder
}

/** where a camera is seen from: yaw and pitch in radians */
export const cameraView = (id: string): [number, number] => CAMERA_VIEW[id] ?? [0.62, 0.24]

// --- pictures ------------------------------------------------------------------
// One at a time, a frame apart, so opening the library doesn't freeze the view.

const pictures = new Map<string, string>()
const waiting = new Map<string, { make: () => string; done: Set<(url: string) => void> }>()
let busy = false

function work(): void {
  const next = [...waiting].find(([, j]) => j.done.size > 0)
  if (next == null) { waiting.clear(); busy = false; return }
  const [key, job] = next
  waiting.delete(key)
  try {
    const url = job.make()
    pictures.set(key, url)
    job.done.forEach(f => f(url))
  } catch (e) { console.warn('gear picture failed', key, e) }
  setTimeout(work, 30)
}

function usePicture(key: string, make: () => string): string | null {
  const [got, setGot] = useState<{ key: string; url: string } | null>(null)
  useEffect(() => {
    if (pictures.has(key)) return
    let job = waiting.get(key)
    if (job == null) waiting.set(key, job = { make, done: new Set() })
    const f = (url: string): void => setGot({ key, url })
    job.done.add(f)
    if (!busy) { busy = true; setTimeout(work, 30) }
    return () => { job.done.delete(f) }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return pictures.get(key) ?? (got?.key === key ? got.url : null)
}

export function lensPicture(spec: LensSpec, size: number): string {
  const k = new Kit()
  if (!buildBuiltIn(k, spec.id)) buildLens(k, spec)
  // lying on its side, front towards the viewer
  return photograph(centred(k.root), size, Math.round(size * 0.62), 0.72, 0.2)
}

export function cameraPicture(body: CameraBody, size: number): string {
  const [yaw, pitch] = cameraView(body.id)
  return photograph(buildCameraModel(body), size, Math.round(size * 0.62), yaw, pitch)
}

export const LensThumb: FC<{ spec: LensSpec; size?: number }> = ({ spec, size = 220 }) => {
  const url = usePicture('lens' + JSON.stringify(spec) + size, () => lensPicture(spec, size * 2))
  return <div className="lens-thumb">{url != null && <img src={url} alt={spec.name} draggable={false} />}</div>
}

export const CameraThumb: FC<{ body: CameraBody; size?: number }> = ({ body, size = 220 }) => {
  const url = usePicture('body' + body.id + size, () => cameraPicture(body, size * 2))
  return <div className="lens-thumb">{url != null && <img src={url} alt={body.name} draggable={false} />}</div>
}
