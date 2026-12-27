// Connecting a map, step by step. For Cesium the desktop app opens the real site in a window of its own and points at
// the buttons there (src-tauri/src/ion.rs, ion_guide.js). Google doesn't allow signing in inside other apps, so its pages
// open in the web browser with drawings of them here; Cesium can be done that way too. The key is always checked first.
// "Use my own tiles" goes past all of that.
// Shown before the walkthrough on the first start, and any time from Help → Connect a Map or the empty view.

import { ArrowLeft, ArrowRight, Check as Tick, Copy, ExternalLink, X } from 'lucide-react'
import { useEffect, useRef, useState, type FC, type ReactNode } from 'react'
import { checkGoogle, checkIon, checkTiles, ION_GOOGLE_TILES, kindOfKey, type Check, type KeyKind } from '../lib/mapAccess'
import { cesiumSite, isTauri, openLink } from '../lib/native'
import { getState, needsMap } from '../state/store'
import { goToPlace } from './goTo'
import { useWindowKeys } from './keyboard'
import { Schematic } from './Schematic'

const OPEN = 'dclscape-connect-map'
type Route = 'ion' | 'google' | 'own'
/** opens the setup from anywhere, straight at one way of connecting if given */
export const connectMap = (route?: Route): void => { window.dispatchEvent(new CustomEvent(OPEN, { detail: route })) }
export const onConnectMap = (run: () => void): (() => void) => {
  const f = (e: Event): void => { const r = (e as CustomEvent<Route | undefined>).detail; at.route = r ?? at.route; if (r != null) at.step = 0; run() }
  window.addEventListener(OPEN, f)
  return () => window.removeEventListener(OPEN, f)
}
/** where the user was: closing the window by accident loses nothing */
const at: { route: Route | null; step: number; opened: Set<string>; /** Cesium in the web browser rather than in our window */ browser: boolean } = { route: null, step: 0, opened: new Set(), browser: false }

// ---- the pages, drawn: only what helps to find the button ------------------------

/** the number of an instruction, on the thing it is about */
const Mark: FC<{ n: number }> = ({ n }) => <b className="ms-n">{n}</b>
const Page: FC<{ url: string; tabs?: string[]; tab?: string; children: ReactNode }> = ({ url, tabs, tab, children }) => (
  <div className="ms-page">
    <div className="ms-url"><i /><i /><i /><span>{url}</span></div>
    {tabs != null && <div className="ms-tabs">{tabs.map(t => <span key={t} className={t === tab ? 'on' : ''}>{t}</span>)}</div>}
    <div className="ms-body">{children}</div>
  </div>
)
const ION_TABS = ['My Assets', 'Asset Depot', 'Access Tokens', 'Usage']

interface Step { title: string; lead: string; open?: { label: string; url: string }; points: ReactNode[]; /** the last step: a field for the key */ paste?: { label: string; hint: string }; picture: ReactNode; note?: ReactNode }

const ROUTES: Record<Route, { name: string; steps: Step[] }> = {
  ion: {
    name: 'Cesium ion',
    steps: [
      {
        title: 'Create a free account',
        lead: 'Cesium ion brings Google’s 3D map to DCLScape. The page opens in your web browser. Come back here when you’re signed in.',
        open: { label: 'Open Cesium’s sign-up page', url: 'https://ion.cesium.com/signup' },
        points: [
          <>Type your email, or use an account you already have, such as Google or GitHub.</>,
          <>Click <b>Next</b> and fill in the rest. If Cesium emails you a link, click it to confirm your address.</>,
        ],
        picture: (
          <Page url="ion.cesium.com/signup">
            <div className="ms-card">
              <strong>Sign up</strong>
              <div className="ms-row"><span className="ms-bar" /><span className="ms-bar" /></div>
              <small>Sign up with Email</small>
              <div className="ms-hit"><span className="ms-field">you@example.com</span><Mark n={1} /></div>
              <div className="ms-hit fit"><span className="ms-btn">Next</span><Mark n={2} /></div>
            </div>
          </Page>
        ),
      },
      {
        title: 'Add Google’s 3D map',
        lead: 'Your account starts without it. Adding it takes one click.',
        open: { label: 'Open the map’s page', url: `https://ion.cesium.com/assetdepot/${ION_GOOGLE_TILES}` },
        points: [
          <>You should see <b>Google Photorealistic 3D Tiles</b>. If not, open <b>Asset Depot</b> and search for it.</>,
          <>Click <b>Add to my assets</b>, and accept Google’s terms if you’re asked and agree with them.</>,
        ],
        picture: (
          <Page url="ion.cesium.com/assetdepot" tabs={ION_TABS} tab="Asset Depot">
            <div className="ms-split">
              <div>
                <strong>Asset Depot</strong>
                <span className="ms-line" />
                <div className="ms-hit"><span className="ms-item on">Google Photorealistic 3D Tiles</span><Mark n={1} /></div>
                <span className="ms-line" /><span className="ms-line" />
              </div>
              <div>
                <span className="ms-thumb" />
                <span className="ms-line" /><span className="ms-line short" />
                <div className="ms-hit fit"><span className="ms-btn">Add to my assets</span><Mark n={2} /></div>
              </div>
            </div>
          </Page>
        ),
      },
      {
        title: 'Copy your token',
        lead: 'The token is a long password that lets DCLScape load the map from your account.',
        open: { label: 'Open Access Tokens', url: 'https://ion.cesium.com/tokens' },
        points: [
          <>Click <b>Default Token</b> in the list.</>,
          <>Click the copy button beside the long token.</>,
          <>Paste it here. It’s checked right away.</>,
        ],
        paste: { label: 'Cesium ion access token', hint: 'eyJ…' },
        picture: (
          <Page url="ion.cesium.com/tokens" tabs={ION_TABS} tab="Access Tokens">
            <div className="ms-split">
              <div>
                <strong>Access Tokens</strong>
                <div className="ms-hit"><span className="ms-item on">Default Token</span><Mark n={1} /></div>
                <span className="ms-line" /><span className="ms-line" />
              </div>
              <div>
                <strong>Default Token</strong>
                <small>Token</small>
                <div className="ms-hit fit end"><span className="ms-token">eyJhbGciOiJIUzI1NiIsInR5cCI6…</span><span className="ms-copy"><Copy size={13} /></span><Mark n={2} /></div>
                <span className="ms-line" /><span className="ms-line short" />
              </div>
            </div>
          </Page>
        ),
      },
    ],
  },
  google: {
    name: 'Google Maps key',
    steps: [
      {
        title: 'Turn on the Map Tiles API',
        lead: 'This uses your own Google Cloud project. Google asks for a billing account and may charge for heavy use.',
        open: { label: 'Open the Map Tiles API page', url: 'https://console.cloud.google.com/apis/library/tile.googleapis.com' },
        points: [
          <>Sign in, then choose a project at the top or create one.</>,
          <>Click <b>Enable</b>. If it says <b>Manage</b>, it’s already on.</>,
        ],
        note: 'If your Google Cloud account is billed in the European Economic Area, Google doesn’t offer this map there. Use Cesium ion instead.',
        picture: (
          <Page url="console.cloud.google.com">
            <div className="ms-hit fit"><span className="ms-field">My project ▾</span><Mark n={1} /></div>
            <div className="ms-card wide">
              <strong>Map Tiles API</strong>
              <span className="ms-line" /><span className="ms-line short" />
              <div className="ms-hit fit"><span className="ms-btn">Enable</span><Mark n={2} /></div>
            </div>
          </Page>
        ),
      },
      {
        title: 'Create a key',
        lead: 'The key lets DCLScape load the map through your project.',
        open: { label: 'Open Keys & Credentials', url: 'https://console.cloud.google.com/google/maps-apis/credentials' },
        points: [
          <>Click <b>Create credentials</b>, then <b>API key</b>.</>,
          <>Copy the key that appears.</>,
          <>Paste it here. It’s checked right away.</>,
        ],
        paste: { label: 'Google Maps API key', hint: 'AIza…' },
        picture: (
          <Page url="console.cloud.google.com">
            <div className="ms-row top"><strong>Keys &amp; Credentials</strong><div className="ms-hit fit"><span className="ms-btn">+ Create credentials</span><Mark n={1} /></div></div>
            <span className="ms-line" />
            <div className="ms-card wide">
              <strong>API key created</strong>
              <div className="ms-hit fit end"><span className="ms-token">AIzaSy…</span><span className="ms-copy"><Copy size={13} /></span><Mark n={2} /></div>
            </div>
          </Page>
        ),
      },
    ],
  },
  own: {
    name: 'My own tiles',
    steps: [
      {
        title: 'Use your own tiles',
        lead: 'Any 3D Tiles set on a web server works, a local one too. No account and no key.',
        points: [
          <>Find the main file of your tiles. It’s usually called <b>tileset.json</b>.</>,
          <>Paste its web address here. It’s checked right away.</>,
        ],
        paste: { label: 'Address of your tiles', hint: 'https://…/tileset.json' },
        note: 'You can fly, key and play back shots over your own tiles. Exporting a still or a video only works with Google’s 3D map.',
        picture: (
          <Page url="https://…/my-city/tileset.json">
            <strong>my-city</strong>
            <div className="ms-hit"><span className="ms-item on">tileset.json</span><Mark n={1} /></div>
            <span className="ms-item">tiles/0.glb</span><span className="ms-item">tiles/1.glb</span><span className="ms-item">tiles/2.glb</span>
          </Page>
        ),
      },
    ],
  },
}

const CHOICES: { route: Route; name: string; what: string; tag?: string }[] = [
  { route: 'ion', name: 'Cesium ion', tag: 'Recommended', what: 'Google’s 3D map of the world. Free account for personal projects, no credit card.' },
  { route: 'google', name: 'Google Maps key', what: 'The same map through your own Google Cloud project. Needs a billing account.' },
  { route: 'own', name: 'Use my own tiles', what: 'You have a 3D Tiles address already. Skips the sign-up. For viewing only: exports need Google’s map.' },
]

/** what can't be right is said here, and never sent anywhere */
function wrongKind(route: Route, text: string, kind: KeyKind | null): string | null {
  if (route === 'own') return kind === 'url' ? null : kind != null ? 'This is a key, not an address. Go back and choose the service it belongs to.' : 'This isn’t a web address. It should start with https://'
  if (kind === 'ion' || kind === 'google') return null
  if (kind === 'url') return 'This is a web address, not a key. For your own tiles, go back and choose Use my own tiles.'
  if (route === 'ion') return text.startsWith('eyJ') ? 'Part of the token is missing. Copy it again with the copy button.' : 'This isn’t an access token. A token starts with eyJ and is very long.'
  return /^[\w.-]{30,}$/.test(text) ? null : 'This isn’t a Google key. A key is about 39 letters and numbers and usually starts with AIza.'
}

function use(kind: KeyKind, text: string, place?: { lon: number; lat: number; size: number } | null): void {
  // like the fields in Settings: not a step to undo
  getState().set(p => ({ source: { ...p.source, ...(kind === 'ion' ? { type: 'ion', ionToken: text, ionAsset: ION_GOOGLE_TILES } : kind === 'google' ? { type: 'google', googleKey: text } : { type: 'url', url: text }) } }), false)
  if (place != null) goToPlace({ name: 'Your tiles', detail: new URL(text).host, kind: 'tiles', lon: place.lon, lat: place.lat, size: place.size })
}

const Paste: FC<{ route: Route; field: { label: string; hint: string }; onDone: (kind: KeyKind, placed: boolean) => void; onBack?: () => void }> = ({ route, field, onDone, onBack }) => {
  const [text, setText] = useState('')
  const [checking, setChecking] = useState(false)
  const [bad, setBad] = useState<Exclude<Check, { ok: true }> | null>(null)
  const run = useRef(0)
  useEffect(() => () => { run.current++ }, [])
  const kind = kindOfKey(text) ?? (route === 'own' ? 'url' : route)
  const check = async (value: string): Promise<void> => {
    const t = value.trim(), k = kindOfKey(t), wrong = wrongKind(route, t, k), mine = ++run.current
    if (t === '') return
    if (wrong != null) { setChecking(false); setBad({ ok: false, why: 'key', text: wrong }); return }
    setBad(null); setChecking(true)
    const what = k ?? (route === 'own' ? 'url' : route)
    const r = await (what === 'ion' ? checkIon(t) : what === 'google' ? checkGoogle(t) : checkTiles(t))
    if (mine !== run.current) return
    setChecking(false)
    if (!r.ok) { setBad(r); return }
    use(what, t, r.place)
    onDone(what, what !== 'url' || r.place != null)
  }
  return (
    <form className="ms-paste" onSubmit={e => { e.preventDefault(); void check(text) }}>
      <div className="ms-field-row">
        <input type={route === 'own' ? 'text' : 'password'} aria-label={field.label} placeholder={field.hint} value={text} autoComplete="off" spellCheck={false} autoFocus aria-invalid={bad != null}
          onChange={e => { run.current++; setChecking(false); setBad(null); setText(e.target.value) }}
          onPaste={e => {
            const t = e.clipboardData.getData('text').trim()
            if (t === '' || /\s/.test(t)) return
            e.preventDefault(); setText(t); void check(t)
          }} />
        <button className="primary" disabled={text.trim() === '' || checking}>{checking ? 'Checking…' : 'Connect'}</button>
      </div>
      <p className={`ms-said${bad != null ? ' bad' : ''}`} role="status">
        {bad?.text ?? (route === 'own' ? 'The address is saved with your project.' : 'It stays on this computer and is never saved in project files.')}
      </p>
      {bad != null && bad.why !== 'key' && (
        <div className="ms-help">
          {bad.why === 'asset' && kind === route && onBack != null && <button type="button" onClick={onBack}>Back to that step</button>}
          <button type="button" onClick={() => void check(text)}>Check again</button>
          {bad.why === 'unsure' && <button type="button" onClick={() => { use(kind, text.trim()); onDone(kind, true) }}>Use it anyway</button>}
        </div>
      )}
    </form>
  )
}

/** Cesium's own site in its window: what is left to do here is to open it and to check the token that comes back */
const Site: FC<{ onDone: (kind: KeyKind, placed: boolean) => void }> = ({ onDone }) => {
  const [open, setOpen] = useState(false)
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null)
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    let run = 0
    const stop = cesiumSite.listen(async token => {
      const mine = ++run
      setSaid({ text: 'Checking your token…' })
      const r = await checkIon(token)
      if (mine !== run) return
      if (r.ok) { use('ion', token); done.current('ion', true); return }
      setSaid({ text: r.why === 'asset' ? 'Your token works, but the map isn’t in your account yet. Go on in the Cesium window.' : r.text, bad: true })
      void cesiumSite.answer(r.why === 'asset' ? 'no-map' : r.text).catch(() => {})
    }, () => { run++; setOpen(false); setSaid({ text: 'The Cesium window is closed. Open it again to go on.' }) })
    // connected, or this window closed: Cesium's goes too
    return () => { run = -1; stop(); void cesiumSite.answer('connected').catch(() => {}) }
  }, [])
  const show = (): void => {
    cesiumSite.open().then(() => { setOpen(true); setSaid({ text: 'Waiting for your token. This page moves on by itself.' }) }, e => { console.warn('Could not open the Cesium window', e); setSaid({ text: 'The Cesium window didn’t open. Use your web browser instead.', bad: true }) })
  }
  return <>
    <h1 id="ms-title">Connect with Cesium</h1>
    <p className="tour-lead">Cesium’s website opens in its own window. DCLScape points at each thing to press there.</p>
    <button className={`ms-open${open ? '' : ' primary'}`} autoFocus onClick={show}>{open ? 'Show the Cesium window' : 'Open Cesium'}<ExternalLink size={14} /></button>
    <ol className="ms-points">
      {[<>Make a free account, or sign in.</>, <>Add Google’s 3D map to it.</>, <>Copy your access token. DCLScape picks it up and connects the map.</>].map((p, i) => <li key={i}><Mark n={i + 1} /><span>{p}</span></li>)}
    </ol>
    <p className={`ms-said${said?.bad ? ' bad' : ''}`} role="status">{said?.text ?? 'What you type there goes to Cesium only. The token stays on this computer.'}</p>
  </>
}

/** `then`: what comes after a map is connected, or put off */
export const MapSetup: FC<{ then: 'tour' | 'tutorial' | null; onClose: () => void; onThen: () => void }> = ({ then, onClose, onThen }) => {
  const [route, setRoute] = useState(at.route)
  const [index, setIndex] = useState(at.step)
  const [opened, setOpened] = useState(at.opened)
  const [browser, setBrowser] = useState(at.browser)
  const site = route === 'ion' && isTauri() && !browser
  const [done, setDone] = useState<{ kind: KeyKind; placed: boolean } | null>(null)
  const win = useWindowKeys(onClose)
  const go = (r: Route | null, i = 0): void => { at.route = r; at.step = i; setRoute(r); setIndex(i) }
  const finish = (kind: KeyKind, placed: boolean): void => { go(null); at.opened = new Set(); setDone({ kind, placed }) }
  const way = route != null ? ROUTES[route] : null
  const step = way?.steps[index]
  const source = getState().project.source, connected = !needsMap(source)
  const wasOpened = step?.open != null && opened.has(step.open.url)
  const open = (): void => {
    if (step?.open == null) return
    openLink(step.open.url)
    at.opened = new Set(opened).add(step.open.url)
    setOpened(at.opened)
  }

  let visual: ReactNode, body: ReactNode, controls: ReactNode, where = 'Setup'
  if (done != null) {
    where = 'Connected'
    visual = <Schematic areas={['left', 'view']} labels={{ left: 'Source: change the map here', view: 'Your map' }} />
    body = <>
      <h1 id="ms-title">Your map is connected</h1>
      <p className="tour-lead">{done.kind === 'url' && !done.placed
        ? 'Your tiles load, but they don’t say where on Earth they stand, so they may not show up in the view.'
        : done.kind === 'url' ? 'The camera is on its way to your tiles.' : 'It’s loading behind this window. The first view takes a few seconds to sharpen.'}</p>
      <ul>
        <li>To change it later, open <b>Source</b> at the left, or Help → <b>Connect a Map</b>.</li>
        {done.kind === 'ion' && <li>Every shot loads many tiles. Your account’s <b>Usage</b> page shows how much of the free plan is left.</li>}
      </ul>
    </>
    controls = <>
      <div className="spacer" />
      {then != null && <button onClick={onClose}>Just explore</button>}
      <button className="primary" autoFocus onClick={then != null ? onThen : onClose}>{then === 'tour' ? 'Show me around' : then === 'tutorial' ? 'Make my first shot' : 'Done'}{then != null && <ArrowRight size={16} />}</button>
    </>
  } else if (way == null || step == null) {
    visual = <Schematic areas={['view']} labels={{ view: 'The map appears here' }} />
    body = <>
      <h1 id="ms-title">Connect a map</h1>
      <p className="tour-lead">DCLScape flies over a 3D map from the internet. Choose where it comes from. You only do this once.</p>
      {connected && <p className="ms-now"><Tick size={13} /> Connected now: {source.type === 'ion' ? 'Cesium ion' : source.type === 'google' ? 'Google Maps key' : 'your own tiles'}</p>}
      <div className="ms-choices">
        {CHOICES.map(c => (
          <button key={c.route} onClick={() => go(c.route)}>
            <span><b>{c.name}</b>{c.tag != null && <em>{c.tag}</em>}<small>{c.what}</small></span><ArrowRight size={16} />
          </button>
        ))}
      </div>
    </>
    controls = <><div className="spacer" /><button onClick={then != null ? onThen : onClose}>{connected ? 'Keep this map' : 'Not now'}</button></>
  } else if (site) {
    where = 'Cesium ion'
    visual = <><div className="ms-picture">{ROUTES.ion.steps[1].picture}</div><p className="ms-differs">DCLScape marks the real buttons on Cesium’s site.</p></>
    body = <Site onDone={finish} />
    controls = <>
      <button onClick={() => go(null)}><ArrowLeft size={16} />Back</button>
      <div className="spacer" />
      <button onClick={() => { at.browser = true; setBrowser(true); go('ion') }}>Use my web browser instead</button>
    </>
  } else {
    const last = index === way.steps.length - 1
    where = way.steps.length > 1 ? `${way.name} · ${index + 1} / ${way.steps.length}` : way.name
    visual = <><div className="ms-picture" key={`${route}${index}`}>{step.picture}</div>{route !== 'own' && <p className="ms-differs">A drawing of the page. The real one can look a little different.</p>}</>
    body = <>
      <h1 id="ms-title">{step.title}</h1>
      <p className="tour-lead">{step.lead}</p>
      {step.open != null && <button className={`ms-open${wasOpened ? '' : ' primary'}`} onClick={open}>{wasOpened ? 'Open it again' : step.open.label}<ExternalLink size={14} /></button>}
      <ol className="ms-points">{step.points.map((p, i) => <li key={i}><Mark n={i + 1} /><span>{p}</span></li>)}</ol>
      {step.paste != null && <Paste key={route} route={route!} field={step.paste} onDone={finish} onBack={index > 0 ? () => go(route, index - 1) : undefined} />}
      {step.note != null && <p className="ms-note">{step.note}</p>}
    </>
    controls = <>
      <button onClick={() => { if (index > 0) go(route, index - 1); else { at.browser = false; setBrowser(false); go(null) } }}><ArrowLeft size={16} />Back</button>
      <div className="spacer" />
      {index === 0 && !last && !wasOpened && <button onClick={() => go(route, 1)}>{route === 'ion' ? 'I have an account' : 'It’s already on'}</button>}
      {!last && (index > 0 || wasOpened) && <button className={wasOpened ? 'primary' : ''} onClick={() => go(route, index + 1)}>{wasOpened ? 'Next' : 'I’ve done this'}<ArrowRight size={16} /></button>}
    </>
  }
  return (
    <div className="tour-backdrop">
      <div className="tour map-setup" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="ms-title">
        <div className="tour-visual" aria-hidden="true">{visual}</div>
        <div className="tour-content">
          <div className="tour-header"><span>{where}</span><button aria-label="Close" title="Close (Esc)" onClick={onClose}><X size={18} /></button></div>
          <div className="tour-slide" key={`${done != null}${route}${index}${site}`}>{body}</div>
          <div className="tour-controls">{controls}</div>
        </div>
      </div>
    </div>
  )
}
