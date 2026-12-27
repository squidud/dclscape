// Drawn over Cesium ion's own pages in the "Connect Cesium" window (ion.rs): a ring around the next thing to press and
// a few words beside it, from signing up to the access token. It presses nothing, fills nothing in and agrees to
// nothing for the user. Of the form it only looks at which fields are still empty; the one thing it hands to DCLScape is
// the access token, when the user presses Cesium's copy button.
(() => {
  if (window.top !== window || window.opener || location.host !== 'ion.cesium.com' || window.__dclGuide) return
  const MAP = '2275207', MAP_PAGE = '/assetdepot/' + MAP
  const AMBER = '#f2b544'

  // ---- finding things: Cesium's pages keep parts of themselves in shadow trees
  const all = (sel, root = document, out = []) => {
    out.push(...root.querySelectorAll(sel))
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) all(sel, el.shadowRoot, out)
    return out
  }
  const shown = el => {
    if (!el || !el.isConnected) return false
    const r = el.getBoundingClientRect()
    return r.width > 3 && r.height > 3 && (el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true)
  }
  const first = (sel, root) => all(sel, root).find(shown)
  const says = (sel, text, root) => all(sel, root).find(el => text.test(el.textContent.trim()) && shown(el))

  // ---- what comes next, from what the page shows
  let note = '', waitedSince = 0, lastPath = '', sent = ''
  function next() {
    const path = location.pathname
    if (path !== lastPath) { lastPath = path; waitedSince = performance.now() }
    const waited = performance.now() - waitedSince
    if (/^\/signup/.test(path)) return signUp()
    if (/^\/signin/.test(path)) {
      const fresh = first('a[href*="signup"]'), field = all('input').find(i => shown(i) && i.type !== 'checkbox' && i.value === '')
      const go = all('form button[type="submit"]').find(shown)
      if (all('input[type="password"]').some(i => shown(i)) || !fresh) return { step: 1, at: field ?? go, text: 'Sign in with your Cesium account.' }
      return { step: 1, at: fresh, text: 'New to Cesium? Click here to make a free account.', more: 'If you have one already, just sign in.' }
    }
    if (/^\/terms-of-service/.test(path)) {
      return { step: 1, at: first('a[href*="terms-of-service"]', first('main, #applicationHost') ?? document), text: 'Cesium has new terms. Read them here.', more: 'If you agree, press Accept to go on.' }
    }
    if (/\/(account|verify|reset|forgot)/.test(path) && !/^\/account\/?$/.test(path)) {
      return { step: 1, text: 'Cesium may send you an email. Click the link in it, then go on here.', button: 'Go on', press: () => { location.href = MAP_PAGE } }
    }
    const tokensTab = first('a[href="tokens"], a[href="/tokens"]')
    if (!tokensTab && !/^\/tokens/.test(path)) return waited > 9000 ? { step: 2, text: 'Is this page empty?', button: 'Open the map’s page', press: () => { location.href = MAP_PAGE } } : null
    if (/^\/tokens/.test(path)) return token(waited)
    if (path.startsWith(MAP_PAGE)) return map(tokensTab, waited)
    if (waited < 700) return null
    // signed in, on some other page
    return { step: 2, at: first('a[href="assetdepot"], a[href="/assetdepot"]'), text: 'You’re signed in. Next, add Google’s 3D map.', button: 'Show me', press: () => { location.href = MAP_PAGE } }
  }

  function signUp() {
    const fields = all('form input').filter(shown), ticks = all('form input[type="checkbox"]').filter(i => shown(i) || shown(i.closest('label')))
    const go = all('form button[type="submit"]').filter(b => shown(b) && !b.closest('ion-oauth-buttons')).at(-1)
    const empty = fields.find(i => i.type !== 'checkbox' && i.value.trim() === '')
    if (fields.some(i => i.type === 'password')) {
      const terms = ticks.find(i => i.closest('label')?.querySelector('a[href*="terms"]') && !i.checked)
      const top = el => el.getBoundingClientRect().top
      if (empty && !(terms && top(terms) < top(empty))) return { step: 1, at: empty, text: 'Fill in this field.', more: 'What you type goes to Cesium only, not to DCLScape.' }
      if (terms) return { step: 1, at: terms.closest('label') ?? terms, text: 'Read Cesium’s terms, and tick this if you agree.' }
      return { step: 1, at: go, text: 'Click here to create your account.' }
    }
    if (empty) return { step: 1, at: empty, text: 'Type your email here.', more: 'Or use one of the buttons above. Already have an account? Sign in at the bottom.' }
    return { step: 1, at: go, text: 'Now click Next.' }
  }

  function map(tokensTab, waited) {
    const details = first('ion-premium-asset-details')
    const add = details && first('button', details.shadowRoot ?? details), open = details && first(`a[href$="/assets/${MAP}"]`, details.shadowRoot ?? details)
    if (open) note = ''
    if (open) return { step: 3, at: tokensTab, text: 'The map is in your account. Now open Access Tokens.' }
    if (add) return add.disabled ? { step: 2, at: add, text: 'One moment…' } : { step: 2, at: add, text: 'Click here to add Google’s 3D map to your account.' }
    if (waited < 5000) return null
    const row = says('td, a', /^Google Photorealistic 3D Tiles$/)
    if (row) return { step: 2, at: row, text: 'Click the map here.' }
    const search = first('input[type="search"], .premium-assets input[type="text"], input[placeholder*="earch"]')
    return { step: 2, at: search, text: 'Search for “Google Photorealistic 3D Tiles” and click it in the list.' }
  }

  const secret = () => all('textarea').find(t => t.readOnly && shown(t) && /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(t.value.trim()))
  function token(waited) {
    const t = secret()
    if (t) {
      const near = t.parentElement?.parentElement ?? t.getRootNode()
      const copy = all('svg[data-icon="copy"]', near).map(i => i.closest('button, a') ?? i).find(shown) ?? copyBeside(t)
      if (sent !== '' && sent === t.value.trim()) return { step: 3, text: 'DCLScape is checking your token…' }
      return { step: 3, at: copy ?? t, text: 'Last click: copy your token.', more: 'DCLScape picks it up by itself.', button: copy ? undefined : 'Use this token', press: send, token: true }
    }
    if (waited < 2500) return null
    const row = says('td, a, span', /^Default Token$/)
    return { step: 3, at: row ?? undefined, text: row ? 'Click Default Token.' : 'Your tokens load here in a moment.' }
  }
  const copyBeside = t => {
    const r = t.getBoundingClientRect()
    return all('button', t.getRootNode()).filter(shown).find(b => { const q = b.getBoundingClientRect(); return q.left >= r.right - 4 && q.left < r.right + 60 && q.top < r.bottom && q.bottom > r.top })
  }
  /** hands the token over: this address is never loaded, ion.rs takes it and stops there */
  function send() {
    const t = secret()
    if (!t || sent === t.value.trim()) return
    sent = t.value.trim(); note = ''
    location.href = 'https://dclscape.invalid/token#' + sent
  }
  addEventListener('click', e => {
    if (now?.token && now.at && e.isTrusted && e.composedPath().includes(now.at)) setTimeout(send, 60)
  }, true)

  // ---- drawing
  let host, ring, card, now = null, shape = ''
  const css = `
    :host { all: initial; }
    .ring, .card { position: fixed; left: 0; top: 0; box-sizing: border-box; }
    .ring { pointer-events: none; border: 2.5px solid ${AMBER}; border-radius: 10px; box-shadow: 0 0 0 9999px rgba(8, 8, 10, .24), 0 0 22px 2px rgba(242, 181, 68, .5); transition: transform .26s cubic-bezier(.2, .8, .2, 1), width .26s cubic-bezier(.2, .8, .2, 1), height .26s cubic-bezier(.2, .8, .2, 1), opacity .16s; }
    .ring::after { content: ''; position: absolute; inset: -2.5px; border: 2.5px solid ${AMBER}; border-radius: 10px; animation: out 1.7s ease-out infinite; }
    .card { pointer-events: auto; width: 286px; padding: 12px 15px 13px; border-radius: 11px; background: #131315; color: #ecebe6; border: 1px solid #3a3a41; box-shadow: 0 18px 50px -10px rgba(0, 0, 0, .6); font: 14px/1.45 'IBM Plex Sans', system-ui, sans-serif; transition: transform .26s cubic-bezier(.2, .8, .2, 1), opacity .16s; }
    .card::before { content: ''; position: absolute; width: 11px; height: 11px; background: inherit; border: 1px solid #3a3a41; border-right: 0; border-bottom: 0; }
    .card.below::before { left: var(--tip); top: -6.5px; transform: rotate(45deg); }
    .card.above::before { left: var(--tip); bottom: -6.5px; transform: rotate(225deg); }
    .card.right::before { left: -6.5px; top: var(--tip); transform: rotate(-45deg); }
    .card.left::before { right: -6.5px; top: var(--tip); transform: rotate(135deg); }
    .card.free::before { display: none; }
    .head { display: flex; justify-content: space-between; margin-bottom: 5px; font-size: 11px; color: #a3a199; }
    .head b { color: ${AMBER}; font-weight: 600; }
    .text { font-weight: 600; }
    .more, .note { margin-top: 4px; font-size: 12.5px; color: #b9b7af; }
    .note { margin: 0 0 8px; color: ${AMBER}; }
    button { margin-top: 10px; padding: 7px 13px; border: 0; border-radius: 7px; background: #ecebe6; color: #141416; font: 600 13px system-ui, sans-serif; cursor: pointer; }
    button:focus-visible { outline: 2px solid ${AMBER}; outline-offset: 2px; }
    .off { opacity: 0; pointer-events: none; }
    @keyframes out { from { transform: scale(1); opacity: .8; } 70%, to { transform: scale(1.16, 1.3); opacity: 0; } }
    @media (prefers-reduced-motion: reduce) { .ring, .card { transition: none; } .ring::after { animation: none; } }`
  function build() {
    host = document.createElement('div')
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647'
    const root = host.attachShadow({ mode: 'closed' }), sheet = new CSSStyleSheet()
    sheet.replaceSync(css); root.adoptedStyleSheets = [sheet]
    ring = document.createElement('div'); ring.className = 'ring off'
    card = document.createElement('div'); card.className = 'card off'; card.setAttribute('role', 'status')
    root.append(ring, card)
  }
  const line = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d }
  function write(n) {
    const key = JSON.stringify([n.step, n.text, n.more, n.button, note])
    if (key === shape) return
    shape = key
    const head = line('head', ''), who = document.createElement('b'), count = document.createElement('span')
    who.textContent = 'DCLScape'; count.textContent = `Step ${n.step} of 3`; head.append(who, count)
    card.replaceChildren(head, ...(note ? [line('note', note)] : []), line('text', n.text), ...(n.more ? [line('more', n.more)] : []))
    if (n.button) { const b = document.createElement('button'); b.textContent = n.button; b.addEventListener('click', () => now?.press?.()); card.append(b) }
  }
  function place() {
    if (!host) return
    if (now == null) { ring.classList.add('off'); card.classList.add('off'); return }
    const w = innerWidth, h = innerHeight, cw = 286, ch = card.offsetHeight
    let x = w - cw - 22, y = h - ch - 22, side = 'free', tip = 0
    const r = shown(now.at) ? now.at.getBoundingClientRect() : null, seen = r != null && r.bottom > 0 && r.top < h && r.right > 0 && r.left < w
    if (seen) {
      const m = 6
      ring.style.width = `${r.width + 2 * m}px`; ring.style.height = `${r.height + 2 * m}px`
      ring.style.transform = `translate(${r.left - m}px, ${r.top - m}px)`
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2, gap = 20, clamp = (v, a, b) => Math.max(a, Math.min(b, v))
      if (r.right + gap + cw < w - 8) { side = 'right'; x = r.right + gap; y = cy - 34 }
      else if (r.bottom + gap + ch < h - 8) { side = 'below'; y = r.bottom + gap; x = cx - cw / 2 }
      else if (r.left - gap - cw > 8) { side = 'left'; x = r.left - gap - cw; y = cy - 34 }
      else if (r.top - gap - ch > 8) { side = 'above'; y = r.top - gap - ch; x = cx - cw / 2 }
      x = clamp(x, 10, w - cw - 10); y = clamp(y, 10, h - ch - 10)
      tip = side === 'right' || side === 'left' ? clamp(cy - y - 6, 12, ch - 24) : clamp(cx - x - 6, 14, cw - 26)
    }
    ring.classList.toggle('off', !seen)
    card.className = `card ${side}`; card.style.setProperty('--tip', `${tip}px`)
    card.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
  }
  function look() {
    if (!document.body) return
    if (!host) build()
    if (!host.isConnected) document.documentElement.append(host)
    const was = now?.at
    now = next()
    if (now) write(now)
    // brought into view once; after that the page is the user's to scroll
    if (now?.at && now.at !== was) { const r = now.at.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) now.at.scrollIntoView({ block: 'center' }) }
    place()
  }
  setInterval(look, 200)
  addEventListener('scroll', place, true); addEventListener('resize', place)

  /** DCLScape's answers (ion.rs) */
  window.__dclGuide = {
    noMap() { sent = ''; sessionStorage.setItem('dclscape-note', 'Your token works, but the map isn’t in your account yet.'); location.href = MAP_PAGE },
    again(text) { sent = ''; note = String(text); look() },
  }
  try { note = sessionStorage.getItem('dclscape-note') ?? ''; sessionStorage.removeItem('dclscape-note') } catch { /* no storage: no note */ }
})()
