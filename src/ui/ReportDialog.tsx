// Report a bug: what happened, in the user's words, with the facts that help to find it. It opens GitHub's page for a
// new report, filled in; nothing leaves the computer before the user posts it there.

import { Check, Copy, ExternalLink } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FC } from 'react'
import { createPortal } from 'react-dom'
import { RESOLUTIONS } from '../lib/bodies'
import { isTauri, openLink } from '../lib/native'
import { problems, reportLink, reportText } from '../lib/problems'
import { runtime } from '../state/runtime'
import { getState } from '../state/store'
import { CloseButton, Toggle } from './controls'
import { useWindowKeys } from './keyboard'

const OPEN = 'dclscape-report'
/** opens the window from anywhere */
export const reportBug = (): void => { window.dispatchEvent(new Event(OPEN)) }

/** what was typed stays when the window is closed by accident */
let draft = ''

async function system(): Promise<string> {
  const ua = navigator.userAgent, web = /(?:Edg|Chrome|Version)\/([\d]+)/.exec(ua)?.[1]
  let os = /Mac/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Unknown system'
  const data = (navigator as unknown as { userAgentData?: { getHighEntropyValues: (k: string[]) => Promise<{ platformVersion?: string }> } }).userAgentData
  const v = await data?.getHighEntropyValues(['platformVersion']).catch(() => null)
  if (os === 'Windows' && v?.platformVersion != null) os = parseInt(v.platformVersion) >= 13 ? 'Windows 11' : 'Windows 10'
  return `${os}, web view ${web ?? 'unknown'}`
}

function card(): string {
  const gl = runtime.gl?.getContext(), info = gl?.getExtension('WEBGL_debug_renderer_info')
  const name = info != null ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : ''
  // "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002488) Direct3D11 vs_5_0 ps_5_0, D3D11)"
  return /^ANGLE \([^,]*, (?:ANGLE Metal Renderer: )?(.*?)(?: \(0x[\da-f]+\))?(?: Direct3D.*)?(?:, [^,]*)?\)$/i.exec(name)?.[1] ?? (name || 'unknown')
}

function facts(os: string, place: boolean): string[] {
  const { project: p, ui } = getState(), v = runtime.values
  return [
    `DCLScape ${__APP_VERSION__}${isTauri() ? '' : ' in a browser'}`, os, `Graphics: ${card()}`,
    `Window ${innerWidth} × ${innerHeight} at ${Math.round(devicePixelRatio * 100)}%`,
    `Shot: ${RESOLUTIONS.find(r => r.id === p.resolutionId)?.name ?? p.resolutionId}, ${p.fps} fps, ${ui.previewMode} view at ${Math.round(ui.previewScale * 100)}%, map from ${p.source.type}`,
    ...(place && v.lat != null ? [`Camera: ${v.lat.toFixed(5)}, ${v.lon.toFixed(5)}, ${Math.round(v.alt)} m, heading ${Math.round(v.heading)}°, pitch ${Math.round(v.pitch)}°, ${v.focal.toFixed(0)} mm, time of day ${v.timeOfDay.toFixed(1)}`] : []),
  ]
}

const ReportDialog: FC<{ onClose: () => void }> = ({ onClose }) => {
  const [what, setWhat] = useState(draft)
  const [place, setPlace] = useState(false)
  const [os, setOs] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [errors] = useState(problems)
  const win = useWindowKeys(onClose), box = useRef<HTMLTextAreaElement>(null), id = useId()
  useEffect(() => { void system().then(setOs); box.current?.focus() }, [])
  const list = facts(os, place), empty = what.trim() === ''

  const copy = async (): Promise<boolean> => navigator.clipboard.writeText(reportText(what, list, errors)).then(() => true, () => false)
  const send = async (): Promise<void> => {
    const { url, whole } = reportLink(what, list, errors), copied = !whole && await copy()
    openLink(url)
    setNote({ ok: true, text: `GitHub opens in your browser. Look it over there and submit it.${copied ? ' The full report is on your clipboard.' : ''}` })
  }

  return createPortal(
    <div className="modal-bg" onPointerDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal report" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Report a bug"
        onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !empty) void send() }}>
        <header><h2>Report a bug</h2><div className="spacer" /><CloseButton onClose={onClose} /></header>
        <div className="report-body">
          <label htmlFor={id}>What happened?</label>
          <textarea id={id} ref={box} rows={6} maxLength={4000} value={what} placeholder="What you did, what you expected, and what you saw instead"
            onChange={e => { draft = e.target.value; setWhat(draft); setNote(null) }} />
          <div className="report-row">
            <span>Include the camera’s position<small>Helps when it only happens in one place</small></span>
            <Toggle value={place} onChange={setPlace} />
          </div>
          <details>
            <summary>Sent along with it</summary>
            <pre className="selectable">{[...list, ...(errors.length > 0 ? ['', 'Recent errors', ...errors] : [])].join('\n')}</pre>
          </details>
          <p className="hint">Reports are public on GitHub, where you need a free account. You can add pictures there. Map keys, file names and your project are left out.</p>
        </div>
        <footer className="modal-foot">
          <button disabled={empty} onClick={() => void copy().then(ok => setNote({ ok, text: ok ? 'Copied.' : 'Could not copy the report.' }))}><Copy size={13} /> Copy</button>
          <span className={`report-note${note?.ok === false ? ' warn' : ''}`} role="status">{note != null && <>{note.ok && <Check size={13} />}{note.text}</>}</span>
          <button className="primary" disabled={empty} onClick={() => void send()}>Continue on GitHub <ExternalLink size={13} /></button>
        </footer>
      </div>
    </div>, document.body)
}

/** the window's place: over all others, so that it also opens from them */
export const ReportHost: FC = () => {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const on = (): void => setOpen(true)
    window.addEventListener(OPEN, on)
    return () => window.removeEventListener(OPEN, on)
  }, [])
  return open ? <ReportDialog onClose={() => setOpen(false)} /> : null
}
