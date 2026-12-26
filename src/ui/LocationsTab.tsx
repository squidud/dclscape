// Locations: search any place, or browse hand-picked, saved, recent and nearby
// ones by photo. Pointing at a place opens a preview beside the panel.
import { useCallback, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bookmark, BookmarkPlus, Building2, CopyPlus, Dices, House, MapPin, Mountain, Plane, Route, Search, TrainFront, Trees, Waves, X, type LucideIcon } from 'lucide-react'
import { LOCATIONS, type Theme } from '../lib/locations'
import {
  addRecent, clearRecent, describe, details, fold, hasNumber, houseNumber, larger, loadRecent, loadSaved, mergePlaces, nominatimSearch, normalizeQuery, parseCoords,
  photonSearch, placesNearby, rankForAddress, samePlace, showcaseOf, showcasePlace, toggleSaved, wikiSearch, type Details, type Place,
} from '../lib/places'
import { readPose } from '../lib/geo'
import { openLink } from '../lib/native'
import { runtime } from '../state/runtime'
import { addShot } from '../state/production'
import { getState, useStore } from '../state/store'
import { openContextMenu, type MenuEntry } from './ContextMenu'
import { Toggle } from './controls'
import { goToLocation, goToPlace } from './goTo'
import { LiquidDrop } from './Liquid'
import { kbd } from '../lib/keys'

const THEMES: { id: 'all' | Theme; label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'skyline', label: 'Skylines' }, { id: 'landmark', label: 'Landmarks' },
  { id: 'nature', label: 'Nature' }, { id: 'coast', label: 'Coast' }, { id: 'historic', label: 'Historic' },
]
const SHOWCASE: { place: Place; theme: Theme; find: string }[] = LOCATIONS.map(l => ({ place: showcasePlace(l), theme: l.theme, find: fold(`${l.name} ${l.region} ${l.wiki}`) }))

/** Opens the tab with the cursor in the search field (Ctrl+F, the place name in the top bar). */
const FIND = 'dclscape-find-place'
export function findPlace(): void {
  getState().setUI({ leftTab: 'locations' })
  requestAnimationFrame(() => window.dispatchEvent(new Event(FIND)))
}

const key = (p: Place): string => `${p.showcaseId ?? ''}${p.name}${p.lon},${p.lat},${p.pose?.heading ?? ''}`
const busyNow = (): boolean => getState().ui.exporting || getState().ui.recording

const ICONS: [RegExp, LucideIcon][] = [
  [/street|road|residential|way$|footway|track/i, Route], [/address/i, House], [/building|tower|city|district|hotel|office|apartments/i, Building2], [/mountain|valley/i, Mountain],
  [/station|stop|platform/i, TrainFront], [/airport/i, Plane], [/park|garden|wood|forest/i, Trees], [/river|lake|water|beach|bay|waterfall/i, Waves],
]
const iconFor = (kind: string): LucideIcon => ICONS.find(([re]) => re.test(kind))?.[1] ?? MapPin

/** A photo that fades in when it has arrived, over a quiet tile that stays if it never does. */
const Pic: FC<{ place: Place; className: string; big?: boolean }> = ({ place, className, big }) => {
  const [state, setState] = useState<'wait' | 'on' | 'off'>('wait')
  const small = place.photo?.src
  const [src, setSrc] = useState(small != null && big === true ? larger(small) : small)
  const Icon = iconFor(place.kind)
  return (
    <span className={`pic ${className}`}>
      <Icon size={big === true ? 22 : 15} strokeWidth={1.5} />
      {src != null && state !== 'off' && (
        <img src={src} alt="" loading="lazy" decoding="async" draggable={false} className={state === 'on' ? 'on' : ''}
          onLoad={() => setState('on')} onError={() => { if (src !== small) setSrc(small); else setState('off') }} />
      )}
    </span>
  )
}

/** The typed words in bold. */
const Hit: FC<{ text: string; q: string }> = ({ text, q }) => {
  const i = q.length < 2 ? -1 : text.toLowerCase().indexOf(q.toLowerCase())
  return i < 0 ? <>{text}</> : <>{text.slice(0, i)}<mark>{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>
}

interface Peek { place: Place; top: number; left: number }

/** The preview beside the panel: a larger photo, two sentences, who took the photo, and what to do with the place. */
const Preview: FC<{ peek: Peek; saved: boolean; onGo: (p: Place) => void; onSave: (p: Place) => void; onEnter: () => void; onLeave: () => void }> = ({ peek, saved, onGo, onSave, onEnter, onLeave }) => {
  const { place } = peek
  const [more, setMore] = useState<Details>({})
  useEffect(() => {
    setMore({})
    const request = new AbortController()
    // only for a place the pointer rests on
    const t = setTimeout(() => { details(place, request.signal).then(d => { if (!request.signal.aborted) setMore(d) }, () => {}) }, 250)
    return () => { clearTimeout(t); request.abort() }
  }, [place])
  const shown = place.photo != null ? place : more.nearby
  const credit = more.credit ?? shown?.photo
  const link = (url: string, text: string): ReactNode => <a href={url} onClick={e => { e.preventDefault(); openLink(url) }}>{text}</a>
  return createPortal(
    <div className="peek" style={{ left: peek.left, top: Math.max(8, Math.min(peek.top, window.innerHeight - 396)) }} role="group" aria-label={place.name} onPointerEnter={onEnter} onPointerLeave={onLeave}>
      {shown != null && <Pic key={shown.photo?.src} place={shown} className="peek-pic" big />}
      {shown != null && shown !== place && <span className="peek-near">Close by: {shown.name}</span>}
      <div className="peek-body">
        <h3>{place.name}</h3>
        <p className="muted">{describe(place)}</p>
        {more.text != null && <p className="peek-text">{more.text}</p>}
        <div className="peek-do">
          <button className="primary" onClick={() => onGo(place)}>Go here</button>
          <button title="Go here in a new shot" aria-label="Go here in a new shot" onClick={() => { if (!busyNow()) { addShot(false); onGo(place) } }}><CopyPlus size={14} /></button>
          <button className={saved ? 'on' : ''} title={saved ? 'Remove from saved' : 'Save'} aria-label={saved ? 'Remove from saved' : 'Save'} onClick={() => onSave(place)}><Bookmark size={14} fill={saved ? 'currentColor' : 'none'} /></button>
          <span className="spacer" />
          {place.wiki != null && link(`https://en.wikipedia.org/wiki/${encodeURIComponent(place.wiki.replace(/ /g, '_'))}`, 'Wikipedia')}
        </div>
        {credit?.artist != null && (
          <p className="peek-credit">Photo: {credit.page != null ? link(credit.page, credit.artist) : credit.artist}
            {credit.license != null && credit.license !== '' && <> · {credit.licenseUrl != null ? link(credit.licenseUrl, credit.license) : credit.license}</>}</p>
        )}
      </div>
    </div>, document.body)
}

export const LocationsTab: FC = () => {
  const [q, setQ] = useState('')
  const [answer, setAnswer] = useState<{ query: string; places: Place[]; failed?: boolean } | null>(null)
  const [hi, setHi] = useState(0)
  const [recent, setRecent] = useState<Place[]>(loadRecent)
  const [saved, setSaved] = useState<Place[]>(loadSaved)
  const [theme, setTheme] = useState<'all' | 'saved' | Theme>('all')
  const [around, setAround] = useState<{ of: string; places: Place[] } | null>(null)
  const [peek, setPeek] = useState<Peek | null>(null)
  const input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null), timer = useRef(0), mouse = useRef(''), eager = useRef('')
  const current = useStore(s => s.project.locationName)
  const subject = useStore(s => s.project.subject)
  const area = useStore(s => s.project.searchArea)
  const showOutline = useStore(s => s.project.showOutline)

  const query = q.trim()
  const coords = useMemo(() => parseCoords(query), [query])
  const searching = query.length >= 2
  const fresh = answer?.query === query
  const busy = searching && coords == null && !fresh

  const results = useMemo((): Place[] => {
    if (!searching) return []
    if (coords != null) return [coords]
    const words = fold(query).split(' ')
    const has = (text: string): boolean => words.every(w => ` ${text}`.includes(` ${w}`))
    const own = [...saved, ...SHOWCASE.filter(s => has(s.find)).map(s => s.place), ...recent].filter(p => p.showcaseId != null || has(fold(`${p.name} ${p.detail}`)))
    // the last answer stays up while the next one is on its way, as far as it still fits
    const online = (answer?.places ?? []).filter(p => fresh || has(fold(`${p.name} ${p.detail} ${p.wiki ?? ''}`)))
    const out: Place[] = []
    for (const p of [...own.slice(0, 5), ...online]) {
      if (!out.some(o => samePlace(o, p) || (fold(o.name) === fold(p.name) && Math.hypot(o.lon - p.lon, o.lat - p.lat) < 0.02 && o.pose == null) || (o.wiki != null && o.wiki === p.wiki))) out.push(p)
    }
    return out
  }, [searching, coords, query, fresh, answer, recent, saved])

  // search as you type
  useEffect(() => {
    if (query.length < 2 || parseCoords(query) != null) return
    const request = new AbortController(), { signal } = request
    const t = setTimeout(() => {
      const v = runtime.values, nq = normalizeQuery(query)
      const famous = houseNumber(nq) != null ? Promise.resolve([]) : wikiSearch(nq, signal).catch(() => [])
      const found = photonSearch(nq, v.tLon != null ? { lon: v.tLon, lat: v.tLat } : null, signal)
      const show = (a: Place[], b: Place[], failed = false): void => { if (!signal.aborted) setAnswer({ query, places: mergePlaces(nq, a, b), failed }) }
      found.then(async a => {
        // one list that doesn't jump: give the photos a moment before showing it without them
        const b = await Promise.race([famous, new Promise<null>(r => setTimeout(r, 600, null))])
        show(a, b ?? [])
        if (b == null) show(a, await famous)
      }).catch(async () => { if (!signal.aborted) { const b = await famous; show([], b, b.length === 0) } })
    }, 280)
    return () => { clearTimeout(t); request.abort() }
  }, [query])

  // the sights around where the camera was taken to
  const lon = subject.lon.toFixed(2), lat = subject.lat.toFixed(2)
  useEffect(() => {
    const request = new AbortController()
    const t = setTimeout(() => {
      placesNearby(Number(lon), Number(lat), request.signal)
        .then(places => { if (!request.signal.aborted) setAround({ of: `${lon},${lat}`, places }) }, () => { if (!request.signal.aborted) setAround({ of: `${lon},${lat}`, places: [] }) })
    }, 1200)
    return () => { clearTimeout(t); request.abort() }
  }, [lon, lat])
  const nearby = around?.of === `${lon},${lat}` ? around.places.filter(p => p.name !== current) : []

  useEffect(() => {
    const focus = (): void => { input.current?.focus(); input.current?.select() }
    window.addEventListener(FIND, focus)
    return () => { window.removeEventListener(FIND, focus); clearTimeout(timer.current) }
  }, [])

  const show = useCallback((place: Place, el: Element | null, delay: number) => {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      const r = el?.getBoundingClientRect(), panel = box.current?.closest('.panel')?.getBoundingClientRect()
      if (r != null && panel != null) setPeek({ place, top: r.top - 6, left: Math.max(8, Math.min(panel.right + 10, window.innerWidth - 308)) })
    }, delay)
  }, [])
  const hide = useCallback((delay = 180) => { clearTimeout(timer.current); timer.current = window.setTimeout(() => setPeek(null), delay) }, [])
  const keep = useCallback(() => clearTimeout(timer.current), [])

  const go = (pl: Place): void => {
    clearTimeout(timer.current); setPeek(null)
    setRecent(addRecent(pl)); setQ(''); setHi(0); input.current?.blur()
    const showcase = showcaseOf(pl)
    if (showcase != null) goToLocation(showcase); else goToPlace(pl)
  }
  const save = (pl: Place): void => setSaved(toggleSaved(pl))
  const isSaved = (pl: Place): boolean => saved.some(s => samePlace(s, pl))
  const saveView = (): void => {
    if (runtime.rig == null) return
    const { lon, lat, alt, heading, pitch } = readPose(runtime.rig)
    // a photo from the list, when the view is of a place that has one
    const from = [...recent, ...SHOWCASE.map(s => s.place)].find(p => p.name === current)
    const facing = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round((heading + 360) % 360 / 45) % 8]
    const view: Place = { name: current, detail: `Saved view, facing ${facing}`, kind: 'View', lon, lat, pose: { lon, lat, alt, heading, pitch }, subject: { ...getState().project.subject }, photo: from?.photo, wiki: from?.wiki }
    if (!isSaved(view)) setSaved(toggleSaved(view))
    setTheme('saved')
    getState().setUI({ status: `Saved this view of ${current}` })
  }
  const surprise = (): void => {
    const pool = SHOWCASE.filter(s => s.place.name !== current && (theme === 'all' || theme === 'saved' || s.theme === theme) && !recent.slice(0, 5).some(r => r.showcaseId === s.place.showcaseId))
    if (pool.length > 0) go(pool[Math.floor(Math.random() * pool.length)].place)
  }
  const menu = (e: React.MouseEvent, pl: Place): void => {
    setPeek(null); clearTimeout(timer.current)
    const entries: MenuEntry[] = [
      { label: 'Go here', icon: MapPin, onSelect: () => go(pl) },
      { label: 'Go here in a new shot', icon: CopyPlus, disabled: busyNow(), onSelect: () => { addShot(false); go(pl) } },
      'sep',
      { label: isSaved(pl) ? 'Remove from saved' : 'Save', icon: Bookmark, onSelect: () => save(pl) },
    ]
    openContextMenu(e, entries, pl.name)
  }

  // Enter: take the highlighted result, unless this looks like a street
  // address that the as-you-type geocoder didn't find; then ask Nominatim.
  const submit = async (): Promise<void> => {
    const nq = normalizeQuery(query)
    const n = houseNumber(nq)
    const found = n != null && results.some(r => hasNumber(r, n))
    if (results[hi] != null && (coords != null || n == null || found || hi > 0)) { go(results[hi]); return }
    if (coords != null || nq.length < 2) return
    if (busy && n == null) { eager.current = query; return } // the answer is on its way: go to its first place
    try {
      const extra = await nominatimSearch(nq, AbortSignal.timeout(10000))
      setAnswer({ query, places: mergePlaces(nq, rankForAddress([...extra, ...(fresh ? answer.places : [])], nq), []) })
      setHi(0)
      // jump straight there when the address was found; otherwise leave the list to pick from
      const best = rankForAddress(extra, nq)[0]
      if (best != null && n != null && hasNumber(best, n)) go(best)
    } catch {
      if (results[hi] != null) go(results[hi])
    }
  }

  useEffect(() => {
    if (eager.current === '' || !fresh) return
    const wanted = eager.current === query
    eager.current = ''
    if (wanted && results[0] != null) go(results[0])
  })

  const step = (to: number): void => {
    setHi(to)
    requestAnimationFrame(() => {
      const el = box.current?.querySelectorAll('.res')[to]
      el?.scrollIntoView({ block: 'nearest' })
      if (results[to] != null) show(results[to], el ?? null, 120)
    })
  }
  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') { if (q !== '') setQ(''); else input.current?.blur(); setHi(0); hide(0); return }
    if (results.length === 0) return
    if (e.key === 'ArrowDown') { e.preventDefault(); step(Math.min(results.length - 1, hi + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); step(Math.max(0, hi - 1)) }
  }

  const over = (p: Place) => ({
    // the list can also move under a resting pointer: that is not pointing at something
    onPointerEnter: (e: React.PointerEvent) => { if (mouse.current !== `${e.clientX},${e.clientY}`) show(p, e.currentTarget, peek != null ? 60 : 320) }, onPointerLeave: () => hide(),
    onContextMenu: (e: React.MouseEvent) => menu(e, p),
  })
  const card = (p: Place): ReactNode => (
    <button key={key(p)} className={`place ${current === p.name && p.pose == null ? 'on' : ''}`} onClick={() => go(p)} {...over(p)}>
      <Pic place={p} className="place-pic" />
      <span className="place-text"><b>{p.name}</b><span>{p.detail}</span></span>
      {isSaved(p) && <Bookmark className="place-saved" size={12} fill="currentColor" />}
    </button>
  )
  const strip = (title: string, places: Place[], extra?: ReactNode): ReactNode => places.length > 0 && (
    <section className="strip">
      <h4 className="loc-h"><span title={title}>{title}</span>{extra}</h4>
      <div className="strip-row" onWheel={e => { if (e.deltaY !== 0 && e.shiftKey) e.currentTarget.scrollLeft += e.deltaY }}>
        {places.map(p => (
          <button key={key(p)} className="mini" onClick={() => go(p)} {...over(p)}><Pic place={p} className="mini-pic" /><span>{p.name}</span></button>
        ))}
      </div>
    </section>
  )

  const cards = theme === 'saved' ? saved : SHOWCASE.filter(s => theme === 'all' || s.theme === theme).map(s => s.place)
  return (
    <div className="locations" ref={box} onPointerMoveCapture={e => { mouse.current = `${e.clientX},${e.clientY}` }}>
      <form className="search" onSubmit={e => { e.preventDefault(); void submit() }}>
        <Search className="search-icon" size={14} strokeWidth={2} />
        <input ref={input} aria-label="Search locations" placeholder="Place, address or lat, lon" value={q} onChange={e => { setQ(e.target.value); setHi(0); hide(0) }} onKeyDown={onKey} spellCheck={false} autoFocus />
        {busy ? <LiquidDrop className="search-drop" />
          : q !== '' ? <button type="button" className="search-clear" aria-label="Clear" title="Clear (Esc)" onClick={() => { setQ(''); setHi(0); input.current?.focus() }}><X size={13} /></button>
          : <kbd className="search-key">{kbd('Ctrl F')}</kbd>}
      </form>

      {area != null && (
        <div className="outline-row">
          <Toggle value={showOutline} onChange={v => getState().set(() => ({ showOutline: v }), false)} label="Outline" />
          <span className="muted">{area.name}</span>
          <div className="spacer" />
          <button className="x-btn" title="Forget searched place" aria-label="Forget searched place" onClick={() => getState().set(() => ({ searchArea: null }), false)}><X size={14} /></button>
        </div>
      )}

      {searching ? <>
        {results.length > 0 && (
          <div className={`results${busy ? ' waiting' : ''}`}>
            {results.map((r, i) => (
              <button key={key(r)} className={`res ${i === hi ? 'hi' : ''}`} onClick={() => go(r)} {...over(r)} onPointerMove={() => { if (hi !== i) setHi(i) }}>
                <Pic place={r} className="res-pic" />
                <span className="res-text"><b><Hit text={r.name} q={query} /></b><span>{describe(r)}</span></span>
                {isSaved(r) && <Bookmark size={12} fill="currentColor" />}
              </button>
            ))}
          </div>
        )}
        {fresh && answer.failed === true && <p className="hint" role="status">Online search is unavailable. Hand-picked, saved and recent places and coordinates still work.</p>}
        {!busy && answer?.failed !== true && results.length === 0 && <p className="hint">Nothing found. Try a landmark, a street address or “lat, lon”.</p>}
      </> : <>
        <div className="place-do">
          <button onClick={surprise} title="Go to a hand-picked place at random"><Dices size={14} />Surprise me</button>
          <button onClick={saveView} title="Keep this exact camera view under Saved"><BookmarkPlus size={14} />Save this view</button>
        </div>
        {strip('Recent', recent, <button className="link" onClick={() => setRecent(clearRecent())}>Clear</button>)}
        {strip(`Near ${current}`, nearby)}
        {around?.of !== `${lon},${lat}` && ( // the same height, so the list below stays where it is
          <section className="strip" aria-hidden="true"><h4 className="loc-h"><span>Near {current}</span></h4><div className="strip-row">{[0, 1, 2].map(i => <span key={i} className="mini"><span className="pic mini-pic" /><span>&nbsp;</span></span>)}</div></section>
        )}
        <div className="chips themes">
          {THEMES.map(t => <button key={t.id} className={theme === t.id ? 'on' : ''} onClick={() => setTheme(t.id)}>{t.label}</button>)}
          <button className={theme === 'saved' ? 'on' : ''} onClick={() => setTheme('saved')}>Saved{saved.length > 0 ? ` ${saved.length}` : ''}</button>
        </div>
        {theme === 'saved' && saved.length === 0 && <p className="hint">Nothing saved yet. Point at a place and click its bookmark, or use Save this view.</p>}
        <div className="places">{cards.map(card)}</div>
        <p className="hint credits">Photos from Wikimedia Commons. Point at a place to see who took it.</p>
      </>}
      {peek != null && <Preview peek={peek} saved={isSaved(peek.place)} onGo={go} onSave={save} onEnter={keep} onLeave={() => hide()} />}
    </div>
  )
}
