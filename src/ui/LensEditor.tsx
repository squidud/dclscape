import { Canvas, useFrame } from '@react-three/fiber'
import { OrbitControls, ContactShadows } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { PMREMGenerator } from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { useEffect, useMemo, useRef, useState, type FC } from 'react'
import { Group } from 'three'

import { useStore } from '../state/store'
import { LENS_PRESETS, getLens, hexToRgb, type LensSpec } from '../lib/lenses'
import { buildLensModel, LensThumb } from './LensModel'
import { Row, Section, Segmented, Select, Slider, Toggle } from './controls'

const StudioEnv: FC = () => {
  const gl = useThree(s => s.gl)
  const scene = useThree(s => s.scene)
  useEffect(() => {
    const pm = new PMREMGenerator(gl)
    const tex = pm.fromScene(new RoomEnvironment(), 0.04).texture
    scene.environment = tex
    return () => { tex.dispose(); pm.dispose() }
  }, [gl, scene])
  return null
}

const LiveLens: FC<{ spec: LensSpec; cutaway: boolean; tstop: number }> = ({ spec, cutaway, tstop }) => {
  const model = useMemo(() => buildLensModel(spec, { cutaway, tstop }), [spec, cutaway, tstop])
  const ref = useRef<Group>(null)
  useFrame((_, dt) => { if (ref.current != null) ref.current.rotation.y += dt * 0.15 })
  useEffect(() => () => {
    model.traverse(o => { const m = o as unknown as { geometry?: { dispose: () => void }; material?: { dispose: () => void } }; m.geometry?.dispose(); m.material?.dispose() })
  }, [model])
  const L = model.userData.length as number, R = model.userData.radius as number
  const fit = 1.35 / Math.max(L, R * 2.6)
  return <group ref={ref} rotation={[0.2, -1.1, 0]} scale={fit}><primitive object={model} /></group>
}

// 2D preview of the bokeh shape and a sun flare, drawn from the same params.
const OpticsPreview: FC<{ spec: LensSpec; tstop: number }> = ({ spec, tstop }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const cv = ref.current
    if (cv == null) return
    const ctx = cv.getContext('2d')!
    const W = cv.width, H = cv.height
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
    const R = 26 * Math.min(1.4, open * 1.6 + 0.2)
    for (let i = 0; i < 18; i++) {
      const px = ((i * 97) % 100) / 100, py = ((i * 61) % 100) / 100
      const x = 30 + px * (W * 0.55 - 60), y = 30 + py * (H - 60)
      const ex = (x / W - 0.5) * 2, ey = (y / H - 0.5) * 2
      shape(x, y, R * (0.7 + ((i * 13) % 7) / 10), spec.catEye * 1.2, ex, ey, cols[i % 4], 0.45)
    }
    // flare
    const sx = W * 0.78, sy = H * 0.3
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
    ctx.fillStyle = 'rgba(255,255,255,0.5)'
    ctx.font = '11px ui-monospace, monospace'
    ctx.fillText(`BOKEH @ T${tstop.toFixed(1)}`, 10, H - 10)
    ctx.fillText('SUN FLARE', W - 80, H - 10)
  }, [spec, tstop])
  return <canvas ref={ref} width={560} height={200} className="optics-preview" />
}

type NumKey = { [K in keyof LensSpec]-?: LensSpec[K] extends number ? K : never }[keyof LensSpec]
const NUM_FIELDS: { group: string; fields: [NumKey, string, number, number, number][] }[] = [
  { group: 'Optics', fields: [['focalMin', 'Focal min (mm)', 1, 1200, 0.1], ['focalMax', 'Focal max (mm)', 1, 1200, 0.1], ['tStopMin', 'Fastest T-stop', 0.7, 8, 0.1], ['tStopMax', 'Slowest T-stop', 4, 32, 0.5], ['squeeze', 'Anamorphic squeeze', 1, 2, 0.01], ['minFocus', 'Min focus (m)', 0.05, 5, 0.01], ['breathing', 'Focus breathing', 0, 1, 0.01]] },
  { group: 'Bokeh', fields: [['irisBlades', 'Iris blades (0 = round)', 0, 18, 1], ['bladeCurvature', 'Blade curvature', 0, 1, 0.01], ['catEye', 'Cat-eye', 0, 1, 0.01], ['bokehEdge', 'Edge (soft ↔ soap bubble)', -1, 1, 0.01], ['onionRings', 'Onion rings', 0, 1, 0.01]] },
  { group: 'Character', fields: [['sharpness', 'Sharpness', 0, 1, 0.01], ['edgeSoftness', 'Edge softness', 0, 1, 0.01], ['distortion', 'Distortion (pin ↔ barrel)', -1, 1, 0.01], ['mumps', 'Anamorphic mumps', 0, 1, 0.01], ['chromaticAberration', 'Chromatic aberration', 0, 1, 0.01], ['vignette', 'Vignette', 0, 1, 0.01], ['contrast', 'Contrast', -1, 1, 0.01], ['halation', 'Halation', 0, 1, 0.01]] },
  { group: 'Flare', fields: [['flareIntensity', 'Flare intensity', 0, 2, 0.01], ['ghostCount', 'Ghosts', 0, 12, 1], ['ghostIntensity', 'Ghost intensity', 0, 1, 0.01], ['streakIntensity', 'Streak intensity', 0, 2, 0.01], ['streakLength', 'Streak length', 0, 1, 0.01], ['veilingGlare', 'Veiling glare', 0, 1, 0.01], ['starburst', 'Starburst', 0, 1, 0.01]] },
]

export const LensEditor: FC = () => {
  const project = useStore(s => s.project)
  const set = useStore(s => s.set)
  const setUI = useStore(s => s.setUI)
  const [selectedId, setSelectedId] = useState(project.lensId)
  const [filter, setFilter] = useState('all')
  const [cutaway, setCutaway] = useState(true)
  const all = [...LENS_PRESETS, ...project.customLenses]
  const spec = getLens(selectedId, project.customLenses)
  const isCustom = project.customLenses.some(l => l.id === spec.id)
  const [previewT, setPreviewT] = useState(spec.tStopMin)
  useEffect(() => setPreviewT(spec.tStopMin), [spec.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const list = all.filter(l => filter === 'all' || (filter === 'custom' ? project.customLenses.includes(l) : filter === 'drone' ? l.maker === 'Aerial' : filter === 'tiltshift' ? l.tiltMax != null || l.shiftMax != null : l.kind === filter))

  const update = (patch: Partial<LensSpec>): void => {
    if (!isCustom) return
    set(p => ({ customLenses: p.customLenses.map(l => (l.id === spec.id ? { ...l, ...patch } : l)) }), false)
  }
  const duplicate = (): void => {
    const copy: LensSpec = { ...spec, id: `custom-${Date.now().toString(36)}`, name: `${spec.name} (Custom)`, maker: spec.maker }
    set(p => ({ customLenses: [...p.customLenses, copy] }))
    setSelectedId(copy.id)
  }
  const use = (): void => {
    set(p => ({ lensId: spec.id, values: { ...p.values, focal: Math.min(spec.focalMax, Math.max(spec.focalMin, p.values.focal)), tstop: Math.max(spec.tStopMin, Math.min(spec.tStopMax, p.values.tstop)) } }))
    setUI({ lensEditor: false, status: `Mounted ${spec.name}` })
  }

  return (
    <div className="modal-bg" onPointerDown={e => { if (e.target === e.currentTarget) setUI({ lensEditor: false }) }}>
      <div className="modal lens-editor">
        <header>
          <h2>Lens Library & Editor</h2>
          <div className="spacer" />
          <button onClick={() => setUI({ lensEditor: false })}>Close</button>
        </header>
        <div className="le-body">
          <div className="le-library">
            <Segmented value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'spherical', label: 'Spherical' }, { value: 'anamorphic', label: 'Anamorphic' }, { value: 'drone', label: 'Drone' }, { value: 'tiltshift', label: 'Tilt-Shift' }, { value: 'custom', label: 'Custom' }]} />
            <div className="le-grid">
              {list.map(l => (
                <button key={l.id} className={`le-card ${l.id === selectedId ? 'on' : ''} ${l.id === project.lensId ? 'mounted' : ''}`} onClick={() => setSelectedId(l.id)} onDoubleClick={() => { setSelectedId(l.id); setTimeout(use) }}>
                  <LensThumb spec={l} size={200} />
                  <b>{l.name}</b>
                  <span>{l.kind === 'anamorphic' ? `${l.squeeze}x ana` : l.kind} · T{l.tStopMin}{l.focalMax > l.focalMin ? ` · ${l.focalMin}-${l.focalMax}mm` : ''}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="le-stage">
            <div className="le-3d">
              <Canvas camera={{ position: [0, 0.8, 6], fov: 30 }} gl={{ localClippingEnabled: true, antialias: true }}>
                <color attach="background" args={['#0b0c10']} />
                <StudioEnv />
                <directionalLight position={[-4, 2, -3]} intensity={2.5} color={spec.coatingColor} />
                <LiveLens spec={spec} cutaway={cutaway} tstop={previewT} />
                <ContactShadows position={[0, -0.9, 0]} opacity={0.5} scale={6} blur={2.4} far={2} />
                <OrbitControls enablePan={false} minDistance={2} maxDistance={9} />
              </Canvas>
              <div className="le-3d-tools">
                <Toggle value={cutaway} onChange={setCutaway} label="Cutaway" />
                <span>Iris</span>
                <Slider value={previewT} min={spec.tStopMin} max={spec.tStopMax} log step={0.1} format={v => `T${v.toFixed(1)}`} onChange={setPreviewT} />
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
            {!isCustom && <p className="hint notice">Factory preset — click <b>Duplicate to edit</b> to make your own version.</p>}
            <fieldset disabled={!isCustom}>
              <Section title="Identity">
                <Row label="Name"><input value={spec.name} onChange={e => update({ name: e.target.value })} /></Row>
                <Row label="Type"><Select value={spec.kind} onChange={k => update({ kind: k as LensSpec['kind'], squeeze: k === 'anamorphic' ? Math.max(1.33, spec.squeeze) : 1 })} options={[{ value: 'spherical', label: 'Spherical' }, { value: 'anamorphic', label: 'Anamorphic' }, { value: 'fisheye', label: 'Fisheye' }]} /></Row>
                <Row label="Tilt-shift" hint="Lets this lens tilt the plane of focus and shift the frame (Lens tab: Lens Tilt and Lens Shift)"><Toggle value={spec.tiltMax != null || spec.shiftMax != null} onChange={b => update(b ? { tiltMax: 8, shiftMax: 12 } : { tiltMax: undefined, shiftMax: undefined })} /></Row>
                {spec.tiltMax != null && <Row label="Max tilt"><Slider value={spec.tiltMax} min={1} max={15} step={0.5} onChange={v => update({ tiltMax: v })} format={v => `±${v.toFixed(1)}°`} /></Row>}
                {spec.shiftMax != null && <Row label="Max shift"><Slider value={spec.shiftMax} min={1} max={20} step={0.5} onChange={v => update({ shiftMax: v })} format={v => `±${v.toFixed(1)} mm`} /></Row>}
              </Section>
              {NUM_FIELDS.map(g => (
                <Section key={g.group} title={g.group} collapsed={g.group === 'Character'}>
                  {g.fields.map(([k, label, min, max, step]) => (
                    <Row key={k} label={label}><Slider value={spec[k]} min={min} max={max} step={step} onChange={v => update({ [k]: v } as Partial<LensSpec>)} /></Row>
                  ))}
                  {g.group === 'Flare' && (
                    <>
                      <Row label="Streak colour"><input type="color" value={spec.streakColor} onChange={e => update({ streakColor: e.target.value })} /></Row>
                      <Row label="Coating colour"><input type="color" value={spec.coatingColor} onChange={e => update({ coatingColor: e.target.value })} /></Row>
                      <Row label="Coating"><Select value={spec.coating ?? 'multi'} onChange={c => update({ coating: c as LensSpec['coating'] })} options={[{ value: 'uncoated', label: 'Uncoated (1930s)' }, { value: 'single', label: 'Single layer (1950-70s)' }, { value: 'multi', label: 'Multi-coated' }, { value: 'modern', label: 'Modern nano' }]} /></Row>
                    </>
                  )}
                </Section>
              ))}
              <Section title="Barrel Style" collapsed>
                <Row label="Finish"><Select value={spec.barrel} onChange={b => update({ barrel: b as LensSpec['barrel'] })} options={[{ value: 'black', label: 'Black anodised' }, { value: 'silver', label: 'Silver' }, { value: 'white', label: 'White' }, { value: 'bronze', label: 'Bronze vintage' }]} /></Row>
                <Row label="Accent ring"><input type="color" value={spec.accent} onChange={e => update({ accent: e.target.value })} /></Row>
              </Section>
            </fieldset>
          </div>
        </div>
      </div>
    </div>
  )
}

