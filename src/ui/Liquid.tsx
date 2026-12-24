import { useEffect, useRef, useState, type FC, type ReactNode } from 'react'
import '../liquid.css'

// The app's loading states: one flat liquid in different vessels (liquid.css). `value` is 0..1, or null
// when nobody knows how long it takes.

const pct = (v: number): number => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0)) * 100
const shift = (v: number): string => `translateX(${(pct(v) - 100).toFixed(2)}%)`

/** A small restless drop: something is going on. */
export const LiquidDrop: FC<{ size?: number; className?: string }> = ({ size, className }) =>
  <span className={`lq-drop${className != null ? ` ${className}` : ''}`} style={size != null ? { width: size, height: size } : undefined} aria-hidden><i /><i /><i /></span>

/** A progress bar with a wavy front. */
export const LiquidBar: FC<{ value: number | null; label?: string }> = ({ value, label }) => (
  <span className="lq-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value != null ? Math.round(pct(value)) : undefined}>
    {value != null
      ? <span className="lq-run" style={{ transform: shift(value) }}><i className="back" /><i /></span>
      : <><span className="lq-slug late"><i /></span><span className="lq-slug"><i /></span></>}
  </span>
)

/** The liquid inside a notice or a row, behind its words: filling from the left, or lapping along the bottom. */
export const LiquidFill: FC<{ value: number | null }> = ({ value }) => (
  <span className="lq-in" aria-hidden>
    {value != null
      ? <span className="lq-run" style={{ transform: shift(value) }}><i className="back" /><i /></span>
      : <span className="lq-sea"><i className="back" /><i /></span>}
  </span>
)

/** The big one: the logo's viewfinder filling up, with the sun afloat. Shown where a picture is going to be. */
export const LiquidTank: FC<{ value: number | null; aspect: number; children?: ReactNode }> = ({ value, aspect, children }) => (
  <div className="lq-tank" style={{ aspectRatio: aspect }}>
    <div className="lq-sea" style={{ transform: `translateY(${value != null ? (92 - pct(value) * 0.92).toFixed(2) : 62}%)` }}>
      <i className="back" /><span className="lq-sun" /><i className="mid" /><i />
    </div>
    <div className="lq-marks" aria-hidden><i /><i /><i /><i /></div>
    <div className="lq-num">{value != null && <b>{Math.round(pct(value))}<small>%</small></b>}{children}</div>
  </div>
)

/**
 * Keeps the last value for a moment after it has gone, so a notice can fill up and drain away instead of
 * blinking out. [what to show, whether it's on its way out]
 */
export function useLinger<T>(value: T | null, ms = 800): [T | null, boolean] {
  const last = useRef<T | null>(value)
  const [, tick] = useState(0)
  if (value != null) last.current = value
  const gone = value == null
  useEffect(() => {
    if (!gone || last.current == null) return
    const t = setTimeout(() => { last.current = null; tick(n => n + 1) }, ms)
    return () => clearTimeout(t)
  }, [gone, ms])
  return [value ?? last.current, gone]
}
