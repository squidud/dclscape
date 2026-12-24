// The large view of a lens or camera. It tilts with the mouse, turns when dragged and
// zooms with the wheel; it is only drawn when something moves.

import { useEffect, useRef, type FC } from 'react'
import type { Group } from 'three'

import { disposeModel, drawGear } from './gear/studio'

export const TRADEMARKS = 'Product names are trademarks of their owners and only say what is simulated. DCLScape is not affiliated with or endorsed by them.'

export const GearStage: FC<{ model: Group; yaw?: number; pitch?: number }> = ({ model, yaw = 0.6, pitch = 0.22 }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  // turned: by dragging; tilt: where the mouse is, and where the view has got to
  const v = useRef({ turned: 0, lifted: 0, zoom: 1, wantX: 0, wantY: 0, x: 0, y: 0 })

  useEffect(() => { v.current = { ...v.current, turned: 0, lifted: 0, zoom: 1 } }, [yaw, pitch])

  useEffect(() => {
    const cv = ref.current
    if (cv == null) return
    const s = v.current, calm = matchMedia('(prefers-reduced-motion: reduce)').matches
    let raf = 0, last = 0, drag: { x: number; y: number } | null = null
    const step = (now: number): void => {
      raf = 0
      const k = calm ? 1 : 1 - Math.exp(-Math.min(0.1, (now - last) / 1000) * 9)
      last = now
      s.x += (s.wantX - s.x) * k
      s.y += (s.wantY - s.y) * k
      const q = Math.min(2, devicePixelRatio), w = Math.round(cv.clientWidth * q), h = Math.round(cv.clientHeight * q)
      if (w > 0 && h > 0) {
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h }
        drawGear(model, cv.getContext('2d')!, w, h, { yaw: yaw + s.turned - s.x * 0.3, pitch: Math.max(-1.2, Math.min(1.4, pitch + s.lifted + s.y * 0.18)), zoom: s.zoom })
      }
      if (Math.abs(s.wantX - s.x) + Math.abs(s.wantY - s.y) > 0.002) go()
    }
    const go = (): void => { if (raf === 0) { if (performance.now() - last > 200) last = performance.now() - 16; raf = requestAnimationFrame(step) } }
    const move = (e: PointerEvent): void => {
      if (drag != null) {
        s.turned -= (e.clientX - drag.x) * 0.008
        s.lifted = Math.max(-1.2, Math.min(1.2, s.lifted + (e.clientY - drag.y) * 0.006))
        drag = { x: e.clientX, y: e.clientY }
      } else if (!calm && e.pointerType === 'mouse') {
        const r = cv.getBoundingClientRect()
        s.wantX = (e.clientX - r.left) / r.width - 0.5
        s.wantY = (e.clientY - r.top) / r.height - 0.5
      } else return
      go()
    }
    const down = (e: PointerEvent): void => { drag = { x: e.clientX, y: e.clientY }; cv.setPointerCapture(e.pointerId) }
    const up = (): void => { drag = null }
    const leave = (): void => { if (drag == null) { s.wantX = s.wantY = 0; go() } }
    const wheel = (e: WheelEvent): void => { e.preventDefault(); s.zoom = Math.max(0.6, Math.min(4, s.zoom * Math.exp(-e.deltaY * 0.0012))); go() }
    cv.addEventListener('pointermove', move)
    cv.addEventListener('pointerdown', down)
    cv.addEventListener('pointerup', up)
    cv.addEventListener('pointercancel', up)
    cv.addEventListener('pointerleave', leave)
    cv.addEventListener('wheel', wheel, { passive: false })
    const size = new ResizeObserver(go)
    size.observe(cv)
    go()
    return () => {
      cancelAnimationFrame(raf)
      size.disconnect()
      cv.removeEventListener('pointermove', move)
      cv.removeEventListener('pointerdown', down)
      cv.removeEventListener('pointerup', up)
      cv.removeEventListener('pointercancel', up)
      cv.removeEventListener('pointerleave', leave)
      cv.removeEventListener('wheel', wheel)
    }
  }, [model, yaw, pitch])

  useEffect(() => () => disposeModel(model), [model])

  return <canvas ref={ref} className="gear-stage" />
}
