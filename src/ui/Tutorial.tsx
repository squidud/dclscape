import { useEffect, useLayoutEffect, useRef, useState, type FC } from 'react'
import { ArrowLeft, Check, X } from 'lucide-react'
import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { readPose } from '../lib/geo'
import { cameraKeyTimes } from './RightPanel'
import { kbd } from '../lib/keys'

// First-shot tutorial: lights up the real control for each step and waits
// until the user has done it (watching the project state), then moves on.
// Every step can be skipped, the whole thing closed at any point, and it
// restarts from Help → First Shot Tutorial.

type Snap = { lon: number; lat: number; alt: number; heading: number; pitch: number; keys: number; tracks: unknown }
const snap = (): Snap => {
  const { project } = getState()
  // the live rig pose: orbiting and flying only reach the project when keyed
  const v = runtime.rig != null ? readPose(runtime.rig) : project.values
  return { lon: v.lon ?? 0, lat: v.lat ?? 0, alt: v.alt ?? 0, heading: v.heading ?? 0, pitch: v.pitch ?? 0, keys: cameraKeyTimes().length, tracks: project.tracks }
}
const metres = (a: Snap, b: Snap): number => {
  const k = 111320
  return Math.hypot((a.lon - b.lon) * k * Math.cos(a.lat * Math.PI / 180), (a.lat - b.lat) * k, a.alt - b.alt)
}

type Step = {
  title: string
  body: string
  /** the element to light up */
  target: string
  /** UI to open when the step starts */
  prep?: () => void
  /** true once the step is done, given the state when it started */
  done: (start: Snap, now: Snap) => boolean
}

const steps: Step[] = [
  {
    title: 'Pick a place',
    body: 'Search for a place or click a photo in Locations. The camera goes there; give the map a few seconds to sharpen.',
    target: '.panel.left',
    prep: () => getState().setUI({ leftTab: 'locations', viewMode: 'orbit' }),
    done: (a, b) => metres(a, b) > 400,
  },
  {
    title: 'Find your frame',
    body: 'In the view: drag to move over the map, right-drag to orbit, scroll to zoom. Line up an opening frame you like.',
    target: '.viewport-wrap',
    done: (a, b) => metres(a, b) > 15 || Math.abs(a.heading - b.heading) > 8 || Math.abs(a.pitch - b.pitch) > 5,
  },
  {
    title: 'Key the camera',
    body: 'Press K, or click Key Camera. That stores this framing at the playhead, the first point of your move.',
    target: '.timeline .keycam',
    prep: () => getState().setUI({ time: 0, playing: false }),
    done: (a, b) => b.keys > a.keys,
  },
  {
    title: 'Make it move',
    body: 'Drag the playhead to a later time, reframe the camera, and press K again. Or apply a move from the Presets tab on the left.',
    target: '.timeline',
    done: (a, b) => b.keys >= 2 && (b.keys > a.keys || b.tracks !== a.tracks),
  },
  {
    title: 'Watch it',
    body: 'Press Space or the play button. The camera flies smoothly through your keys.',
    target: '.timeline .play',
    done: () => getState().ui.playing,
  },
  {
    title: 'Render it',
    body: kbd('Click Export (Ctrl M). Pick a format and quality in the dialog, choose where to save it, and render. Exports wait for full map detail on every frame.'),
    target: '.topbar button.primary',
    done: () => getState().ui.exportOpen,
  },
]

export const Tutorial: FC<{ onClose: () => void }> = ({ onClose }) => {
  const [index, setIndex] = useState(0)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [complete, setComplete] = useState(false)
  const start = useRef<Snap>(snap())
  const step = steps[index]

  // a new step: open its UI, remember where things stood
  useEffect(() => {
    step.prep?.()
    start.current = snap()
  }, [step])

  // follow the target (panels resize, dialogs open) and watch for completion
  useLayoutEffect(() => {
    let raf = 0, lastCheck = 0
    const tick = (t: number): void => {
      const el = document.querySelector(step.target)
      const r = el?.getBoundingClientRect() ?? null
      setRect(prev => prev != null && r != null && prev.x === r.x && prev.y === r.y && prev.width === r.width && prev.height === r.height ? prev : r)
      if (t - lastCheck > 250) {
        lastCheck = t
        if (step.done(start.current, snap())) {
          if (index === steps.length - 1) { setComplete(true); return }
          setIndex(i => i + 1)
          return
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [step, index])

  if (complete) {
    return (
      <div className="tut-card tut-done" role="dialog" aria-label="Tutorial complete">
        <div className="tut-head"><span><Check size={14} /> Done</span><button aria-label="Close tutorial" onClick={onClose}><X size={15} /></button></div>
        <h3>That is a shot.</h3>
        <p>Keys, a preview and a render: the whole loop. From here, try the Simulation tab for time of day and weather, or a Look preset. Help → First Shot Tutorial runs this again.</p>
        <div className="tut-actions"><span /><button className="primary" onClick={onClose}>Finish</button></div>
      </div>
    )
  }

  // card beside the target, on the side with the most room
  const pad = 14, cw = 300
  let style: React.CSSProperties = { left: 24, bottom: 24 }
  if (rect != null) {
    const room = { right: innerWidth - rect.right, left: rect.left, below: innerHeight - rect.bottom, above: rect.top }
    const best = (Object.keys(room) as (keyof typeof room)[]).reduce((a, b) => room[b] > room[a] ? b : a)
    const cx = Math.min(innerWidth - cw - 12, Math.max(12, rect.left + rect.width / 2 - cw / 2))
    const cy = Math.min(innerHeight - 220, Math.max(12, rect.top + rect.height / 2 - 90))
    if (best === 'right' && room.right > cw + 2 * pad) style = { left: rect.right + pad, top: cy }
    else if (best === 'left' && room.left > cw + 2 * pad) style = { left: rect.left - pad - cw, top: cy }
    else if (best === 'below') style = { left: cx, top: Math.min(innerHeight - 220, rect.bottom + pad) }
    else if (room.above > 200) style = { left: cx, top: Math.max(12, rect.top - pad - 190) }
    else style = { left: cx, top: Math.max(12, rect.top + 12) }
  }
  return (
    <>
      {rect != null && <div className="tut-spot" style={{ left: rect.left - 4, top: rect.top - 4, width: rect.width + 8, height: rect.height + 8 }} aria-hidden="true" />}
      <div className="tut-card" style={{ ...style, width: cw }} role="dialog" aria-label={`Tutorial step ${index + 1}: ${step.title}`} key={index}>
        <div className="tut-head">
          <span>First shot · {index + 1} / {steps.length}</span>
          <button aria-label="End tutorial" title="End tutorial" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="tut-bar"><span style={{ width: `${(index / steps.length) * 100}%` }} /></div>
        <h3>{step.title}</h3>
        <p>{step.body}</p>
        <div className="tut-actions">
          <button disabled={index === 0} onClick={() => setIndex(i => i - 1)} aria-label="Previous step"><ArrowLeft size={14} /></button>
          <span className="tut-wait">Waiting for you…</span>
          <button onClick={() => index === steps.length - 1 ? setComplete(true) : setIndex(i => i + 1)}>Skip step</button>
        </div>
      </div>
    </>
  )
}
