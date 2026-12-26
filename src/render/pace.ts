// Draws the view only a few times a second while a window covers it (the camera library, the lens editor, the
// settings, the export window before it starts). It went on at full speed underneath, and the blur behind the
// window was worked out again for each of its pictures: that made the window itself slow.
// An export records every sub-frame of the motion blur (camera, lens, traffic), which needs no picture either:
// drawing them took most of the time "Preparing frames" lasted.

import type { EffectComposer } from 'postprocessing'
import { runtime } from '../state/runtime'

const COVERED_MS = 250

const paced = new WeakSet<EffectComposer>()
const covers = document.getElementsByClassName('modal-bg') // keeps itself up to date

export function pace(composer: EffectComposer): void {
  if (paced.has(composer)) return
  paced.add(composer)
  const draw = composer.render.bind(composer)
  let last = 0, missed = 0
  composer.render = (dt = 0) => {
    const now = performance.now()
    if (runtime.exportUnseen) { missed += dt; return }
    if (covers.length > 0 && !runtime.exportMode && !runtime.externalClock && now - last < COVERED_MS) { missed += dt; return }
    draw(dt + missed)
    last = now
    missed = 0
  }
}
