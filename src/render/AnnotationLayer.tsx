// Viewport preview of the labels and building boxes: a 2D canvas over the
// frame, redrawn every rendered frame with the same code the export burns in
// (src/render/annotations.ts), so what you see here is what renders.

import { useFrame } from '@react-three/fiber'
import { type FC } from 'react'
import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { passRefs } from './Effects'
import { drawAnnotations, needsDepth, type LensWarp } from './annotations'

let overlay: HTMLCanvasElement | null = null

/** the lens distortion the camera pass applies right now */
export function currentWarp(): LensWarp {
  const p = passRefs.current?.camera.params
  return { distortion: p?.distortion ?? 0, mumps: p?.mumps ?? 0 }
}

/** Inside the Canvas: redraws the overlay after each frame. */
export const AnnotationUpdater: FC = () => {
  useFrame(() => {
    const c = overlay
    if (c == null) return
    const { project, ui } = getState()
    const list = project.annotations ?? []
    const cam = runtime.camera
    if (list.length === 0 || cam == null || runtime.exportMode) { if (c.style.display !== 'none') c.style.display = 'none'; return }
    c.style.display = ''
    const dpr = Math.min(window.devicePixelRatio, 2)
    const W = Math.max(1, Math.round(c.clientWidth * dpr)), H = Math.max(1, Math.round(c.clientHeight * dpr))
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H }
    const ctx = c.getContext('2d')
    if (ctx == null) return
    ctx.clearRect(0, 0, W, H)
    // labels hidden behind the scene test against a small copy of its depth
    let depth = null
    if (needsDepth(list, ui.time)) {
      const dw = Math.min(640, Math.max(1, Math.round(W / 2)))
      depth = runtime.readDepth(dw, Math.max(1, Math.round(dw * H / W)))
    }
    drawAnnotations(ctx, W, H, cam, currentWarp(), ui.time, list, ui.selectedAnnotation, depth, getState().project.outlineLook)
  }, 2)
  return null
}

/** DOM canvas laid over the viewport frame. */
export const AnnotationOverlay: FC = () => {
  const any = useStore(s => (s.project.annotations ?? []).length > 0)
  if (!any) return null
  return <canvas className="annotation-overlay" ref={el => { overlay = el }} />
}
