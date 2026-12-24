let done = false

/** The start-up screen (index.html) runs off the bottom of the window and is taken away. */
export function endBoot(): void {
  if (done) return
  done = true
  const el = document.getElementById('boot')
  if (el == null) return
  el.classList.add('out')
  setTimeout(() => el.remove(), 1300)
}
