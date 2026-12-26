// One context menu for the whole app: open it with openContextMenu(e, items)
// from any onContextMenu handler. Keyboard navigable (arrows, Home/End,
// Enter/Space, Right/Left for submenus, a letter jumps to an item), Esc or a
// click elsewhere closes it, and it always stays inside the window.
// ContextMenuHost (mounted once) also suppresses the webview's own menu
// everywhere except text fields.

import { Check, ChevronRight, type LucideIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FC } from 'react'
import { createPortal } from 'react-dom'
import { kbd } from '../lib/keys'
import { leave, useGlide } from './motion'

export interface MenuAction {
  label: string
  icon?: LucideIcon
  shortcut?: string
  disabled?: boolean
  danger?: boolean
  /** shows a check mark (radio/toggle items) */
  checked?: boolean
  onSelect?: () => void
  submenu?: MenuEntry[]
}
export type MenuEntry = MenuAction | 'sep' | null | false | undefined

interface OpenMenu { x: number; y: number; items: MenuAction[][]; title?: string; seq: number }
let seq = 0

// ---- tiny external store ------------------------------------------------------
let current: OpenMenu | null = null
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach(l => l())
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => listeners.delete(l) }

/** Clean the entry list into groups of actions split by separators. */
function groups(entries: MenuEntry[]): MenuAction[][] {
  const out: MenuAction[][] = [[]]
  for (const e of entries) {
    if (e == null || e === false) continue
    if (e === 'sep') { if (out[out.length - 1].length > 0) out.push([]); continue }
    out[out.length - 1].push(e)
  }
  return out.filter(g => g.length > 0)
}

/** Open the menu at the pointer (or at an element, for keyboard-opened menus). */
export function openContextMenu(e: { clientX: number; clientY: number; target?: EventTarget | null; preventDefault?: () => void; stopPropagation?: () => void }, entries: MenuEntry[], title?: string): void {
  // text fields keep the system menu (cut / copy / paste)
  if (isTextField(e.target ?? null)) { e.stopPropagation?.(); return }
  e.preventDefault?.()
  e.stopPropagation?.()
  const items = groups(entries)
  if (items.length === 0) return
  restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  current = { x: e.clientX, y: e.clientY, items, title, seq: ++seq }
  emit()
}

/** a menu is showing (the menu bar switches menus on hover while one is) */
export const isContextMenuOpen = (): boolean => current != null

let restoreFocus: HTMLElement | null = null
export function closeContextMenu(): void {
  if (current == null) return
  current = null
  emit()
  restoreFocus?.focus?.({ preventScroll: true })
  restoreFocus = null
}

const isTextField = (t: EventTarget | null): boolean => {
  if (!(t instanceof HTMLElement)) return false
  if (t.isContentEditable || t instanceof HTMLTextAreaElement) return true
  return t instanceof HTMLInputElement && ['text', 'search', 'number', 'password', 'url', 'email', 'tel', ''].includes(t.type)
}

// ---- rendering ----------------------------------------------------------------

const MENU_PAD = 6
/** CSS zoom on the root (UI scale in a browser): pointer and rect coordinates are zoomed, `left`/`top` are not */
const rootZoom = (): number => parseFloat(document.documentElement.style.getPropertyValue('zoom')) || 1

/** Keep a menu of size w×h at (x, y) inside the window; `alt` is where to flip to. */
function fit(x: number, y: number, w: number, h: number, altX?: number): { left: number; top: number } {
  const W = window.innerWidth, H = window.innerHeight
  let left = x, top = y
  if (left + w > W - MENU_PAD) left = altX != null ? altX - w : W - MENU_PAD - w
  if (top + h > H - MENU_PAD) top = Math.max(MENU_PAD, H - MENU_PAD - h)
  return { left: Math.max(MENU_PAD, left), top: Math.max(MENU_PAD, top) }
}

const MenuPanel: FC<{
  items: MenuAction[][]; x: number; y: number; altX?: number; title?: string; depth: number
  onClose: () => void; onBack?: () => void; focusFirst: boolean
}> = ({ items, x, y, altX, title, depth, onClose, onBack, focusFirst }) => {
  const ref = useRef<HTMLDivElement | null>(null)
  const flat = items.flat()
  const enabled = flat.map((a, i) => (a.disabled === true ? -1 : i)).filter(i => i >= 0)
  const [active, setActive] = useState<number>(focusFirst ? (enabled[0] ?? -1) : -1)
  const [sub, setSub] = useState<{ index: number; x: number; y: number; altX: number; viaKey: boolean } | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const hoverTimer = useRef<number | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (el == null) return
    const r = el.getBoundingClientRect()
    setPos(fit(x, y, r.width, r.height, altX))
  }, [x, y, altX])
  // focus once placed (a hidden element can't take focus)
  const placed = pos != null
  useEffect(() => { if (placed) ref.current?.focus({ preventScroll: true }) }, [placed])
  useEffect(() => () => { if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current) }, [])

  const glide = useGlide<HTMLDivElement>(active, '.ctx-item.active')
  // a menu that is gone, not swapped for another, fades
  useLayoutEffect(() => {
    const el = ref.current
    return () => { if (depth === 0 && current == null) leave(el) }
  }, [depth])

  const openSub = (i: number, viaKey: boolean): void => {
    const row = ref.current?.querySelector<HTMLElement>(`[data-i="${i}"]`)
    if (row == null || flat[i].submenu == null) return
    const r = row.getBoundingClientRect()
    setSub({ index: i, x: r.right - 2, y: r.top - 5, altX: r.left + 2, viaKey })
  }
  const run = (i: number): void => {
    const a = flat[i]
    if (a == null || a.disabled === true) return
    if (a.submenu != null) { openSub(i, true); return }
    onClose()
    a.onSelect?.()
  }
  const step = (dir: 1 | -1): void => {
    if (enabled.length === 0) return
    const at = enabled.indexOf(active)
    setActive(enabled[at < 0 ? (dir > 0 ? 0 : enabled.length - 1) : (at + dir + enabled.length) % enabled.length])
  }
  const onKey = (e: React.KeyboardEvent): void => {
    if (sub != null) return // the submenu has focus
    e.stopPropagation()
    const k = e.key
    if (k === 'ArrowDown') { e.preventDefault(); step(1) }
    else if (k === 'ArrowUp') { e.preventDefault(); step(-1) }
    else if (k === 'Home') { e.preventDefault(); setActive(enabled[0] ?? -1) }
    else if (k === 'End') { e.preventDefault(); setActive(enabled[enabled.length - 1] ?? -1) }
    else if (k === 'Enter' || k === ' ') { e.preventDefault(); if (active >= 0) run(active) }
    else if (k === 'ArrowRight') { e.preventDefault(); if (active >= 0 && flat[active].submenu != null) openSub(active, true) }
    else if (k === 'ArrowLeft') { e.preventDefault(); onBack?.() }
    else if (k === 'Escape') { e.preventDefault(); if (onBack != null) onBack(); else onClose() }
    else if (k === 'Tab') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
    else if (k.length === 1 && /\S/.test(k) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // jump to the next item starting with that letter
      const lower = k.toLowerCase()
      const from = Math.max(0, enabled.indexOf(active) + 1)
      const order = [...enabled.slice(from), ...enabled.slice(0, from)]
      const hit = order.find(i => flat[i].label.toLowerCase().startsWith(lower))
      if (hit != null) setActive(hit)
    } else if (!e.ctrlKey && !e.metaKey) e.preventDefault()
  }

  const subItems = sub != null ? groups(flat[sub.index].submenu ?? []) : null
  const starts = items.map((_, gi) => items.slice(0, gi).reduce((sum, g) => sum + g.length, 0))
  return (
    <>
      <div ref={el => { ref.current = el; glide.current = el }} className={pos != null ? 'ctx-menu open' : 'ctx-menu'} role="menu" aria-label={title} tabIndex={-1} data-depth={depth}
        style={pos != null ? { left: pos.left / rootZoom(), top: pos.top / rootZoom() } : { left: x / rootZoom(), top: y / rootZoom(), visibility: 'hidden' }}
        onKeyDown={onKey} onContextMenu={e => { e.preventDefault(); e.stopPropagation() }}
        onPointerDown={e => e.stopPropagation()}>
        {title != null && <div className="ctx-title">{title}</div>}
        {items.map((g, gi) => (
          <div key={gi} role="group" className="ctx-group">
            {g.map((a, j) => {
              const i = starts[gi] + j
              const Icon = a.icon
              const hasCheck = a.checked != null
              return (
                <div key={i} data-i={i} role={hasCheck ? 'menuitemcheckbox' : 'menuitem'} aria-checked={hasCheck ? a.checked : undefined}
                  aria-disabled={a.disabled === true || undefined} aria-haspopup={a.submenu != null ? 'menu' : undefined} aria-expanded={a.submenu != null ? sub?.index === i : undefined}
                  className={`ctx-item${i === active ? ' active' : ''}${a.danger === true ? ' danger' : ''}${a.disabled === true ? ' disabled' : ''}`}
                  onPointerEnter={() => {
                    if (a.disabled === true) return
                    setActive(i)
                    if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current)
                    if (a.submenu != null) { if (sub?.index !== i) hoverTimer.current = window.setTimeout(() => openSub(i, false), 140) }
                    else if (sub != null) hoverTimer.current = window.setTimeout(() => setSub(null), 200)
                  }}
                  onClick={() => run(i)}>
                  <span className="ctx-icon">{hasCheck ? (a.checked === true ? <Check size={13} strokeWidth={2.2} /> : null) : Icon != null ? <Icon size={13} strokeWidth={1.8} /> : null}</span>
                  <span className="ctx-label">{a.label}</span>
                  {a.shortcut != null && <kbd className="ctx-kbd">{kbd(a.shortcut)}</kbd>}
                  {a.submenu != null && <ChevronRight size={12} className="ctx-chev" />}
                </div>
              )
            })}
          </div>
        ))}
      </div>
      {sub != null && subItems != null && (
        <MenuPanel key={sub.index} items={subItems} x={sub.x} y={sub.y} altX={sub.altX} depth={depth + 1} focusFirst={sub.viaKey}
          onClose={onClose} onBack={() => { setSub(null); ref.current?.focus({ preventScroll: true }) }} />
      )}
    </>
  )
}

/** Mount once (renders the open menu; suppresses the webview's default menu). */
export const ContextMenuHost: FC = () => {
  const menu = useSyncExternalStore(subscribe, () => current)

  useEffect(() => {
    // Bubble phase: component handlers run first and may open our menu.
    const onCtx = (e: MouseEvent): void => {
      if (isTextField(e.target)) return
      e.preventDefault()
    }
    window.addEventListener('contextmenu', onCtx)
    return () => window.removeEventListener('contextmenu', onCtx)
  }, [])

  useEffect(() => {
    if (menu == null) return
    const outside = (e: Event): void => {
      if (e.target instanceof Element && e.target.closest('.ctx-menu') != null) return
      closeContextMenu()
    }
    const close = (): void => closeContextMenu()
    // a right-click elsewhere replaces the menu (its handler runs after this)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('wheel', outside, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('wheel', outside, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [menu])

  if (menu == null) return null
  return createPortal(
    <div className="ctx-layer">
      <MenuPanel key={menu.seq} items={menu.items} x={menu.x} y={menu.y} title={menu.title} depth={0} focusFirst={false} onClose={closeContextMenu} />
    </div>,
    document.body,
  )
}

/** Shift+F10 / the Menu key on a focused element opens its menu at the element. */
export function menuKeyOpens(e: React.KeyboardEvent<HTMLElement>, entries: () => MenuEntry[]): void {
  if (!(e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) return
  const r = e.currentTarget.getBoundingClientRect()
  openContextMenu({ clientX: r.left + 8, clientY: r.bottom - 4, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() }, entries())
}
