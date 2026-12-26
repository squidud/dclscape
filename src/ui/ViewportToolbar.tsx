import type { FC, ReactNode } from 'react'

import { useGlide } from './motion'
import {
  Aperture, Box, Focus, Crosshair, MonitorCog, Gauge, Grid3x3, Layers, Orbit, Plane, ScanEye, Sun, Waves, Zap,
} from 'lucide-react'

import { useStore, type Overlay, type PreviewMode, type ViewMode } from '../state/store'
import { useUi } from './live'

interface Opt<T extends string> { value: T; label: string; icon: ReactNode; title: string }

const MODES: Opt<PreviewMode>[] = [
  { value: 'final', label: 'Final', icon: <Sun size={14} />, title: 'Full render: physical sky, volumetric clouds, lens and sensor' },
  { value: 'fast', label: 'Fast', icon: <Zap size={14} />, title: 'Lit, no volumetric clouds or road and rail traffic, cheaper lens blur: smooth editing' },
  { value: 'unlit', label: 'Unlit', icon: <Box size={14} />, title: 'Raw scan albedo, no lighting or atmosphere' },
  { value: 'normals', label: 'Normals', icon: <Layers size={14} />, title: 'Surface normals' },
  { value: 'depth', label: 'Depth', icon: <Waves size={14} />, title: 'Distance from camera (log)' },
  { value: 'wire', label: 'Wire', icon: <Grid3x3 size={14} />, title: 'Mesh wireframe' },
]

const OVERLAYS: Opt<Overlay>[] = [
  { value: 'none', label: 'Clean', icon: <ScanEye size={14} />, title: 'No monitoring overlay' },
  { value: 'falsecolor', label: 'False colour', icon: <Gauge size={14} />, title: 'Exposure in stops from 18% grey: green = middle grey, pink = +1, yellow/red = clipping, blue/purple = crushed' },
  { value: 'zebra', label: 'Zebras', icon: <Aperture size={14} />, title: 'Stripes over 95% (clipping) and 70–80% (bright skin/sky)' },
  { value: 'peaking', label: 'Peaking', icon: <Crosshair size={14} />, title: 'Focus peaking: red edges are in focus' },
]

const VIEWS: Opt<ViewMode>[] = [
  { value: 'orbit', label: 'Orbit', icon: <Orbit size={14} />, title: 'Set-up view: orbit/pan/zoom around the scene' },
  { value: 'fpv', label: 'First person', icon: <Plane size={14} />, title: 'Fly the rig from the camera (click the view to capture the mouse)' },
]

function Seg<T extends string>({ value, options, onChange, compact }: { value: T; options: Opt<T>[]; onChange: (v: T) => void; compact?: boolean }): ReactNode {
  const row = useGlide<HTMLDivElement>(value)
  return (
    <div className="vt-seg" ref={row}>
      {options.map(o => (
        <button key={o.value} className={o.value === value ? 'on' : ''} title={o.title} onClick={() => onChange(o.value)}>
          {o.icon}{!compact && <span>{o.label}</span>}
        </button>
      ))}
    </div>
  )
}

export const ViewportToolbar: FC = () => {
  const ui = useUi()
  const setUI = useStore(s => s.setUI)
  return (
    <div className="viewport-toolbar">
      <Seg value={ui.viewMode} options={VIEWS} onChange={v => setUI({ viewMode: v })} />
      <div className="vt-seg">
        <button className={ui.focusPick ? 'on' : ''} title="Focus tool (F): click the view to focus there. In AF it moves the autofocus point; in MF it pulls focus to the clicked distance." onClick={() => setUI({ focusPick: !ui.focusPick })}><Focus size={14} /><span>Focus</span></button>
      </div>
      <div className="vt-spacer" />
      <Seg value={ui.previewMode} options={MODES} onChange={v => setUI({ previewMode: v })} />
      <Seg value={ui.overlay} options={OVERLAYS} onChange={v => setUI({ overlay: v })} compact />
      <label className="vt-scale" title="Viewport render scale (exports always render at full quality)">
        <MonitorCog size={14} />
        <select value={ui.previewScale} onChange={e => setUI({ previewScale: parseFloat(e.target.value) })}>
          <option value={1}>100%</option>
          <option value={0.75}>75%</option>
          <option value={0.5}>50%</option>
          <option value={0.35}>35%</option>
        </select>
      </label>
    </div>
  )
}
