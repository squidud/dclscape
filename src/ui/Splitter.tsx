// Drag handles that resize the side panels and the timeline. Sizes are UI
// preferences, so they live in localStorage (not in the project file) and
// go onto the panels' own holders (App.tsx).

import { useCallback, useEffect, useRef, useState, type FC } from 'react'

export interface PanelSizes { left: number; right: number; timeline: number }

const KEY = 'dclscape-layout'
export const DEFAULT_SIZES: PanelSizes = { left: 290, right: 330, timeline: 260 }

const clampSizes = (s: PanelSizes): PanelSizes => ({
  left: Math.max(220, Math.min(560, s.left)),
  right: Math.max(220, Math.min(560, s.right)),
  timeline: Math.max(120, Math.min(Math.round(window.innerHeight * 0.7), s.timeline)),
})

function load(): PanelSizes {
  try { return clampSizes({ ...DEFAULT_SIZES, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<PanelSizes>) }) } catch { return DEFAULT_SIZES }
}

/** Panel sizes + a setter that clamps and persists. */
export function usePanelSizes(): [PanelSizes, (patch: Partial<PanelSizes>) => void] {
  const [sizes, setSizes] = useState<PanelSizes>(load)
  const save = useRef(0)
  const update = useCallback((patch: Partial<PanelSizes>) => {
    setSizes(prev => {
      const next = clampSizes({ ...prev, ...patch })
      clearTimeout(save.current)
      save.current = window.setTimeout(() => localStorage.setItem(KEY, JSON.stringify(next)), 300)
      return next
    })
  }, [])
  // keep the timeline within 70% of the window when it shrinks
  useEffect(() => {
    const onResize = (): void => setSizes(prev => clampSizes(prev))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return [sizes, update]
}

/**
 * A thin hairline handle. `axis` x drags horizontally (column resize);
 * `sign` says whether dragging right/down grows (+1) or shrinks (-1) the size.
 */
export const Splitter: FC<{ axis: 'x' | 'y'; value: number; sign: 1 | -1; onChange: (v: number) => void; onReset: () => void; title?: string }> = ({ axis, value, sign, onChange, onReset, title }) => {
  const [drag, setDrag] = useState(false)
  const down = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const start = axis === 'x' ? e.clientX : e.clientY
    const v0 = value
    setDrag(true)
    document.body.classList.add(`sizing-${axis}`)
    const move = (ev: PointerEvent): void => onChange(v0 + sign * ((axis === 'x' ? ev.clientX : ev.clientY) - start))
    const up = (): void => {
      setDrag(false)
      document.body.classList.remove(`sizing-${axis}`)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  return (
    <div
      className={`splitter ${axis}${drag ? ' drag' : ''}`}
      onPointerDown={down}
      onDoubleClick={onReset}
      title={title ?? 'Drag to resize · double-click to reset'}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
    />
  )
}
