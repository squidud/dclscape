// Map tiles lost to a dropped connection come back by themselves: the real map library, with a map server that goes away.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TilesRendererBase } from '3d-tiles-renderer/core'
import { EventDispatcher } from 'three'
import { app } from './app.mjs'

const { askAgain, worthAgain } = app
globalThis.requestAnimationFrame ??= f => setTimeout(() => f(performance.now()), 4)
globalThis.cancelAnimationFrame ??= clearTimeout
const sleep = ms => new Promise(done => setTimeout(done, ms))

const TILES = 12
const tile = i => ({ boundingVolume: { sphere: [0, 0, 0, 10] }, geometricError: 0, refine: 'ADD', content: { uri: `${i}.b3dm` } })
const world = { asset: { version: '1.0' }, geometricError: 100, root: { boundingVolume: { sphere: [0, 0, 0, 100] }, geometricError: 50, refine: 'ADD', children: Array.from({ length: TILES }, (_, i) => tile(i)) } }

/** the map, with a server that answers as `server` says */
function rig(server) {
  const asked = new Map(), lines = []
  const tiles = new TilesRendererBase('http://map.test/tileset.json')
  tiles.registerPlugin({
    fetchData: async url => {
      const name = String(url).split('/').pop()
      asked.set(name, (asked.get(name) ?? 0) + 1)
      const code = server(name, asked.get(name))
      if (code === 0) throw new TypeError('Failed to fetch')
      return new Response(name === 'tileset.json' ? JSON.stringify(world) : new Uint8Array(8), { status: code })
    },
    parseTile: async (_, tile) => { tile.engineData.scene = {} },
  })
  // (the core leaves its events and its view to the renderer on top)
  for (const f of ['addEventListener', 'removeEventListener', 'dispatchEvent']) tiles[f] = EventDispatcher.prototype[f]
  tiles.calculateTileViewError = (_, target) => { target.inView = true; target.error = 1000; target.distanceFromCamera = 1 }
  const map = askAgain(tiles, line => lines.push(line))
  const until = async (done, ms = 9000) => { for (const from = performance.now(); !done() && performance.now() - from < ms;) { tiles.update(); await sleep(5) } return done() }
  return { tiles, map, asked, lines, until, loaded: () => tiles.stats.loaded }
}
const quiet = t => t.mock.method(console, 'error', () => {})

test('a connection that drops while tiles load leaves no holes', async t => {
  quiet(t)
  let on = true
  const r = rig(name => on || name === 'tileset.json' ? 200 : 0)
  on = false
  assert.ok(await r.until(() => r.map.away()), 'the drop is noticed')
  await r.until(() => false, 1300)
  assert.equal(r.loaded(), 0)
  assert.deepEqual(r.lines, ['No answer from the map. Trying again'])
  on = true
  assert.ok(await r.until(() => r.loaded() === TILES), 'every tile came')
  assert.equal(r.tiles.stats.failed, 0)
  assert.ok(!r.map.away())
  assert.equal(r.lines.at(-1), '', 'the line is gone again')
  r.map.stop()
})

test('a map that could not be opened at all is opened later', async t => {
  quiet(t)
  const r = rig((_, n) => n < 2 ? 0 : 200)
  assert.ok(await r.until(() => r.loaded() === TILES))
  assert.equal(r.asked.get('tileset.json'), 2)
  assert.deepEqual(r.lines, [], 'one lost try is nothing to report')
  r.map.stop()
})

test('a busy server is asked again, a tile that does not exist is not', async t => {
  quiet(t)
  const r = rig((name, n) => name === '3.b3dm' ? 404 : name === '4.b3dm' && n < 2 ? 503 : 200)
  assert.ok(await r.until(() => r.loaded() === TILES - 1))
  await r.until(() => false, 1200)
  assert.equal(r.asked.get('3.b3dm'), 1)
  assert.equal(r.asked.get('4.b3dm'), 2)
  assert.ok(!r.map.away(), 'nothing left to wait for')
  r.map.stop()
})

test('a login that failed to renew does not lock the map', async t => {
  quiet(t)
  const r = rig(() => 200)
  const auth = { _tokenRefreshPromise: Promise.reject(new TypeError('Failed to fetch')) }
  auth._tokenRefreshPromise.catch(() => {})
  r.tiles.plugins.unshift({ auth, fetchData: async () => { await auth._tokenRefreshPromise; return null } })
  r.tiles.dispatchEvent({ type: 'load-error', tile: null, error: new TypeError('Failed to fetch') })
  await sleep(1100)
  assert.equal(auth._tokenRefreshPromise, null)
  r.map.stop()
})

test('a refused key is said in plain words', () => {
  const r = rig(() => 200)
  r.tiles.dispatchEvent({ type: 'load-error', tile: null, error: new Error('GoogleCloudAuth: Failed to load data with error code 403') })
  assert.deepEqual(r.lines, ['The map did not accept your key. Check it under Source'])
  assert.ok(!r.map.away())
  for (const m of ['Failed to fetch', 'Load failed', 'The network connection was lost.', 'Failed to load model with error code 503', 'x with status 429 : Too Many']) assert.ok(worthAgain(m), m)
  for (const m of ['Failed to load model with error code 404', 'GoogleCloudAuth: Failed to load data with error code 400', 'Invalid typed array length: 5']) assert.ok(!worthAgain(m), m)
  r.map.stop()
})

test("a building mapped in pieces: its outline is put together, whatever the pieces' order", () => {
  const p = (lon, lat) => ({ lon, lat })
  const [a, b, c, d] = [p(0, 0), p(4, 0), p(4, 3), p(0, 3)], [e, f, g] = [p(9, 9), p(10, 9), p(10, 10)]
  const rings = app.joinRings([[c, d, a], [e, f], [a, b, c], [e, g, f], [p(50, 50)]])
  assert.equal(rings.length, 2)
  const area = r => Math.abs(r.reduce((s, q, i) => { const n = r[(i + 1) % r.length]; return s + q.lon * n.lat - n.lon * q.lat }, 0)) / 2
  assert.deepEqual(rings.map(area), [12, .5])
  assert.deepEqual(rings.map(r => r.length), [5, 4])
  // a gap in the map: what there is, and no endless search
  assert.deepEqual(app.joinRings([[a, b, c], [e, f, g]]), [[a, b, c], [e, f, g]])
  assert.deepEqual(app.joinRings([]), [])
})
