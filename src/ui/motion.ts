// Movement in the interface. What moves is a transform or an opacity wherever it
// can be: the browser draws those beside the page's own work, so they stay smooth
// while the 3D view keeps that busy. The looks are in motion.css.
// Nothing waits for it: a click or key works at once, whatever is still moving,
// and what is used is in its place within a fifth of a second.

import { useLayoutEffect, useRef, type RefObject } from 'react'

const still = matchMedia('(prefers-reduced-motion: reduce)')
const OUT = 'cubic-bezier(.2, .75, .25, 1)'

/** One marker that glides to the chosen one of a row of choices (`[data-glide]` in motion.css). `value`: what is chosen. */
export function useGlide<T extends HTMLElement>(value: unknown, chosen = '.on'): RefObject<T | null> {
  const ref = useRef<T>(null)
  const place = useRef(() => {})
  useLayoutEffect(() => {
    const row = ref.current
    if (row == null) return
    let wake = 0
    place.current = () => {
      const on = row.querySelector<HTMLElement>(chosen)
      row.toggleAttribute('data-none', on == null)
      if (on == null) return
      const s = row.style
      s.setProperty('--gx', `${on.offsetLeft}px`); s.setProperty('--gy', `${on.offsetTop}px`)
      s.setProperty('--gw', `${on.offsetWidth}px`); s.setProperty('--gh', `${on.offsetHeight}px`)
    }
    // the first place, and one the window's size gives, is simply there
    const settle = (): void => {
      row.dataset.glide = 'set'
      place.current()
      cancelAnimationFrame(wake)
      wake = requestAnimationFrame(() => { wake = requestAnimationFrame(() => { row.dataset.glide = 'on' }) })
    }
    settle()
    const size = new ResizeObserver(settle)
    size.observe(row)
    return () => { size.disconnect(); cancelAnimationFrame(wake) }
  }, [chosen])
  useLayoutEffect(() => { place.current() }, [value])
  return ref
}

/** The pages of a row of tabs: the new one comes in from its side, scrolled to where it was left. */
export function useTabPage(at: number): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  const was = useRef({ at, tops: [] as number[] })
  // (kept as it scrolls: once the page has changed, its height has cut it)
  useLayoutEffect(() => {
    const el = ref.current
    if (el == null) return
    const keep = (): void => { was.current.tops[was.current.at] = el.scrollTop }
    el.addEventListener('scroll', keep, { passive: true })
    return () => el.removeEventListener('scroll', keep)
  }, [])
  useLayoutEffect(() => {
    const el = ref.current, w = was.current
    if (el == null || w.at === at) return
    const side = at > w.at ? 1 : -1
    w.at = at
    el.scrollTop = w.tops[at] ?? 0
    if (!still.matches) el.animate([{ opacity: 0, transform: `translateX(${side * 8}px)` }, { opacity: 1, transform: 'none' }], { duration: 140, easing: OUT })
  }, [at])
  return ref
}

/**
 * Lets a window or menu that React takes away fade out: a dead copy of it does
 * (`.leaving` in motion.css). Call it from a layout effect's clean-up.
 */
export function leave(el: Element | null | undefined): void {
  if (!(el instanceof HTMLElement) || still.matches) return
  const copy = el.cloneNode(true) as HTMLElement
  const old = el.querySelectorAll<HTMLElement>('*'), now = copy.querySelectorAll<HTMLElement>('*')
  const tops: [HTMLElement, number][] = []
  old.forEach((o, i) => {
    const n = now[i]
    if (o.scrollTop > 0) tops.push([n, o.scrollTop])
    if (o instanceof HTMLTextAreaElement || o instanceof HTMLSelectElement || o instanceof HTMLInputElement) (n as HTMLInputElement).value = o.type === 'file' ? '' : o.value
    if (o instanceof HTMLCanvasElement && o.width > 0 && o.height > 0) (n as HTMLCanvasElement).getContext('2d')?.drawImage(o, 0, 0)
  })
  for (const n of [copy, ...now]) for (const a of ['id', 'role', 'aria-modal', 'autofocus', 'tabindex']) n.removeAttribute(a)
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  copy.classList.add('leaving')
  queueMicrotask(() => {
    if (el.isConnected) return // (only drawn anew, not gone)
    document.body.append(copy)
    for (const [n, top] of tops) n.scrollTop = top
    setTimeout(() => copy.remove(), 110)
  })
}

/** where the pointer is on the card under it, for the light that follows it */
export function followPointer(): void {
  addEventListener('pointermove', e => {
    const card = e.target instanceof Element ? e.target.closest<HTMLElement>('.preset-card, .format, .le-card') : null
    if (card == null) return
    const r = card.getBoundingClientRect()
    card.style.setProperty('--mx', `${((e.clientX - r.left) / r.width * 100).toFixed(1)}%`)
    card.style.setProperty('--my', `${((e.clientY - r.top) / r.height * 100).toFixed(1)}%`)
  }, { passive: true })
}
