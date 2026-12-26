import { ChevronLeft, ChevronRight, Diamond, X } from 'lucide-react'
import { useEffect, useRef, useState, type FC, type ReactNode } from 'react'
import { DEFAULT_VALUES, beginGesture, getState, oneStep, useStore } from '../state/store'
import { openLink } from '../lib/native'
import { useGlide } from './motion'
import { PARAM_MAP, evaluateTrack, mateOf } from '../lib/timeline'

export const Section: FC<{ title: string; children: ReactNode; right?: ReactNode; collapsed?: boolean }> = ({ title, children, right, collapsed = false }) => {
  const [open, setOpen] = useState(!collapsed)
  // what folds is still there until it is shut
  const [moving, setMoving] = useState(false)
  const shut = useRef(0)
  useEffect(() => () => window.clearTimeout(shut.current), [])
  const fold = (): void => {
    setOpen(!open)
    setMoving(true)
    window.clearTimeout(shut.current)
    shut.current = window.setTimeout(() => setMoving(false), 150)
  }
  return (
    <section className="section">
      <header onClick={fold}>
        <span className={open ? 'caret open' : 'caret'}><ChevronRight size={12} /></span>
        <h3>{title}</h3>
        <div className="spacer" />
        <div onClick={e => e.stopPropagation()}>{right}</div>
      </header>
      {(open || moving) && <div className={`fold${moving ? open ? ' opening' : ' closing' : ''}`}><div className="section-body">{children}</div></div>}
    </section>
  )
}

export const Row: FC<{ label: string; children: ReactNode; hint?: string }> = ({ label, children, hint }) => (
  <label className="row" title={hint ?? label}>
    <span className="row-label">{label}</span>
    <div className="row-ctrl">{children}</div>
  </label>
)

/** a page in the normal web browser; its site has to be on the desktop app's list (links.rs) */
export const WebLink: FC<{ to: string; children: ReactNode }> = ({ to, children }) => (
  <a className="web-link" href={to} onClick={e => { e.preventDefault(); openLink(to) }}>{children}</a>
)

/** a window's way out, in its top right corner */
export const CloseButton: FC<{ onClose: () => void; disabled?: boolean }> = ({ onClose, disabled }) => (
  <button className="icon" aria-label="Close" title="Close (Esc)" disabled={disabled} onClick={onClose}><X size={15} /></button>
)

/** a list's categories, one of them chosen */
export const Chips: FC<{ value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }> = ({ value, options, onChange }) => (
  <div className="chips">
    {options.map(o => <button key={o.value} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>)}
  </div>
)

/** the first number in a value's text ("T2.8", "±1.5°", "130%", "1/48" -> 0.0208); null if none */
function numIn(text: string): number | null {
  const f = /(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/.exec(text)
  if (f != null) return +f[1] / +f[2]
  const m = /-?\d*\.?\d+(?:e-?\d+)?/i.exec(text.replace(',', '.'))
  return m != null ? +m[0] : null
}

/**
 * A typed number as the slider's value. The shown text may scale the value (130% for 1.3,
 * km for m): when the format is linear over the range, the typed number is read in the same
 * units as shown; otherwise as the value itself.
 */
function typedValue(text: string, min: number, max: number, format?: (v: number) => string): number | null {
  const n = numIn(text)
  if (n == null) return null
  if (format == null) return n
  const a = numIn(format(min)), b = numIn(format(max)), c = numIn(format((min + max) / 2))
  if (a == null || b == null || c == null || Math.abs(b - a) < 1e-12) return n
  const linear = Math.abs(c - (a + b) / 2) <= 1e-3 * Math.max(1, Math.abs(b - a))
  return linear ? min + (n - a) * (max - min) / (b - a) : n
}

export const Slider: FC<{
  value: number; min: number; max: number; step?: number; onChange: (v: number) => void
  format?: (v: number) => string; onCommit?: () => void; log?: boolean; disabled?: boolean; fine?: number
  /** with `fine`: the field shows the value as `format` writes it, and this reads what is typed (null: not understood) */
  parse?: (text: string) => number | null
  /** double-click sets this value (the control's default) */
  reset?: number
  /** its name, where no row around it says it */
  label?: string
}> = ({ value, min, max, step = 0.01, onChange, format, log = false, disabled = false, fine, reset, parse, label }) => {
  const toPos = (v: number): number => (max <= min ? 0 : log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min))
  const fromPos = (p: number): number => (log ? min * Math.pow(max / min, p) : min + p * (max - min))
  const pos = toPos(Math.min(max, Math.max(min, value)))
  const drag = useRef<{ x: number; value: number } | null>(null)
  // double-click the value to type an exact number
  const [editing, setEditing] = useState(false)
  const cancelled = useRef(false)
  const shownText = format != null ? format(value) : value.toFixed(step >= 1 ? 0 : step >= 0.1 ? 1 : 2)
  /** a value set in one go: typed, or back to its default */
  const settle = (v: number): void => oneStep(() => onChange(Math.min(max, Math.max(min, v))))
  const commitTyped = (text: string): void => {
    setEditing(false)
    if (cancelled.current) { cancelled.current = false; return }
    const v = typedValue(text, min, max, format)
    if (v == null || !Number.isFinite(v)) return
    settle(v)
  }
  const apply = (v: number): void => onChange(Math.min(max, Math.max(min, step > 0 ? Math.round(v / step) * step : v)))
  /** one press of an arrow key: a step that shows (the browser's own is a hair of the bar, less than one `step` of most) */
  const nudge = (sign: number, times: number): void => {
    const one = fine != null ? step : log ? Math.max(step, value * 0.01) : Math.max(step, Math.round((max - min) / 200 / step) * step)
    apply(value + sign * times * one)
  }
  return (
    <div className={fine != null ? 'slider angle' : 'slider'} title={reset != null && !disabled ? 'Double-click to reset' : undefined}>
      <input
        type="range" aria-label={label} aria-valuetext={shownText} disabled={disabled} min={0} max={1} step={0.0005} value={pos} style={{ '--p': `${(pos * 100).toFixed(2)}%` } as React.CSSProperties}
        onChange={e => apply(fromPos(parseFloat(e.target.value)))}
        onPointerDown={e => {
          beginGesture()
          if (fine == null || e.button !== 0) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, value }
        }}
        onPointerMove={e => {
          if (fine == null || drag.current == null) return
          const delta = (e.clientX - drag.current.x) * fine * (e.shiftKey ? 0.2 : 1)
          drag.current.x = e.clientX
          drag.current.value = Math.min(max, Math.max(min, drag.current.value + delta))
          apply(drag.current.value)
        }}
        onLostPointerCapture={() => { drag.current = null }}
        onDoubleClick={() => {
          if (reset != null && !disabled) settle(reset)
        }}
        onKeyDown={e => {
          const sign = ({ ArrowLeft: -1, ArrowDown: -1, PageDown: -1, ArrowRight: 1, ArrowUp: 1, PageUp: 1 } as Record<string, number>)[e.key]
          if (sign == null || e.ctrlKey || e.metaKey || e.altKey) return
          e.preventDefault(); e.stopPropagation()
          if (!e.repeat) beginGesture('keyup')
          nudge(sign, e.key.startsWith('Page') || e.shiftKey ? 10 : 1)
        }}
      />
      {fine == null ? (editing
        ? <input className="slider-edit" autoFocus defaultValue={String(numIn(shownText) ?? '')} aria-label="Exact value"
          onFocus={e => e.currentTarget.select()}
          onClick={e => e.preventDefault()}
          onBlur={e => commitTyped(e.currentTarget.value)}
          onKeyDown={e => {
            e.stopPropagation()
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') { cancelled.current = true; e.currentTarget.blur() }
          }} />
        : <span className="slider-val" title={disabled ? undefined : 'Double-click to type a value'}
          onDoubleClick={e => { if (disabled) return; e.preventDefault(); setEditing(true) }}>{shownText}</span>)
        : parse != null && format != null ? <input className="slider-angle" type="text" aria-label="Exact value" disabled={disabled} key={format(value)} defaultValue={format(value)}
          onFocus={e => e.currentTarget.select()}
          onBlur={e => {
            const next = e.currentTarget.value === format(value) ? null : parse(e.currentTarget.value)
            if (next == null) e.currentTarget.value = format(value)
            else settle(next)
          }}
          onKeyDown={e => {
            e.stopPropagation()
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') { e.currentTarget.value = format(value); e.currentTarget.blur() }
          }} />
        : <input className="slider-angle" type="number" aria-label="Exact angle in degrees" min={min} max={max} step={step}
          key={Number(value.toFixed(2))} defaultValue={Number(value.toFixed(2))} onBlur={e => {
            const next = e.currentTarget.valueAsNumber
            if (Number.isFinite(next) && next !== Number(value.toFixed(2))) settle(next)
          }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />}
    </div>
  )
}

export const Select: FC<{ value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }> = ({ value, options, onChange }) => (
  <select value={value} onChange={e => onChange(e.target.value)}>
    {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>
)

export const Segmented: FC<{ value: string; options: { value: string; label: string; title?: string }[]; onChange: (v: string) => void }> = ({ value, options, onChange }) => {
  const row = useGlide<HTMLDivElement>(value)
  return (
    <div className="segmented" ref={row}>
      {options.map(o => (
        <button key={o.value} title={o.title} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  )
}

export const Toggle: FC<{ value: boolean; onChange: (v: boolean) => void; label?: string }> = ({ value, onChange, label }) => (
  <button role="switch" aria-checked={value} className={`toggle ${value ? 'on' : ''}`} onClick={() => onChange(!value)}>
    <span className="knob" />{label != null && <span>{label}</span>}
  </button>
)

const NO_RESET = new Set(['lon', 'lat', 'alt', 'heading', 'pitch', 'tLon', 'tLat', 'tAlt'])

/** A keyframeable parameter row: slider + diamond key button. */
export const ParamRow: FC<{ id: string; label?: string; min?: number; max?: number; step?: number; fine?: number; log?: boolean; format?: (v: number) => string; parse?: (text: string) => number | null; disabled?: boolean; hint?: string; onEdit?: () => void }> = ({ id, label, min, max, step, fine, log, format, parse, disabled, hint, onEdit }) => {
  const def = PARAM_MAP[id]
  const value = useStore(s => s.project.values[id])
  const keys = useStore(s => s.project.tracks[id])
  const animated = (keys?.length ?? 0) > 0
  // (only an animated value follows the clock)
  const time = useStore(s => animated ? s.ui.time : 0)
  const setValue = useStore(s => s.setValue)
  const onKey = keys?.find(k => Math.abs(k.t - time) < 1 / 60)
  // this value's keys either side of the playhead (jump buttons)
  const prevKey = animated ? keys!.filter(k => k.t < time - 1 / 60).reduce<number | null>((b, k) => b == null || k.t > b ? k.t : b, null) : null
  const nextKey = animated ? keys!.filter(k => k.t > time + 1 / 60).reduce<number | null>((b, k) => b == null || k.t < b ? k.t : b, null) : null
  const jump = (t: number | null): void => { if (t != null) getState().setUI({ time: t, playing: false }) }
  const shown = animated ? evaluateTrack(keys, time, def.angle === true, mateOf(getState().project.tracks, id)) ?? value : value
  // the camera's position and aim have no meaningful default to reset to
  const reset = NO_RESET.has(id) ? undefined : DEFAULT_VALUES[id]
  return (
    <Row label={label ?? def.label} hint={hint}>
      <div className={`param ${disabled === true ? 'disabled' : ''}`}>
        <Slider
          value={shown} min={min ?? def.min} max={max ?? def.max} step={step ?? def.step} log={log}
          disabled={disabled}
          fine={fine} parse={parse}
          reset={reset}
          format={format ?? (v => `${v.toFixed((step ?? def.step) >= 1 ? 0 : (step ?? def.step) >= 0.1 ? 1 : 2)}${def.unit !== '' ? ' ' + def.unit : ''}`)}
          onChange={v => { onEdit?.(); setValue(id, v) }}
        />
        {animated && <button className="keybtn keynav" disabled={prevKey == null} title="Previous keyframe of this value"
          onClick={e => { e.preventDefault(); jump(prevKey) }}><ChevronLeft size={11} /></button>}
        <button
          className={`keybtn ${onKey != null ? 'on' : animated ? 'anim' : ''}`}
          title={onKey != null ? 'Remove keyframe' : 'Add keyframe at playhead'}
          onClick={e => {
            e.preventDefault()
            const st = getState()
            if (onKey != null) st.removeKeys([`${id}:${onKey.id}`])
            else st.addKey(id, st.ui.time, shown)
          }}
        ><Diamond size={10} fill={onKey != null ? 'currentColor' : 'none'} /></button>
        {animated && <button className="keybtn keynav" disabled={nextKey == null} title="Next keyframe of this value"
          onClick={e => { e.preventDefault(); jump(nextKey) }}><ChevronRight size={11} /></button>}
      </div>
    </Row>
  )
}
