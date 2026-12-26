// App Settings (Ctrl+,): per-machine preferences, separate from the project.

import { Eye, EyeOff, RotateCcw } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FC, type ReactNode } from 'react'

import { DEFAULT_SETTINGS, applyUiScale, useSettings, type AppSettings } from '../state/settings'
import { getState, useStore } from '../state/store'
import { FRAME_RATES, RESOLUTIONS } from '../lib/bodies'
import { isTauri } from '../lib/native'
import { CloseButton, Segmented, Toggle } from './controls'

const Field: FC<{ label: string; children: ReactNode; title?: string }> = ({ label, children, title }) => {
  const id = useId()
  return <div className="set-row" role="group" aria-labelledby={id} title={title}><span className="set-label" id={id}>{label}</span><div className="set-ctrl">{children}</div></div>
}

/** A masked secret: shows only whether it's set; editing replaces it. Never logged. */
const SecretField: FC<{ value: string; placeholder: string; onApply: (v: string) => void }> = ({ value, placeholder, onApply }) => {
  const [draft, setDraft] = useState('')
  const [show, setShow] = useState(false)
  const apply = (): void => { const v = draft.trim(); if (v !== '') { onApply(v); setDraft('') } }
  return (
    <div className="secret">
      <input type={show ? 'text' : 'password'} value={draft} placeholder={value !== '' ? `${value.slice(0, 4)}•••• set` : placeholder}
        autoComplete="off" spellCheck={false} onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') apply() }} />
      <button className="icon" aria-label={show ? 'Hide' : 'Show'} title={show ? 'Hide' : 'Show'} onClick={() => setShow(!show)}>{show ? <EyeOff size={14} /> : <Eye size={14} />}</button>
      <button disabled={draft.trim() === ''} onClick={apply}>Set</button>
      <button disabled={value === ''} onClick={() => onApply('')}>Clear</button>
    </div>
  )
}

export const SettingsDialog: FC<{ onClose: () => void }> = ({ onClose }) => {
  const s = useSettings()
  const source = useStore(st => st.project.source)
  const ref = useRef<HTMLDivElement>(null)
  const set = (patch: Partial<AppSettings>): void => s.setSettings(patch)
  // keys live on the project source (Save strips them); not an undo step
  const setSource = (patch: Partial<typeof source>): void => getState().set(p => ({ source: { ...p.source, ...patch } }), false)

  const closeRef = useRef(onClose)
  useEffect(() => { closeRef.current = onClose })
  useEffect(() => {
    ref.current?.focus()
    // Esc closes even when focus has fallen back to the page
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape' && document.querySelector('.ctx-menu, .modal.confirm') == null) { e.stopPropagation(); closeRef.current() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="modal-bg" onPointerDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal settings" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Settings"
>
        <header><h2>Settings</h2><div className="spacer" /><CloseButton onClose={onClose} /></header>
        <div className="settings-body">
          <section>
            <h3>Interface</h3>
            <Field label="UI scale">
              <select value={s.uiScale} onChange={e => { const v = parseFloat(e.target.value); set({ uiScale: v }); void applyUiScale(v) }}>
                {[0.8, 0.9, 1, 1.1, 1.25, 1.5].map(v => <option key={v} value={v}>{Math.round(v * 100)}%</option>)}
              </select>
            </Field>
            <Field label="Units">
              <Segmented value={s.units} onChange={v => set({ units: v as AppSettings['units'] })} options={[{ value: 'metric', label: 'Metric' }, { value: 'imperial', label: 'Imperial' }]} />
            </Field>
            <Field label="Preview quality" title="Viewport render scale on start (exports always render at full quality)">
              <select value={s.previewScale} onChange={e => { const v = parseFloat(e.target.value); set({ previewScale: v }); getState().setUI({ previewScale: v }) }}>
                {[1, 0.75, 0.5, 0.35].map(v => <option key={v} value={v}>{Math.round(v * 100)}%</option>)}
              </select>
            </Field>
            <Field label="Confirm before deleting" title="Placed birds and aircraft, shots, whole tracks">
              <Toggle value={s.confirmDelete} onChange={v => set({ confirmDelete: v })} />
            </Field>
          </section>

          <section>
            <h3>Native render engine</h3>
            <Field label="Memory limit" title="The most memory a native render may use. Automatic: 60% of this computer's memory. The render pauses downloads near the limit and stops cleanly at it instead of slowing the computer down">
              <select value={s.renderRamGb ?? 0} onChange={e => set({ renderRamGb: parseFloat(e.target.value) })}>
                {[0, 8, 12, 16, 24, 32, 48, 64].map(v => <option key={v} value={v}>{v === 0 ? 'Automatic' : `${v} GB`}</option>)}
              </select>
            </Field>
            <Field label="GPU memory" title="Graphics memory a native render may use. Automatic suits most cards; set your card's size if renders stop for lack of GPU memory, or lower it if the computer stutters">
              <select value={s.renderGpuGb ?? 0} onChange={e => set({ renderGpuGb: parseFloat(e.target.value) })}>
                {[0, 4, 6, 8, 10, 12, 16, 24].map(v => <option key={v} value={v}>{v === 0 ? 'Automatic' : `${v} GB`}</option>)}
              </select>
            </Field>
          </section>
          <section>
            <h3>New projects</h3>
            <Field label="Frame rate">
              <select value={s.defaultFps} onChange={e => set({ defaultFps: parseFloat(e.target.value) })}>
                {FRAME_RATES.map(f => <option key={f} value={f}>{f} fps</option>)}
              </select>
            </Field>
            <Field label="Duration">
              <div className="unit-input">
                <input type="number" min={1} max={600} step={1} value={s.defaultDuration}
                  onChange={e => { const v = e.target.valueAsNumber; if (Number.isFinite(v)) set({ defaultDuration: Math.min(600, Math.max(1, v)) }) }} />
                <span>s</span>
              </div>
            </Field>
            <Field label="Resolution">
              <select value={s.defaultResolutionId} onChange={e => set({ defaultResolutionId: e.target.value })}>
                {RESOLUTIONS.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </Field>
          </section>

          <section>
            <h3>Files</h3>
            <Field label="Auto-save" title="Writes a timestamped copy to a &quot;DCLScape Auto-Save&quot; folder next to the project (untitled projects: the app data folder), keeping the latest 10. Your project file is only written when you save.">
              <select value={s.autosaveMinutes} onChange={e => set({ autosaveMinutes: parseFloat(e.target.value) })}>
                <option value={0}>Off</option>
                {[1, 2, 5, 10, 15].map(m => <option key={m} value={m}>Every {m} min</option>)}
              </select>
            </Field>
            <Field label="Check for updates on start">
              <div className="set-inline">
                <Toggle value={s.checkUpdates} onChange={v => set({ checkUpdates: v })} />
                {isTauri() && <button onClick={() => { window.dispatchEvent(new Event('dclscape-check-updates')); onClose() }}>Check now</button>}
              </div>
            </Field>
          </section>

          <section>
            <h3>Map access</h3>
            <Field label="Say when a place has no 3D buildings" title="Some cities, such as Dubai, are only satellite images on plain terrain in Google's map.">
              <Toggle value={s.coverageAlert} onChange={v => set({ coverageAlert: v })} />
            </Field>
            <Field label="Google Maps API key">
              <SecretField value={source.googleKey} placeholder="Paste key" onApply={v => setSource(v === '' ? { googleKey: '' } : { googleKey: v, ...(source.type === 'ion' && source.ionToken === '' ? { type: 'google' } : {}) })} />
            </Field>
            <Field label="Cesium ion token">
              <SecretField value={source.ionToken} placeholder="Paste token" onApply={v => setSource({ ionToken: v })} />
            </Field>
            <p className="muted set-note">Kept on this computer only. Never saved in project files.</p>
          </section>
        </div>
        <footer className="modal-foot">
          <button onClick={() => { s.resetSettings(); void applyUiScale(DEFAULT_SETTINGS.uiScale) }}><RotateCcw size={13} /> Restore defaults</button>
          <div className="spacer" />
          <button className="primary" onClick={onClose}>Done</button>
        </footer>
      </div>
    </div>
  )
}
