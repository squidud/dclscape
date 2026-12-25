import { useEffect, useRef, useState, type FC, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, X } from 'lucide-react'
import { kbd } from '../lib/keys'

// The welcome walkthrough: five cards, each with a schematic of the real
// workspace with the area it talks about lit up, what that area is for, and
// the keys that drive it. The last card offers the hands-on tutorial.

type Area = 'top' | 'left' | 'view' | 'right' | 'time'
type Step = { title: string; lead: string; areas: Area[]; labels: Partial<Record<Area, string>>; points: ReactNode[]; keys: [string, string][] }

const steps: Step[] = [
  {
    title: 'The workspace',
    lead: 'DCLScape is a virtual drone and camera over photogrammetry of the real world. Everything you do happens in five areas.',
    areas: ['top', 'left', 'view', 'right', 'time'],
    labels: { top: 'Project · Export', left: 'Presets · Locations · Source', view: 'Camera view', right: 'Camera · Lens · Flight · Simulation · Output', time: 'Timeline' },
    points: [
      <><b>Left:</b> places to go, ready-made moves and looks, and your map key.</>,
      <><b>Right:</b> the camera body, lens and rig, flight settings, time of day and weather, output size.</>,
      <><b>Bottom:</b> the timeline, where camera keys and the playhead live.</>,
    ],
    keys: [['Ctrl S', 'Save'], ['Ctrl Z', 'Undo'], ['Ctrl M', 'Render & Export']],
  },
  {
    title: 'Go somewhere',
    lead: 'Open Locations and search for any place or address, or browse by photo. The camera goes there and the map streams in.',
    areas: ['left', 'view'],
    labels: { left: 'Locations', view: 'Orbit / First person' },
    points: [
      <>Point at a place for a larger photo. <b>Save this view</b> keeps an exact camera position for later.</>,
      <><b>Orbit view:</b> drag to move over the map, right-drag to orbit, scroll to zoom.</>,
      <><b>First person:</b> click the view to fly from the camera itself. Shift for a boost.</>,
      <>Map detail sharpens over a few seconds after each move. That is the tiles streaming, not a bug.</>,
    ],
    keys: [['Ctrl F', 'Find a place'], ['W A S D', 'Fly'], ['Q / E', 'Down / up'], ['1 2 3', 'Speed']],
  },
  {
    title: 'Frame and key the camera',
    lead: 'A shot is a set of camera keys on the timeline. DCLScape flies smoothly between them.',
    areas: ['right', 'time', 'view'],
    labels: { right: 'Camera · Lens', time: '◆ Key Camera', view: 'Frame here' },
    points: [
      <>Pick a camera and lens from their libraries on the right, modelled on real ones. The view matches the sensor, field of view and look.</>,
      <>Frame the shot, then press <b>K</b> to key it at the playhead. Move the playhead, reframe, press <b>K</b> again. Drag a key's handles in <b>Curves</b> to ease in and out.</>,
      <><b>F</b> turns on the focus tool: click anything in the view to focus there.</>,
    ],
    keys: [['K', 'Key camera'], ['F', 'Focus tool'], ['↑ / ↓', 'Next / previous key'], ['Del', 'Delete selected keys']],
  },
  {
    title: 'Or start from a move',
    lead: 'Presets build a whole move around a subject: orbits, reveals, flyovers, top-downs, heli passes and FPV dives.',
    areas: ['left', 'time'],
    labels: { left: 'Presets', time: 'Keys it adds' },
    points: [
      <>Every move flies within what a real drone or helicopter can do. If the shot is too short for the move, it tells you.</>,
      <>It starts from where the camera is now, so frame first, then apply.</>,
      <>Look presets set the camera, lens and grade for a style in one click.</>,
    ],
    keys: [['Space', 'Play / pause'], ['Home / End', 'Start / end'], [', / .', 'Step a frame']],
  },
  {
    title: 'Light it and render it',
    lead: 'Simulation sets the sun from the real date and time, plus clouds, rain, snow, traffic and city lights at night.',
    areas: ['right', 'top'],
    labels: { right: 'Simulation · Output', top: 'Still · Export' },
    points: [
      <><b>Output</b> sets resolution and frame rate. <b>Export</b> asks where to save, then renders. Stop a video early and you keep the part that's done.</>,
      <>Exports wait for full map detail on every frame, so a 4K night shot can take a while. To play back smoothly while you work, switch the view to <b>Fast</b>.</>,
      <>Help → First Shot Tutorial walks you through all of this hands-on.</>,
    ],
    keys: [['Ctrl M', 'Render & Export'], ['Ctrl Shift E', 'Export frame'], ['Ctrl O', 'Open project']],
  },
]

export const onboardingKey = 'dclscape-workspace-tour-1'

const Schematic: FC<{ areas: Area[]; labels: Partial<Record<Area, string>> }> = ({ areas, labels }) => (
  <div className="tour-schematic">
    {(['top', 'left', 'view', 'right', 'time'] as const).map(a => (
      <div key={a} className={`ts-${a}${areas.includes(a) ? ' lit' : ''}`}>
        {a === 'view' && <div className="ts-horizon" />}
        {a === 'time' && <div className="ts-keys"><i /><i /><i /></div>}
        {areas.includes(a) && labels[a] != null && <span>{labels[a]}</span>}
      </div>
    ))}
  </div>
)

export const Onboarding: FC<{ onClose: () => void; onTutorial: () => void }> = ({ onClose, onTutorial }) => {
  const [index, setIndex] = useState(0)
  const modal = useRef<HTMLDivElement>(null)
  const step = steps[index]
  const last = index === steps.length - 1
  useEffect(() => {
    const prev = document.activeElement
    modal.current?.focus()
    return () => { if (prev instanceof HTMLElement) prev.focus() }
  }, [])
  return (
    <div className="tour-backdrop">
      <div className="tour" ref={modal} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="tour-title"
        onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); onClose() }
          if (event.key === 'ArrowRight') setIndex(i => Math.min(steps.length - 1, i + 1))
          if (event.key === 'ArrowLeft') setIndex(i => Math.max(0, i - 1))
          if (event.key === 'Tab' && modal.current) {
            const buttons = [...modal.current.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
            const first = buttons[0], end = buttons.at(-1)
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); end?.focus() }
            if (!event.shiftKey && document.activeElement === end) { event.preventDefault(); first?.focus() }
          }
        }}>
        <div className="tour-visual" aria-hidden="true">
          <Schematic key={index} areas={step.areas} labels={step.labels} />
          <div className="tour-keys">
            {step.keys.map(([k, what]) => <div key={k}><kbd>{kbd(k)}</kbd><span>{what}</span></div>)}
          </div>
        </div>
        <div className="tour-content">
          <div className="tour-header"><span>{index + 1} / {steps.length}</span><button aria-label="Close walkthrough" onClick={onClose}><X size={18} /></button></div>
          <div className="tour-slide" key={index}>
            <h1 id="tour-title">{step.title}</h1>
            <p className="tour-lead">{step.lead}</p>
            <ul>{step.points.map((p, i) => <li key={i}>{p}</li>)}</ul>
          </div>
          <div className="tour-controls">
            <div className="tour-dots" aria-label="Walkthrough steps">
              {steps.map((s, i) => <button key={s.title} aria-label={s.title} aria-current={i === index ? 'step' : undefined} onClick={() => setIndex(i)} />)}
            </div>
            <button disabled={index === 0} onClick={() => setIndex(i => i - 1)} aria-label="Previous step"><ArrowLeft size={17} /></button>
            {last && <button onClick={onClose}>Just explore</button>}
            <button className="primary" onClick={() => last ? onTutorial() : setIndex(i => i + 1)}>
              {last ? 'Make my first shot' : 'Next'}<ArrowRight size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
