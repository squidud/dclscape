import { useEffect, useRef, useState, type FC } from 'react'
import { Aperture, ArrowDown, ArrowLeft, ArrowRight, Box, Compass, Crosshair, ScanLine, X } from 'lucide-react'
import { getState } from '../state/store'

const steps = [
  {
    title: 'Find your point of view',
    copy: 'Pick a place, then move through it. Orbit to frame a shot, or fly the camera through the scene.',
    icon: Compass, mode: 'flight',
    action: 'Browse locations',
    launch: () => getState().setUI({ leftTab: 'locations' }),
  },
  {
    title: 'Make the shot yours',
    copy: 'Choose the camera, lens, and mount. Place a focus point, then key the camera at the playhead.',
    icon: Aperture, mode: 'camera',
    action: 'Open camera controls',
    launch: () => getState().setUI({ rightTab: 'camera', focusPick: true }),
  },
  {
    title: 'Add your own scan',
    copy: 'Open Splats to place a capture on the map. Choose an address, then bring photos, video, or an existing scan.',
    icon: Box, mode: 'splats',
    action: 'Open Splats',
    launch: () => getState().setUI({ leftTab: 'splats' }),
  },
] as const

export const onboardingKey = 'dclscape-workspace-tour-1'

export const Onboarding: FC<{ onClose: () => void }> = ({ onClose }) => {
  const [index, setIndex] = useState(0)
  const modal = useRef<HTMLDivElement>(null)
  const step = steps[index]
  const Icon = step.icon
  useEffect(() => {
    const last = document.activeElement
    modal.current?.focus()
    return () => { if (last instanceof HTMLElement) last.focus() }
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
            const first = buttons[0], last = buttons.at(-1)
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
            if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
          }
        }}>
        <div className="tour-visual" data-scene={step.mode} aria-hidden="true">
          <div className="tour-aura" />
          <div className="tour-floor" />
          <div className="tour-orbit tour-orbit-main" />
          <div className="tour-orbit tour-orbit-cross" />
          <div className="tour-orbit tour-orbit-horizon" />
          <div className="tour-core" key={step.mode}><Icon size={58} strokeWidth={1.2} /></div>
          <Crosshair className="tour-mark tour-mark-one" size={18} />
          <ScanLine className="tour-mark tour-mark-two" size={22} />
          <ArrowDown className="tour-mark tour-mark-three" size={18} />
          <div className="tour-lens" />
        </div>
        <div className="tour-content">
          <div className="tour-header"><span>DCLScape</span><button aria-label="Close walkthrough" onClick={onClose}><X size={18} /></button></div>
          <div className="tour-slide" key={index}>
            <h1 id="tour-title">{step.title}</h1>
            <p>{step.copy}</p>
            <button className="tour-action" onClick={() => { step.launch(); onClose() }}>{step.action}<ArrowRight size={15} /></button>
          </div>
          <div className="tour-controls">
            <div className="tour-dots" aria-label="Walkthrough steps">
              {steps.map((s, i) => <button key={s.mode} aria-label={s.title} aria-current={i === index ? 'step' : undefined} onClick={() => setIndex(i)} />)}
            </div>
            <button disabled={index === 0} onClick={() => setIndex(i => i - 1)} aria-label="Previous step"><ArrowLeft size={17} /></button>
            <button className="primary" onClick={() => index === steps.length - 1 ? onClose() : setIndex(i => i + 1)}>
              {index === steps.length - 1 ? 'Enter workspace' : 'Next'}<ArrowRight size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
