import { useEffect, useMemo, useRef, useState, type FC } from 'react'

import { beginGesture, useStore } from '../state/store'
import { LENS_PRESETS, getLens, hexToRgb, type LensSpec } from '../lib/lenses'
import { GearStage, TRADEMARKS } from './GearStage'
import { buildLensModel, LensThumb } from './LensModel'
import { Chips, CloseButton, Row, Section, Select, Slider, Toggle } from './controls'
import { useWindowKeys } from './keyboard'

// 2D preview of the bokeh shape and a sun flare, drawn from the same params.
const OpticsPreview: FC<{ spec: LensSpec; tstop: number }> = ({ spec, tstop }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const cv = ref.current
    if (cv == null) return
    const ctx = cv.getContext('2d')!
    // drawn at the screen's own sharpness
    const W = 560, H = 200, dpr = Math.min(3, Math.max(1, (cv.clientWidth / W || 1) * window.devicePixelRatio))
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#050608'
    ctx.fillRect(0, 0, W, H)
    ctx.globalCompositeOperation = 'lighter'
    const open = spec.tStopMin / tstop
    const blades = spec.irisBlades
    const curve = Math.min(1, spec.bladeCurvature * (0.35 + 0.65 * open)) // stopped-down irises show polygons more
    const shape = (cx: number, cy: number, r: number, cat: number, ex: number, ey: number, color: string, alpha: number): void => {
      ctx.save()
      ctx.translate(cx, cy)
      ctx.beginPath()
      const n = 96
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2
        let rr = 1
        if (blades >= 3) {
          const seg = (Math.PI * 2) / blades
          const d = ((a + 0.3) % seg + seg) % seg - seg / 2
          const poly = Math.cos(Math.PI / blades) / Math.cos(d)
          rr = poly + (1 - poly) * (open > 0.9 ? 1 : curve)
        }
        let x = Math.cos(a) * rr, y = Math.sin(a) * rr
        x /= Math.sqrt(spec.squeeze); y *= Math.sqrt(spec.squeeze)
        // cat-eye: intersect with offset disc
        const ox = x + ex * cat, oy = y + ey * cat
        const L = Math.hypot(ox, oy)
        if (L > 1) { x -= ox - ox / L; y -= oy - oy / L }
        if (i === 0) ctx.moveTo(x * r, y * r); else ctx.lineTo(x * r, y * r)
      }
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 1.3)
      const e = spec.bokehEdge
      g.addColorStop(0, color.replace('A', String(alpha * (1 - Math.max(0, e) * 0.6))))
      g.addColorStop(0.75, color.replace('A', String(alpha)))
      g.addColorStop(0.95, color.replace('A', String(alpha * (1 + Math.max(0, e)))))
      g.addColorStop(1, color.replace('A', '0'))
      ctx.fillStyle = g
      ctx.fill()
      ctx.restore()
    }
    const cols = ['rgba(255,190,120,A)', 'rgba(120,180,255,A)', 'rgba(255,255,240,A)', 'rgba(255,120,90,A)']
    // lights spread over a small frame of their own, so the shapes read one by one and squash towards its edges
    const R = 21 * Math.min(1.4, open * 1.6 + 0.2)
    const FW = W * 0.6, across = 6, down = 3
    for (let i = 0; i < across * down; i++) {
      const jx = (((i * 97) % 100) / 100 - 0.5) * 0.5, jy = (((i * 61) % 100) / 100 - 0.5) * 0.4
      const x = ((i % across) + 0.5 + jx) * FW / across, y = (Math.floor(i / across) + 0.5 + jy) * (H - 18) / down
      const ex = (x / FW - 0.5) * 2, ey = (y / H - 0.5) * 2
      shape(x, y, R * (0.75 + ((i * 13) % 7) / 16), spec.catEye * 1.2, ex, ey, cols[(i * 7 + Math.floor(i / across)) % 4], 0.5)
    }
    // flare
    const sx = W * 0.82, sy = H * 0.36
    const [sr, sg, sb] = hexToRgb(spec.streakColor).map(v => Math.round(v * 255))
    const [cr, cg, cb] = hexToRgb(spec.coatingColor).map(v => Math.round(v * 255))
    if (spec.streakIntensity > 0) {
      const g = ctx.createLinearGradient(sx - W * spec.streakLength, 0, sx + W * spec.streakLength, 0)
      g.addColorStop(0, `rgba(${sr},${sg},${sb},0)`)
      g.addColorStop(0.5, `rgba(${sr},${sg},${sb},${Math.min(1, spec.streakIntensity * 0.6)})`)
      g.addColorStop(1, `rgba(${sr},${sg},${sb},0)`)
      ctx.fillStyle = g
      ctx.fillRect(sx - W * spec.streakLength, sy - 2, W * spec.streakLength * 2, 4)
    }
    const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, 40)
    glow.addColorStop(0, 'rgba(255,250,235,1)')
    glow.addColorStop(1, 'rgba(255,220,180,0)')
    ctx.fillStyle = glow
    ctx.fillRect(sx - 40, sy - 40, 80, 80)
    for (let i = 0; i < spec.ghostCount; i++) {
      const t = 0.3 + ((i * 37) % 19) / 10
      const gx = sx + (W / 2 - sx) * t, gy = sy + (H / 2 - sy) * t
      const r = 6 + ((i * 29) % 23)
      ctx.beginPath()
      ctx.ellipse(gx, gy, r / Math.max(1, spec.squeeze * 0.75), r, 0, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(${cr},${cg},${cb},${0.08 + spec.ghostIntensity * 0.25})`
      ctx.fill()
    }
    if (spec.starburst > 0 && blades >= 3) {
      const spikes = blades % 2 === 0 ? blades : blades * 2
      ctx.strokeStyle = `rgba(255,245,230,${spec.starburst * Math.min(1, tstop / 8)})`
      ctx.lineWidth = 1
      for (let i = 0; i < spikes; i++) {
        const a = (i / spikes) * Math.PI * 2 + 0.3
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + Math.cos(a) * 60, sy + Math.sin(a) * 60); ctx.stroke()
      }
    }
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = 'rgba(255,255,255,0.55)'
    ctx.font = '10px "IBM Plex Sans", system-ui, sans-serif'
    ctx.fillText(`Bokeh at T${tstop.toFixed(1)}`, 10, H - 9)
    ctx.textAlign = 'right'
    ctx.fillText('Sun flare', W - 10, H - 9)
    ctx.textAlign = 'left'
  }, [spec, tstop])
  return <canvas ref={ref} width={560} height={200} className="optics-preview" />
}

type NumKey = { [K in keyof LensSpec]-?: LensSpec[K] extends number ? K : never }[keyof LensSpec]
const NUM_FIELDS: { group: string; fields: [NumKey, string, number, number, number][] }[] = [
  { group: 'Optics', fields: [['focalMin', 'Focal min (mm)', 1, 1200, 0.1], ['focalMax', 'Focal max (mm)', 1, 1200, 0.1], ['tStopMin', 'Fastest T-stop', 0.7, 8, 0.1], ['tStopMax', 'Slowest T-stop', 4, 32, 0.5], ['squeeze', 'Squeeze', 1, 2, 0.01], ['minFocus', 'Min focus (m)', 0.05, 5, 0.01], ['breathing', 'Focus breathing', 0, 1, 0.01]] },
  { group: 'Bokeh', fields: [['irisBlades', 'Iris blades', 0, 18, 1], ['bladeCurvature', 'Blade curvature', 0, 1, 0.01], ['catEye', 'Cat-eye', 0, 1, 0.01], ['bokehEdge', 'Edge', -1, 1, 0.01], ['onionRings', 'Onion rings', 0, 1, 0.01]] },
  { group: 'Character', fields: [['sharpness', 'Sharpness', 0, 1, 0.01], ['edgeSoftness', 'Edge softness', 0, 1, 0.01], ['distortion', 'Distortion', -1, 1, 0.01], ['mumps', 'Anamorphic mumps', 0, 1, 0.01], ['chromaticAberration', 'Chromatic aberration', 0, 1, 0.01], ['vignette', 'Vignette', 0, 1, 0.01], ['contrast', 'Contrast', -1, 1, 0.01], ['halation', 'Halation', 0, 1, 0.01]] },
  { group: 'Flare', fields: [['flareIntensity', 'Flare intensity', 0, 2, 0.01], ['ghostCount', 'Ghosts', 0, 12, 1], ['ghostIntensity', 'Ghost intensity', 0, 1, 0.01], ['streakIntensity', 'Streak intensity', 0, 2, 0.01], ['streakLength', 'Streak length', 0, 1, 0.01], ['veilingGlare', 'Veiling glare', 0, 1, 0.01], ['starburst', 'Starburst', 0, 1, 0.01]] },
]

const FIELD_HINTS: Partial<Record<NumKey, string>> = {
  squeeze: 'How much an anamorphic lens squeezes the picture sideways (1 = not at all)',
  irisBlades: 'Blades of the iris; 0 is a perfectly round one',
  bokehEdge: 'Below 0 the edges of blurred lights are soft, above 0 they are bright rings like soap bubbles',
  distortion: 'Below 0 straight lines bend inwards (pincushion), above 0 outwards (barrel)',
  mumps: 'Faces get wider when they come close, as with old anamorphic lenses',
}

export const LensEditor: FC = () => {
  const project = useStore(s => s.project)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const [selectedId, setSelectedId] = useState(project.lensId)
  const [filter, setFilter] = useState('all')
  const [cutaway, setCutaway] = useState(false)
  const all = [...LENS_PRESETS.filter(l => l.legacy !== true || l.id === project.lensId), ...project.customLenses]
  const spec = getLens(selectedId, project.customLenses)
  const isCustom = project.customLenses.some(l => l.id === spec.id)
  const [previewT, setPreviewT] = useState(spec.tStopMin)
  useEffect(() => setPreviewT(spec.tStopMin), [spec.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const model = useMemo(() => buildLensModel(spec, { cutaway, tstop: previewT }), [spec, cutaway, previewT])
  const list = all.filter(l => filter === 'all' || (filter === 'custom' ? project.customLenses.includes(l) : filter === 'drone' ? ['drone', 'gimbal', 'action'].includes(l.housing ?? '') : filter === 'tiltshift' ? l.tiltMax != null || l.shiftMax != null : l.kind === filter))

  const update = (patch: Partial<LensSpec>): void => {
    if (!isCustom) return
    set(p => ({ customLenses: p.customLenses.map(l => (l.id === spec.id ? { ...l, ...patch } : l)) }))
  }
  const duplicate = (): void => {
    const copy: LensSpec = { ...spec, basis: undefined, legacy: undefined, id: `custom-${Date.now().toString(36)}`, name: `${spec.name} (Custom)`, maker: 'Custom' }
    set(p => ({ customLenses: [...p.customLenses, copy] }))
    setSelectedId(copy.id)
  }
  const win = useWindowKeys(() => setUI({ lensEditor: false }))
  const use = (): void => {
    set(p => ({ lensId: spec.id, values: { ...p.values, focal: Math.min(spec.focalMax, Math.max(spec.focalMin, p.values.focal)), tstop: Math.max(spec.tStopMin, Math.min(spec.tStopMax, p.values.tstop)) } }))
    setUI({ lensEditor: false, status: `Mounted ${spec.name}` })
  }

  return (
    <div className="modal-bg" onPointerDown={e => { if (e.target === e.currentTarget) setUI({ lensEditor: false }) }}>
      <div className="modal lens-editor" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Lens editor">
        <header>
          <h2>Lens Library & Editor</h2>
          <div className="spacer" />
          <CloseButton onClose={() => setUI({ lensEditor: false })} />
        </header>
        <div className="le-body">
          <div className="le-library">
            <Chips value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'spherical', label: 'Spherical' }, { value: 'anamorphic', label: 'Anamorphic' }, { value: 'drone', label: 'Drone' }, { value: 'tiltshift', label: 'Tilt-Shift' }, { value: 'custom', label: 'Custom' }]} />
            <div className="le-grid">
              {list.map(l => (
                <button key={l.id} className={`le-card ${l.id === selectedId ? 'on' : ''} ${l.id === project.lensId ? 'mounted' : ''}`} onClick={() => setSelectedId(l.id)} onDoubleClick={() => { setSelectedId(l.id); setTimeout(use) }}>
                  <LensThumb spec={l} size={200} />
                  <b>{l.name}</b>
                  <span>{l.kind === 'anamorphic' ? `${l.squeeze}x ana` : l.kind} · T{l.tStopMin}{l.focalMax > l.focalMin ? ` · ${l.focalMin}-${l.focalMax}mm` : ''}</span>
                </button>
              ))}
            </div>
            <p className="hint">{TRADEMARKS}</p>
          </div>
          <div className="le-stage">
            <div className="le-3d">
              <GearStage model={model} yaw={cutaway ? 1.25 : 0.95} />
              <div className="le-3d-tools">
                <Toggle value={cutaway} onChange={setCutaway} label="Cutaway" />
                <span>Iris</span>
                <Slider label="Iris" value={previewT} min={spec.tStopMin} max={spec.tStopMax} log step={0.1} format={v => `T${v.toFixed(1)}`} onChange={setPreviewT} />
              </div>
            </div>
            <OpticsPreview spec={spec} tstop={previewT} />
            <div className="btnrow">
              <button className="primary big" onClick={use}>Mount this lens</button>
              <button onClick={duplicate}>Duplicate to edit</button>
              {isCustom && <button className="danger" onClick={() => { set(p => ({ customLenses: p.customLenses.filter(l => l.id !== spec.id), lensId: p.lensId === spec.id ? LENS_PRESETS[0].id : p.lensId })); setSelectedId(LENS_PRESETS[0].id) }}>Delete</button>}
            </div>
          </div>
          <div className="le-params">
            {spec.basis != null && <p className="hint">{spec.basis}</p>}
            {!isCustom && <p className="hint notice">A built-in lens. <b>Duplicate to edit</b> makes your own version of it.</p>}
            <fieldset disabled={!isCustom}>
              <Section title="Identity">
                <Row label="Name"><input value={spec.name} onFocus={() => beginGesture('focusout')} onChange={e => update({ name: e.target.value })} /></Row>
                <Row label="Type"><Select value={spec.kind} onChange={k => update({ kind: k as LensSpec['kind'], squeeze: k === 'anamorphic' ? Math.max(1.33, spec.squeeze) : 1 })} options={[{ value: 'spherical', label: 'Spherical' }, { value: 'anamorphic', label: 'Anamorphic' }, { value: 'fisheye', label: 'Fisheye' }]} /></Row>
                <Row label="Tilt-shift" hint="Lets this lens tilt the plane of focus and shift the frame (Lens tab: Lens Tilt and Lens Shift)"><Toggle value={spec.tiltMax != null || spec.shiftMax != null} onChange={b => update(b ? { tiltMax: 8, shiftMax: 12 } : { tiltMax: undefined, shiftMax: undefined })} /></Row>
                {spec.tiltMax != null && <Row label="Max tilt"><Slider value={spec.tiltMax} min={1} max={15} step={0.5} onChange={v => update({ tiltMax: v })} format={v => `±${v.toFixed(1)}°`} /></Row>}
                {spec.shiftMax != null && <Row label="Max shift"><Slider value={spec.shiftMax} min={1} max={20} step={0.5} onChange={v => update({ shiftMax: v })} format={v => `±${v.toFixed(1)} mm`} /></Row>}
              </Section>
              {NUM_FIELDS.map(g => (
                <Section key={g.group} title={g.group} collapsed={g.group === 'Character'}>
                  {g.fields.map(([k, label, min, max, step]) => (
                    <Row key={k} label={label} hint={FIELD_HINTS[k]}><Slider value={spec[k]} min={min} max={max} step={step} onChange={v => update({ [k]: v } as Partial<LensSpec>)} /></Row>
                  ))}
                  {g.group === 'Flare' && (
                    <>
                      <Row label="Streak colour"><input type="color" onClick={() => beginGesture('focusout')} value={spec.streakColor} onChange={e => update({ streakColor: e.target.value })} /></Row>
                      <Row label="Coating colour"><input type="color" onClick={() => beginGesture('focusout')} value={spec.coatingColor} onChange={e => update({ coatingColor: e.target.value })} /></Row>
                      <Row label="Coating"><Select value={spec.coating ?? 'multi'} onChange={c => update({ coating: c as LensSpec['coating'] })} options={[{ value: 'uncoated', label: 'Uncoated (1930s)' }, { value: 'single', label: 'Single layer (1950-70s)' }, { value: 'multi', label: 'Multi-coated' }, { value: 'modern', label: 'Modern nano' }]} /></Row>
                    </>
                  )}
                </Section>
              ))}
              <Section title="Barrel Style" collapsed>
                <Row label="Finish"><Select value={spec.barrel} onChange={b => update({ barrel: b as LensSpec['barrel'] })} options={[{ value: 'black', label: 'Black anodised' }, { value: 'silver', label: 'Silver' }, { value: 'white', label: 'White' }, { value: 'bronze', label: 'Bronze vintage' }]} /></Row>
                <Row label="Accent ring"><input type="color" onClick={() => beginGesture('focusout')} value={spec.accent} onChange={e => update({ accent: e.target.value })} /></Row>
              </Section>
            </fieldset>
          </div>
        </div>
      </div>
    </div>
  )
}

