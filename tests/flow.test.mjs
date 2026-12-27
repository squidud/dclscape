// Aerial Flow, the easing new keyframes get: constant speed between keys, one soft change around each.
import assert from 'node:assert/strict'
import test from 'node:test'
import { app } from './app.mjs'

const { evaluateTrack, mateOf, segmentHandles, toHandles, valueAt } = app
const track = (points, interp = 'flow') => points.map(([t, v, i], n) => ({ id: `k${n}`, t, v, interp: i ?? interp }))
const speed = (f, t, d = 1e-4) => (f(t + d) - f(t - d)) / (2 * d)
const sample = (a, b, n) => Array.from({ length: n + 1 }, (_, i) => a + (b - a) * i / n)

test('Aerial Flow goes exactly through every key', () => {
  for (const points of [[[0, 0], [10, 100]], [[0, 0], [4, 100], [10, 120]], [[0, 5], [1, 9], [20, -40], [21, 300], [30, 300]], [[2, 1], [2.02, 9], [8, 2]]]) {
    const keys = track(points)
    for (const [t, v] of points) for (const at of [t - 1e-9, t, t + 1e-9]) assert.ok(Math.abs(evaluateTrack(keys, at) - v) < 1e-4, `${at}: ${evaluateTrack(keys, at)} is not ${v}`)
  }
})

test('Aerial Flow keeps one speed between keys and blends it into the next', () => {
  const keys = track([[0, 0], [10, 100], [20, 300], [30, 340]]), f = t => evaluateTrack(keys, t)
  for (const [a, b] of [[4, 6], [14, 16], [24, 26]]) {
    const v = sample(a, b, 20).map(t => speed(f, t))
    assert.ok(Math.max(...v) - Math.min(...v) < 1e-3, `not constant from ${a} to ${b} s`)
  }
  // it is at its speed on the first frame and still on the last, and the speed itself has no corners: its change per step stays small everywhere
  assert.ok(Math.abs(speed(f, 0.001) - speed(f, 5)) < 1e-3 && Math.abs(speed(f, 29.999) - speed(f, 25)) < 1e-3)
  const v = sample(0.01, 29.99, 3000).map(t => speed(f, t)), jump = Math.max(...v.slice(1).map((x, i) => Math.abs(x - v[i])))
  assert.ok(jump < 0.2, `speed jumps by ${jump}`)
  // from slower to faster it only speeds up
  const up = sample(7, 13, 200).map(t => speed(f, t))
  assert.ok(up.every((x, i) => i === 0 || x >= up[i - 1] - 1e-3))
})

test('Aerial Flow with two keys is a straight line', () => {
  const keys = track([[0, 20], [8, 100]])
  for (const t of sample(0, 8, 400)) assert.ok(Math.abs(evaluateTrack(keys, t) - (20 + 10 * t)) < 1e-9)
})

test('Aerial Flow never runs backwards, and holds stay still', () => {
  const rising = track([[0, 0], [3, 1], [6, 200], [16, 201], [17, 400], [30, 401]])
  const v = sample(0, 30, 6000).map(t => evaluateTrack(rising, t))
  assert.ok(v.every((x, i) => i === 0 || x >= v[i - 1] - 1e-9), 'turned back')
  const hold = track([[0, 0], [5, 50], [9, 50], [15, 20]])
  for (const t of sample(5, 9, 50)) assert.ok(Math.abs(evaluateTrack(hold, t) - 50) < 1e-9)
  // up and down again: it turns at the key, not past it
  const peak = track([[0, 0], [10, 100], [14, 90], [30, 0]])
  assert.ok(Math.max(...sample(0, 30, 6000).map(t => evaluateTrack(peak, t))) < 100.1)
})

test('Aerial Flow curves round a corner on the map without stopping', () => {
  const lat = 60, m = 1 / 111320, lon = m / Math.cos(lat * Math.PI / 180)
  const tracks = { lon: track([[0, 0], [10, 200 * lon], [20, 200 * lon]]), lat: track([[0, lat], [10, lat], [20, lat + 200 * m]]) }
  const x = t => valueAt(tracks, 'lon', t) / lon, y = t => (valueAt(tracks, 'lat', t) - lat) / m
  assert.ok(Math.hypot(x(10) - 200, y(10)) < 1e-3)
  const v = sample(3, 17, 600).map(t => Math.hypot(speed(x, t, 1e-3), speed(y, t, 1e-3)))
  assert.ok(Math.min(...v) > 12, `slows to ${Math.min(...v)} m/s`)
  // the direction turns the whole way round, evenly to both sides of the key
  assert.ok(Math.abs(speed(x, 10, 1e-3) - speed(y, 10, 1e-3)) < 0.05)
  // a hover between two flights is one
  const stop = { lon: track([[0, 0], [5, 100 * lon], [9, 100 * lon], [14, 100 * lon]]), lat: track([[0, lat], [5, lat], [9, lat], [14, lat + 90 * m]]) }
  for (const t of sample(5, 9, 20)) assert.ok(Math.abs(valueAt(stop, 'lon', t) / lon - 100) < 1e-4 && Math.abs(valueAt(stop, 'lat', t) - lat) / m < 1e-4)
  // height on its own: level flight doesn't dip before a climb
  const alt = { ...tracks, alt: track([[0, 50], [10, 50], [20, 90]]) }
  assert.ok(sample(0, 20, 400).every(t => valueAt(alt, 'alt', t) >= 50 - 1e-9))
})

test('Aerial Flow turns the short way and meets other easings at their speed', () => {
  const turn = track([[0, 350], [10, 10], [20, 40]])
  for (const t of sample(0, 9.99, 50)) { const v = evaluateTrack(turn, t, true); assert.ok(v >= 349.999 && v <= 370.001, `${v}`) }
  for (const other of ['linear', 'smooth', 'bezier', 'easeIn', 'ease']) {
    const keys = track([[0, 0, other], [10, 60, 'flow'], [20, 150, 'flow'], [30, 200, other], [40, 260, other]]), f = t => evaluateTrack(keys, t)
    for (const t of [10, 30]) assert.ok(Math.abs(speed(f, t - 0.002, 1e-3) - speed(f, t + 0.002, 1e-3)) < 0.4, `${other} at ${t}: ${speed(f, t - 0.002, 1e-3)} then ${speed(f, t + 0.002, 1e-3)}`)
  }
})

test('Aerial Flow given handles stays close to its shape', () => {
  const keys = track([[0, 0], [10, 100], [20, 300], [30, 340]]), out = toHandles(keys, new Set(keys.map(k => k.id)))
  assert.ok(out.every(k => k.interp === 'bezier'))
  const off = Math.max(...sample(0, 30, 300).map(t => Math.abs(evaluateTrack(keys, t) - evaluateTrack(out, t))))
  assert.ok(off < 340 * 0.02, `off by ${off}`)
  const { ho } = segmentHandles(keys, 0)
  assert.ok(Math.abs(ho[1] / (ho[0] * 10) - speed(t => evaluateTrack(keys, t), 0.01)) < 1e-3, 'the first handle lies along the move')
  assert.equal(mateOf({ alt: keys }, 'alt'), undefined)
})
