// Checking a map key before it is used: every answer a map service can give, and where a user's own tiles stand.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app } from './app.mjs'

const { kindOfKey, checkIon, checkGoogle, checkTiles, placeOf, geoToECEF, needsMap } = app
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJqdGkiOiJ4In0.abc-_1', key = 'AIza' + 'x'.repeat(35)
const says = (status, body = '') => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const away = async () => { throw new TypeError('Failed to fetch') }

test('a pasted text is told apart', () => {
  assert.equal(kindOfKey(` ${token}\n`), 'ion')
  assert.equal(kindOfKey(key), 'google')
  assert.equal(kindOfKey('https://example.com/tileset.json'), 'url')
  assert.equal(kindOfKey('http://localhost:8080/tileset.json'), 'url')
  for (const other of ['', 'hello', token.slice(0, 25), key.slice(0, 30), 'file:///C:/tiles/tileset.json']) assert.equal(kindOfKey(other), null, other)
})

test('Cesium: what is wrong, and never the token itself', async () => {
  assert.deepEqual(await checkIon(token, '1', says(200, {})), { ok: true })
  for (const [status, why] of [[401, 'key'], [403, 'asset'], [404, 'asset'], [429, 'unsure'], [500, 'unsure']]) {
    const r = await checkIon(token, '1', says(status))
    assert.equal(r.why, why, status)
    assert.ok(!r.text.includes(token))
  }
  assert.equal((await checkIon(token, '1', away)).why, 'unsure')
})

test('Google: the reason decides', async () => {
  assert.deepEqual(await checkGoogle(key, says(200, {})), { ok: true })
  assert.equal((await checkGoogle(key, says(400, { error: { details: [{ reason: 'API_KEY_INVALID' }] } }))).why, 'key')
  assert.match((await checkGoogle(key, says(403, { error: { details: [{ reason: 'SERVICE_DISABLED' }] } }))).text, /click Enable/)
  assert.match((await checkGoogle(key, says(403, { error: { details: [{ reason: 'BILLING_DISABLED' }] } }))).text, /billing/)
  assert.match((await checkGoogle(key, says(403, { error: { details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }] } }))).text, /restricted/)
  assert.match((await checkGoogle(key, says(403))).text, /European Economic Area/)
})

test('own tiles: the file has to be a tileset, and is found on the globe', async () => {
  const at = geoToECEF(-87.63, 41.88, 180), near = p => assert.ok(p != null && Math.abs(p.lon + 87.63) < 1e-3 && Math.abs(p.lat - 41.88) < 1e-3, JSON.stringify(p))
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, at.x, at.y, at.z, 1]
  near(placeOf({ boundingVolume: { sphere: [at.x, at.y, at.z, 500] } }))
  near(placeOf({ boundingVolume: { box: [0, 0, 0, 300, 0, 0, 0, 200, 0, 0, 0, 50] }, transform: moved }))
  const r = Math.PI / 180
  near(placeOf({ boundingVolume: { region: [-87.64 * r, 41.87 * r, -87.62 * r, 41.89 * r, 0, 300] } }))
  assert.equal(placeOf({ boundingVolume: { sphere: [0, 0, 0, 100] } }), null, 'a model standing at the middle of the earth')
  const good = await checkTiles('https://a.test/tileset.json', says(200, { asset: { version: '1.1' }, root: { boundingVolume: { sphere: [at.x, at.y, at.z, 500] } } }))
  assert.ok(good.ok); near(good.place)
  assert.equal((await checkTiles('https://a.test/', says(200, '<html>'))).why, 'key')
  assert.equal((await checkTiles('https://a.test/x', says(404))).why, 'key')
  assert.equal((await checkTiles('https://a.test/x', away)).why, 'unsure')
})

test('no map: only while the chosen source is empty', () => {
  const none = { type: 'google', googleKey: '', ionToken: token, ionAsset: '', url: '' }
  assert.equal(needsMap(none), true)
  assert.equal(needsMap({ ...none, type: 'ion' }), false)
  assert.equal(needsMap({ ...none, type: 'url' }), true)
})
