let done = false

/** where the start is: waiting for the view, building its graphics programs (render/buildFirst.ts), or drawing */
export const boot: { state: 'waiting' | 'building' | 'done' } = { state: 'waiting' }

/** The start-up screen (index.html) runs off the bottom of the window and is taken away. */
export function endBoot(): void {
  if (done) return
  done = true
  const el = document.getElementById('boot')
  if (el == null) return
  el.classList.add('out')
  setTimeout(() => el.remove(), 1300)
}
