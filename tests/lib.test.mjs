import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app } from './app.mjs'

const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what ?? 'value'}: ${a} is not within ${by} of ${b}`)

test('a time of day is read as people write it', () => {
  for (const [text, hours] of [['17:45', 17.75], ['5:45 pm', 17.75], ['5pm', 17], ['12 am', 0], ['12:30 p.m.', 12.5], ['1745', 17.75], ['17.5', 17.5], ['6h15', 6.25], ['0:00', 0], ['24:00', 24]]) near(app.parseClock(text) ?? NaN, hours, 1e-9, text)
  for (const text of ['', 'noon', '25:00', '12:75', '13 pm', '0 am', '-3']) assert.equal(app.parseClock(text), null, text)
  for (let m = 0; m < 1440; m++) assert.equal(app.clock(app.parseClock(app.clock(m / 60))), app.clock(m / 60))
})

test('coordinates are read as maps write them', () => {
  const at = (q) => { const p = app.parseCoords(q); return p == null ? null : [+p.lat.toFixed(4), +p.lon.toFixed(4)] }
  const chicago = [41.8789, -87.6359]
  for (const q of ['41.8789, -87.6359', ' 41.8789 -87.6359 ', '41.8789° N, 87.6359° W', 'N 41.8789 W 87.6359', '87.6359W 41.8789N', `41°52'44.0"N 87°38'09.2"W`, '41°52′44.0″ N, 87°38′09.2″ W',
    'https://www.google.com/maps/@41.8789,-87.6359,17z', 'https://www.google.com/maps/place/Willis+Tower/@41.9,-87.7,17z/data=!3m1!8m2!3d41.8789!4d-87.6359', 'https://www.google.com/maps?q=41.8789,-87.6359&z=17']) assert.deepEqual(at(q), chicago, q)
  assert.deepEqual(at(`33°51'25"S 151°12'55"E`), [-33.8569, 151.2153])
  for (const q of ['', '41.8789', '14 E 23', '14 e jackson', '233 S Wacker', '91, 10', '10, 181', 'https://example.com', 'N 41 S 87', '1600 1700']) assert.equal(at(q), null, q)
})

test('shortcuts are shown with Mac signs on a Mac only', () => {
  assert.equal(app.kbd('Ctrl+Shift+S', false), 'Ctrl+Shift+S')
  assert.equal(app.kbd('Ctrl+Shift+S', true), '⇧⌘S')
  assert.equal(app.kbd('Settings (Ctrl+,)', true), 'Settings (⌘,)')
  assert.equal(app.kbd('Ctrl+click', true), '⌘-click')
})

test('shortcuts work on every keyboard', () => {
  const at = (key, code) => app.keyOf({ key, code })
  assert.equal(at('S', 'KeyS'), 's')
  for (const [key, code, is] of [['ц', 'KeyW', 'w'], ['Ы', 'KeyS', 's'], ['ש', 'KeyA', 'a'], ['ㅈ', 'KeyW', 'w'], ['Process', 'KeyD', 'd'], ['ß', 'KeyS', 's'], ['Dead', 'KeyE', 'e'], ['б', 'Comma', ','], ['х', 'BracketLeft', '[']]) assert.equal(at(key, code), is, key)
  // Latin layouts keep what is printed on the key
  for (const [key, code, is] of [['z', 'KeyY', 'z'], ['a', 'KeyQ', 'a'], ['m', 'Semicolon', 'm'], [',', 'KeyM', ','], ['ö', 'Semicolon', 'ö']]) assert.equal(at(key, code), is, key)
  assert.deepEqual([at('&', 'Digit1'), at('!', 'Digit1'), at('1', 'Numpad1')], ['1', '1', '1'])
  assert.deepEqual([at('Escape', 'Escape'), at('ArrowUp', 'ArrowUp'), at(' ', 'Space')], ['escape', 'arrowup', ' '])
})

test('the map credit names everyone once, and fits the picture', () => {
  const c = new app.Credits()
  assert.equal(c.line, '')
  assert.equal(c.add('Google; Airbus', ''), true)
  assert.equal(c.line, 'Map data: Google; Airbus')
  c.add('Google; Airbus', '© OpenStreetMap contributors')
  // the next stretch of the flight: another provider, and one gone
  assert.equal(c.add('Google;Landsat / Copernicus'), true)
  assert.equal(c.add('Airbus;Google', ''), false)
  assert.equal(c.line, 'Map data: Google; Airbus; Landsat / Copernicus · © OpenStreetMap contributors')
  const rows = (width) => app.creditRows(c.line, width, s => s.length)
  assert.deepEqual(rows(200), [c.line])
  assert.deepEqual(rows(60), ['Map data: Google; Airbus; Landsat / Copernicus', '© OpenStreetMap contributors'])
  assert.deepEqual(rows(30), ['Map data: Google; Airbus', 'Landsat / Copernicus', '© OpenStreetMap contributors'])
  assert.deepEqual(app.creditRows('', 100, s => s.length), [''])
})

test('keyframes: values are met, angles take the short way, holds hold', () => {
  const key = (t, v, interp = 'smooth') => ({ id: `${t}`, t, v, interp })
  for (const interp of ['smooth', 'linear', 'ease', 'easeIn', 'easeOut', 'bezier', 'hold']) {
    const keys = [key(0, 2, interp), key(1, 5, interp), key(3, -4, interp)]
    for (const k of keys) near(app.evaluateTrack(keys, k.t), k.v, 1e-6, `${interp} at ${k.t}`)
    assert.equal(app.evaluateTrack(keys, -9), 2)
    assert.equal(app.evaluateTrack(keys, 99), -4)
  }
  assert.equal(app.evaluateTrack([key(0, 2, 'hold'), key(1, 5)], .999), 2)
  near((app.evaluateTrack([key(0, 170, 'linear'), key(1, -170)], .5, true) + 360) % 360, 180, 1e-6, 'across the date line')
  assert.equal(app.evaluateTrack([], 1), undefined)
})

test('a key set on a curve leaves the curve as it was', () => {
  const keys = app.toHandles([{ id: 'a', t: 0, v: 0, interp: 'smooth' }, { id: 'b', t: 2, v: 10, interp: 'smooth' }, { id: 'c', t: 5, v: 3, interp: 'smooth' }], new Set(['a', 'b', 'c']))
  const more = app.upsertKey(keys, 1.3, app.evaluateTrack(keys, 1.3))
  assert.equal(more.length, 4)
  for (let t = 0; t <= 5; t += .05) near(app.evaluateTrack(more, t), app.evaluateTrack(keys, t), 1e-3, `at ${t.toFixed(2)} s`)
  assert.equal(app.upsertKey(keys, 2.001, 7).length, 3, 'a key next to another replaces it')
})

test('timecode counts whole frames', () => {
  assert.equal(app.formatTimecode(0, 24), '00:00:00:00')
  assert.equal(app.formatTimecode(61.5, 24), '00:01:01:12')
  assert.equal(app.formatTimecode(3600, 25), '01:00:00:00')
})

test('places on the globe: there and back', () => {
  for (const [lon, lat, alt] of [[-87.62, 41.88, 250], [139.7, 35.68, 40], [-43.21, -22.95, 700], [0, 0, 0], [12, 78.2, 1200]]) {
    const g = app.ecefToGeo(app.geoToECEF(lon, lat, alt))
    near(g.lon, lon, 1e-7, 'lon'); near(g.lat, lat, 1e-7, 'lat'); near(g.alt, alt, 1e-2, 'alt')
    const p = app.offsetGeo(lon, lat, 300, 400)
    near(app.distanceMeters(lon, lat, p.lon, p.lat), 500, 4, 'offset')
    near((app.bearing(lon, lat, p.lon, p.lat) + 360) % 360, Math.atan2(300, 400) * 180 / Math.PI, .2, 'bearing')
  }
  assert.equal(app.solarDate(2026, 1, 12, 0).toISOString(), '2026-01-01T12:00:00.000Z')
})

test('cameras, lenses and places are complete', () => {
  const unique = (list, what) => assert.equal(new Set(list).size, list.length, `${what} twice`)
  unique(app.BODIES.map(b => b.id), 'camera'); unique(app.LENS_PRESETS.map(l => l.id), 'lens'); unique(app.LOCATIONS.map(l => l.id), 'place')
  for (const b of app.BODIES) assert.ok(b.sensorWidth > 1 && b.sensorHeight > 1 && b.name, b.id)
  for (const l of app.LENS_PRESETS) assert.ok(l.focalMin > 0 && l.focalMax >= l.focalMin && l.tStopMin > 0 && l.tStopMax >= l.tStopMin, l.id)
  for (const l of app.LOCATIONS) assert.ok(l.name && l.wiki && l.photo.src.startsWith('https://') && [l.subject, l.pose].every(p => Math.abs(p.lon) <= 180 && Math.abs(p.lat) <= 90) && app.distanceMeters(l.subject.lon, l.subject.lat, l.pose.lon, l.pose.lat) < 60000, l.name)
})

test('automatic exposure: twice the light, half the exposure', () => {
  const at = meteredLum => app.computeExposure({ mode: 'auto', meteredLum, evComp: 0, tstop: 2.8, iso: 800, nd: 0, shutterAngle: 180, fps: 24, lens: app.LENS_PRESETS[0], body: app.BODIES[0] })
  const a = at(.02), b = at(.04)
  for (const e of [a, b, at(1e-12), at(1e6)]) assert.ok([e.N, e.t, e.iso, e.scale].every(v => Number.isFinite(v) && v > 0))
  near(a.scale / b.scale, 2, .15, 'ratio')
})
