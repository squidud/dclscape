import { ChevronDown, ChevronRight, Diamond } from 'lucide-react'
import { useRef, useState, type FC, type ReactNode } from 'react'
import { DEFAULT_VALUES, beginGesture, getState, useStore } from '../state/store'
import { PARAM_MAP, evaluateTrack } from '../lib/timeline'

export const Section: FC<{ title: string; children: ReactNode; right?: ReactNode; collapsed?: boolean }> = ({ title, children, right, collapsed = false }) => {
  const [open, setOpen] = useState(!collapsed)
  return (
    <section className="section">
      <header onClick={() => setOpen(!open)}>
        <span className="caret">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <h3>{title}</h3>
        <div className="spacer" />
        <div onClick={e => e.stopPropagation()}>{right}</div>
      </header>
      {open && <div className="section-body">{children}</div>}
    </section>
  )
}

export const Row: FC<{ label: string; children: ReactNode; hint?: string }> = ({ label, children, hint }) => (
  <label className="row" title={hint}>
    <span className="row-label">{label}</span>
    <div className="row-ctrl">{children}</div>
  </label>
)

export const Slider: FC<{
  value: number; min: number; max: number; step?: number; onChange: (v: number) => void
  format?: (v: number) => string; onCommit?: () => void; log?: boolean; disabled?: boolean; fine?: number
  /** double-click sets this value (the control's default) */
  reset?: number
}> = ({ value, min, max, step = 0.01, onChange, format, log = false, disabled = false, fine, reset }) => {
  const toPos = (v: number): number => (log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min))
  const fromPos = (p: number): number => (log ? min * Math.pow(max / min, p) : min + p * (max - min))
  const pos = Math.max(0, Math.min(1, toPos(value)))
  const drag = useRef<{ x: number; value: number } | null>(null)
  const apply = (v: number): void => onChange(Math.min(max, Math.max(min, step > 0 ? Math.round(v / step) * step : v)))
  return (
    <div className="slider" title={reset != null && !disabled ? 'Double-click to reset' : undefined}>
      <input
        type="range" disabled={disabled} min={0} max={1} step={0.0005} value={pos} style={{ '--p': `${(pos * 100).toFixed(2)}%` } as React.CSSProperties}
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
          if (reset == null || disabled) return
          beginGesture()
          onChange(Math.min(max, Math.max(min, reset)))
        }}
        onKeyDown={e => {
          if (fine == null || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
          e.preventDefault(); e.stopPropagation()
          apply(value + (e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 1) * step)
        }}
      />
      {fine == null ? <span className="slider-val">{format != null ? format(value) : value.toFixed(step >= 1 ? 0 : step >= 0.1 ? 1 : 2)}</span>
        : <input className="slider-angle" type="number" aria-label="Exact angle in degrees" min={min} max={max} step={step}
          key={Number(value.toFixed(2))} defaultValue={Number(value.toFixed(2))} onBlur={e => {
            const next = e.currentTarget.valueAsNumber
            if (Number.isFinite(next) && next !== Number(value.toFixed(2))) apply(next)
          }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />}
    </div>
  )
}

export const Select: FC<{ value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }> = ({ value, options, onChange }) => (
  <select value={value} onChange={e => onChange(e.target.value)}>
    {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>
)

export const Segmented: FC<{ value: string; options: { value: string; label: string; title?: string }[]; onChange: (v: string) => void }> = ({ value, options, onChange }) => (
  <div className="segmented">
    {options.map(o => (
      <button key={o.value} title={o.title} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
    ))}
  </div>
)

export const Toggle: FC<{ value: boolean; onChange: (v: boolean) => void; label?: string }> = ({ value, onChange, label }) => (
  <button className={`toggle ${value ? 'on' : ''}`} onClick={() => onChange(!value)}>
    <span className="knob" />{label != null && <span>{label}</span>}
  </button>
)

const NO_RESET = new Set(['lon', 'lat', 'alt', 'heading', 'pitch', 'tLon', 'tLat', 'tAlt'])

/** A keyframeable parameter row: slider + diamond key button. */
export const ParamRow: FC<{ id: string; label?: string; min?: number; max?: number; step?: number; fine?: number; log?: boolean; format?: (v: number) => string; disabled?: boolean; hint?: string; onEdit?: () => void }> = ({ id, label, min, max, step, fine, log, format, disabled, hint, onEdit }) => {
  const def = PARAM_MAP[id]
  const value = useStore(s => s.project.values[id])
  const keys = useStore(s => s.project.tracks[id])
  const time = useStore(s => s.ui.time)
  const setValue = useStore(s => s.setValue)
  const animated = (keys?.length ?? 0) > 0
  const onKey = keys?.find(k => Math.abs(k.t - time) < 1 / 60)
  const shown = animated ? evaluateTrack(keys, time, def.angle === true) ?? value : value
  // the camera's position and aim have no meaningful default to reset to
  const reset = NO_RESET.has(id) ? undefined : DEFAULT_VALUES[id]
  return (
    <Row label={label ?? def.label} hint={hint}>
      <div className={`param ${disabled === true ? 'disabled' : ''}`} onPointerDown={() => getState().set(() => ({}), true)}>
        <Slider
          value={shown} min={min ?? def.min} max={max ?? def.max} step={step ?? def.step} log={log}
          disabled={disabled}
          fine={fine}
          reset={reset}
          format={format ?? (v => `${v.toFixed((step ?? def.step) >= 1 ? 0 : (step ?? def.step) >= 0.1 ? 1 : 2)}${def.unit !== '' ? ' ' + def.unit : ''}`)}
          onChange={v => { onEdit?.(); setValue(id, v, false) }}
        />
        <button
          className={`keybtn ${onKey != null ? 'on' : animated ? 'anim' : ''}`}
          title={onKey != null ? 'Remove keyframe' : 'Add keyframe at playhead'}
          onClick={e => {
            e.preventDefault()
            const st = getState()
            if (onKey != null) st.removeKeys([`${id}:${onKey.id}`])
            else st.addKey(id, time, shown)
          }}
        ><Diamond size={10} fill={onKey != null ? 'currentColor' : 'none'} /></button>
      </div>
    </Row>
  )
}
