// Pick a camera by its picture, turn it around in 3D, and see what its figures and
// colour rest on.

import { useMemo, useState, type FC } from 'react'

import { BODIES, getBody, type CameraBody, type FigureSource } from '../lib/bodies'
import { getLens } from '../lib/lenses'
import { LOOKS } from '../lib/looks'
import { getState, useStore } from '../state/store'
import { GearStage, TRADEMARKS } from './GearStage'
import { CameraThumb, buildCameraModel, cameraView } from './LensModel'
import { Chips, CloseButton, Section } from './controls'
import { useWindowKeys } from './keyboard'

/** switches the project to a camera, with its usual lens, mount and own colour */
export function mountBody(id: string): void {
  const b = getBody(id)
  getState().set(p => ({
    bodyId: id, lensId: b.defaultLens, rigId: b.defaultRig ?? p.rigId,
    ...(b.look != null ? { displayTransform: 'camera' as const } : {}),
    values: { ...p.values, focal: getLens(b.defaultLens, p.customLenses).focalMin, iso: b.baseISO },
  }))
}

/** what the camera's colour is based on */
export const lookNote = (b: CameraBody): string => b.look != null
  ? b.lookBasis ?? LOOKS[b.look].basis
  : 'No measured colour for this camera, so it shows AgX. Its footage is normally graded from log.'

const from = (s?: FigureSource): string => s === 'maker' ? ' (maker)' : s === 'lab' ? ' (lab test)' : s === 'estimate' ? ' (estimate)' : ''
const group = (b: CameraBody): string => b.medium != null ? 'period' : b.platform === 'heli' ? 'cinema' : b.platform

export const CameraLibrary: FC = () => {
  const bodyId = useStore(s => s.project.bodyId)
  const setUI = useStore(s => s.setUI)
  const [selected, setSelected] = useState(getBody(bodyId).id)
  const [filter, setFilter] = useState('all')
  const body = getBody(selected)
  const model = useMemo(() => buildCameraModel(body), [body])
  const list = BODIES.filter(b => (b.legacy !== true || b.id === bodyId) && (filter === 'all' || group(b) === filter))
  const use = (id: string): void => { mountBody(id); setUI({ cameraLibrary: false, status: `Now shooting on ${getBody(id).name}` }) }
  const win = useWindowKeys(() => setUI({ cameraLibrary: false }))
  const facts: [string, string][] = [
    ['Sensor', `${body.sensorWidth} × ${body.sensorHeight} mm`],
    ['Dynamic range', `${body.dynamicRange} stops${from(body.drBy)}`],
    ['ISO', `${body.baseISO} base, up to ${body.maxISO}`],
    ['Rolling shutter', body.readout == null ? 'Not simulated' : body.readout === 0 ? 'None (global shutter)' : `${body.readout} ms${from(body.readoutBy)}`],
    ['Lens', getLens(body.defaultLens, []).name],
    ...(body.codec != null ? [['Recording', body.codec.name] as [string, string]] : []),
  ]
  return (
    <div className="modal-bg" onPointerDown={e => { if (e.target === e.currentTarget) setUI({ cameraLibrary: false }) }}>
      <div className="modal lens-editor" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Camera library">
        <header>
          <h2>Camera Library</h2>
          <div className="spacer" />
          <CloseButton onClose={() => setUI({ cameraLibrary: false })} />
        </header>
        <div className="le-body">
          <div className="le-library">
            <Chips value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'drone', label: 'Drones' }, { value: 'fpv', label: 'Action' }, { value: 'cinema', label: 'Cinema' }, { value: 'period', label: 'Period' }]} />
            <div className="le-grid">
              {list.map(b => (
                <button key={b.id} className={`le-card ${b.id === selected ? 'on' : ''} ${b.id === bodyId ? 'mounted' : ''}`} onClick={() => setSelected(b.id)} onDoubleClick={() => use(b.id)}>
                  <CameraThumb body={b} size={200} />
                  <b>{b.name}</b>
                  <span>{b.sensorWidth} mm wide · {b.dynamicRange} stops</span>
                </button>
              ))}
            </div>
            <p className="hint">{TRADEMARKS}</p>
          </div>
          <div className="le-stage">
            <div className="le-3d"><GearStage model={model} yaw={cameraView(body.id)[0]} pitch={cameraView(body.id)[1]} /></div>
            <div className="btnrow"><button className="primary big" onClick={() => use(body.id)}>Use this camera</button></div>
          </div>
          <div className="le-params">
            <Section title={body.name}>
              {facts.map(([k, v]) => <div key={k} className="gear-fact"><span>{k}</span><b>{v}</b></div>)}
            </Section>
            <Section title="Colour">
              <p className="hint">{lookNote(body)}</p>
            </Section>
          </div>
        </div>
      </div>
    </div>
  )
}
