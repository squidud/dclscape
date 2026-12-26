// A small in-app confirm (themed, keyboard: Enter confirms, Esc cancels).
// Asks only when Settings › Confirm before deleting is on.

import { useEffect, useRef, useSyncExternalStore, type FC } from 'react'
import { createPortal } from 'react-dom'
import { getSettings } from '../state/settings'
import { useWindowKeys } from './keyboard'

interface Ask { message: string; ok: string; resolve: (yes: boolean) => void }
let current: Ask | null = null
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach(l => l())
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => listeners.delete(l) }

/** Resolve true to go ahead. */
export function confirmAction(message: string, ok = 'Delete'): Promise<boolean> {
  current?.resolve(false)
  return new Promise(resolve => { current = { message, ok, resolve }; emit() })
}

/** Run `action` now, or after a confirm when the setting asks for one. */
export function confirmDelete(message: string, action: () => void, ok = 'Delete'): void {
  if (!getSettings().confirmDelete) { action(); return }
  void confirmAction(message, ok).then(yes => { if (yes) action() })
}

const answer = (yes: boolean): void => { const c = current; current = null; emit(); c?.resolve(yes) }

export const ConfirmHost: FC = () => {
  const ask = useSyncExternalStore(subscribe, () => current)
  const win = useWindowKeys(() => answer(false), ask != null)
  const okRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (ask != null) okRef.current?.focus() }, [ask])
  if (ask == null) return null
  return createPortal(
    <div className="modal-bg confirm-bg" onPointerDown={e => { if (e.target === e.currentTarget) answer(false) }}>
      <div className="modal confirm" ref={win} tabIndex={-1} role="alertdialog" aria-modal="true" aria-label={ask.message}>
        <p>{ask.message}</p>
        <div className="btn-row">
          <button onClick={() => answer(false)}>Cancel</button>
          <button ref={okRef} className="danger-fill" onClick={() => answer(true)}>{ask.ok}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
