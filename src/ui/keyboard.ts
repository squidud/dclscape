// Using the interface without a mouse.

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'

import { leave } from './motion'

/** makes a clickable row reachable with the keyboard: Tab to it, Enter to press it */
export const pressable = (press: () => void): { role: 'button'; tabIndex: 0; onClick: () => void; onKeyDown: (e: ReactKeyboardEvent) => void } =>
  ({ role: 'button', tabIndex: 0, onClick: press, onKeyDown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) press() } })

const REACHABLE = 'button, input, select, textarea, a[href], summary, [tabindex="0"]'

/**
 * Holds the keyboard inside a window while it is open, closes it with Esc (`onClose`; none: it cannot be closed now),
 * and gives the keyboard back to where it was. The window needs tabIndex={-1}.
 */
export function useWindowKeys(onClose?: () => void, open = true): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose })
  useLayoutEffect(() => {
    if (!open) return
    const win = ref.current?.closest('.modal-bg, .tour-backdrop')
    return () => leave(win)
  }, [open])
  useEffect(() => {
    const win = ref.current, was = document.activeElement
    if (!open || win == null) return
    if (!win.contains(was)) win.focus({ preventScroll: true })
    const onTop = (): boolean => [...document.querySelectorAll('[aria-modal="true"]')].at(-1) === win
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || !onTop() || document.querySelector('.ctx-menu:not(.leaving)') != null) return
      e.preventDefault() // (this window is gone before the one under it is asked: that one stays)
      close.current?.()
    }
    const onTab = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab' || !onTop()) return
      const items = [...win.querySelectorAll<HTMLElement>(REACHABLE)].filter(x => x.tabIndex >= 0 && !x.matches(':disabled') && x.checkVisibility())
      const at = document.activeElement
      if (win.contains(at) && at !== (e.shiftKey ? items[0] : items.at(-1)) && !(e.shiftKey && at === win)) return
      e.preventDefault()
      items.at(e.shiftKey ? -1 : 0)?.focus()
    }
    window.addEventListener('keydown', onTab, true)
    window.addEventListener('keydown', onEsc)
    return () => {
      window.removeEventListener('keydown', onEsc)
      window.removeEventListener('keydown', onTab, true)
      if (was instanceof HTMLElement && was.isConnected) was.focus({ preventScroll: true })
    }
  }, [open])
  return ref
}
