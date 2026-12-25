// Pictures and live models of the lenses and cameras (geometry in ./gear).

import { useEffect, useRef, useState, type FC } from 'react'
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

const pictures = new Map<string, HTMLCanvasElement>()
const waiting = new Map<string, { make: () => HTMLCanvasElement; done: Set<(p: HTMLCanvasElement) => void> }>()
let busy = false

function work(): void {
  const next = [...waiting].find(([, j]) => j.done.size > 0)
  if (next == null) { waiting.clear(); busy = false; return }
  const [key, job] = next
  waiting.delete(key)
  try {
    const p = job.make()
    pictures.set(key, p)
    job.done.forEach(f => f(p))
  } catch (e) { console.warn('gear picture failed', key, e) }
  setTimeout(work, 30)
}

function usePicture(key: string, make: () => HTMLCanvasElement): HTMLCanvasElement | null {
  const [got, setGot] = useState<{ key: string; p: HTMLCanvasElement } | null>(null)
  useEffect(() => {
    if (pictures.has(key)) return
    let job = waiting.get(key)
    if (job == null) waiting.set(key, job = { make, done: new Set() })
    const f = (p: HTMLCanvasElement): void => setGot({ key, p })
    job.done.add(f)
    if (!busy) { busy = true; setTimeout(work, 30) }
    return () => { job.done.delete(f) }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return pictures.get(key) ?? (got?.key === key ? got.p : null)
}

/** shows one of the pictures, drawn over at the size it has on screen (turning each into a PNG first cost more than drawing it) */
const Picture: FC<{ of: HTMLCanvasElement; name: string }> = ({ of, name }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const cv = ref.current
    if (cv == null) return
    const draw = (): void => {
      const w = Math.min(of.width, Math.round(cv.clientWidth * devicePixelRatio)), h = Math.round(w * of.height / of.width)
      if (w < 1 || (cv.width === w && cv.height === h && cv.dataset.drawn != null)) return
      cv.width = w
      cv.height = h
      cv.dataset.drawn = ''
      const c = cv.getContext('2d')!
      c.imageSmoothingQuality = 'high'
      c.drawImage(of, 0, 0, w, h)
    }
    delete cv.dataset.drawn
    draw()
    const size = new ResizeObserver(draw)
    size.observe(cv)
    return () => size.disconnect()
  }, [of])
  return <canvas ref={ref} role="img" aria-label={name} />
}

export function lensPicture(spec: LensSpec, size: number): HTMLCanvasElement {
  const k = new Kit()
  if (!buildBuiltIn(k, spec.id)) buildLens(k, spec)
  // lying on its side, front towards the viewer
  return photograph(centred(k.root), size, Math.round(size * 0.62), 0.72, 0.2)
}

export function cameraPicture(body: CameraBody, size: number): HTMLCanvasElement {
  const [yaw, pitch] = cameraView(body.id)
  return photograph(buildCameraModel(body), size, Math.round(size * 0.62), yaw, pitch)
}

export const LensThumb: FC<{ spec: LensSpec; size?: number }> = ({ spec, size = 220 }) => {
  const p = usePicture('lens' + JSON.stringify(spec) + size, () => lensPicture(spec, size * 2))
  return <div className="lens-thumb">{p != null && <Picture of={p} name={spec.name} />}</div>
}

export const CameraThumb: FC<{ body: CameraBody; size?: number }> = ({ body, size = 220 }) => {
  const p = usePicture('body' + body.id + size, () => cameraPicture(body, size * 2))
  return <div className="lens-thumb">{p != null && <Picture of={p} name={body.name} />}</div>
}
