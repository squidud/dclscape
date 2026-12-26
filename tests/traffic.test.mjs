// Cars must be the same in the preview, in an export and after any jump in time, and working them out must never hang.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Matrix4, PerspectiveCamera, Vector3 } from 'three'
import { app } from './app.mjs'

const LON = -87.63, LAT = 41.88, STEP = 140, N = 7, DEG = Math.PI / 180, R = 6378137
/** a small town: two-way avenues crossing one-way streets, a motorway beside it and a dead end */
function town() {
  const at = (x, y) => ({ lon: LON + x / (R * Math.cos(LAT * DEG)) / DEG, lat: LAT + y / R / DEG }), id = (i, j) => 1000 + i * 50 + j, half = (N - 1) / 2 * STEP
  const way = (id, tags, pts) => ({ type: 'way', id, tags, nodes: pts.map(p => p[0]), geometry: pts.map(p => at(p[1], p[2])) })
  const line = f => Array.from({ length: N }, (_, k) => f(k)), out = []
  for (let i = 0; i < N; i++) {
    out.push(way(1 + i, { highway: i % 3 === 0 ? 'primary' : 'residential', lanes: i % 3 === 0 ? '4' : '2' }, line(j => [id(i, j), i * STEP - half, j * STEP - half])))
    out.push(way(101 + i, { highway: i % 2 === 0 ? 'secondary' : 'tertiary', oneway: 'yes', lanes: '2' }, line(j => { const k = i % 2 === 0 ? j : N - 1 - j; return [id(k, i), k * STEP - half, i * STEP - half] })))
  }
  out.push(way(201, { highway: 'motorway', lanes: '3' }, line(j => [9000 + j, half + 200, j * STEP - half])))
  out.push(way(202, { highway: 'residential' }, [[id(0, 0), -half, -half], [9100, -half - 90, -half - 30], [9101, -half - 160, -half]]))
  return out
}
const flowOf = dq => ({ lane, road }) => {
  const v = lane.speed * (road.cls === 'motorway' ? 1 - .55 * dq ** 2.5 : 1 - .3 * dq * dq), pres = dq ** 1.2 * road.weight
  return { v, lam: pres * lane.off.length * v / lane.loop, pres }
}
/** every car on every lane at time t */
function cars(net, seed, dq, t, budget = Infinity) {
  let J, calls = 0
  do { J = app.trafficAt(net, seed, `${dq}`, t, flowOf(dq), budget); assert.ok(++calls < 4000, 'never ready') } while (budget !== Infinity && (J == null || app.trafficPending(net)))
  const out = []
  let lane = 0
  for (const road of J.order) for (const l of road.lanes) {
    lane++
    const c = J.lanes.get(l)
    if (c != null) app.laneCars(c, t, m => { out.push({ lane, len: road.len, s: m.s, type: m.type, col: m.col, braking: m.braking, turning: m.turn != null }) }, {})
  }
  return out
}
const text = list => list.map(c => `${c.lane} ${c.s.toFixed(3)} ${c.type} ${c.col} ${c.braking} ${c.turning}`).sort().join('\n')
const net = seed => app.buildNetwork(town(), LON, LAT, seed)

test('the same cars whichever way a moment is reached', () => {
  for (const [seed, dq] of [[1, .3], [2, .6], [3, 1]]) {
    const direct = text(cars(net(seed), seed, dq, 3700))
    assert.ok(direct.split('\n').length > 20, `only ${direct.split('\n').length} cars`)
    const stepped = net(seed)
    for (let t = 3600; t < 3700; t += 7.3) cars(stepped, seed, dq, t)
    assert.equal(text(cars(stepped, seed, dq, 3700)), direct, 'step by step')
    const back = net(seed)
    cars(back, seed, dq, 4100)
    assert.equal(text(cars(back, seed, dq, 3700)), direct, 'coming back')
    assert.equal(text(cars(net(seed), seed, dq, 3700, 4)), direct, 'as the preview works them out')
  }
})

test('cars stay on their roads and move', () => {
  const n = net(5), a = cars(n, 5, .7, 3650)
  for (const c of a) assert.ok(Number.isFinite(c.s) && (c.turning || c.s > -60 && c.s < c.len + 60), `lane ${c.lane}: ${c.s} of ${c.len}`)
  assert.notEqual(text(cars(n, 5, .7, 3652)), text(a))
})

test('no car in the picture is left out', () => {
  const n = net(6), at = [], cam = new PerspectiveCamera(), toClip = new Matrix4(), p = new Vector3()
  for (const r of n.roads) for (let i = 0; i < r.h.length; i++) r.h[i] = 20 * Math.sin(r.x[i] / 200)
  for (const road of n.roads) for (const l of road.lanes) for (let s = 2; s < road.len; s += 25) { const c = {}; app.pathPoint(road, s, l.dir, l.offset, c); at.push([road, c]) }
  let kept = 0, all = 0
  for (let k = 0; k < 120; k++) {
    const turn = k * 2.4, tilt = -(k % 7) / 7 * 1.5
    cam.fov = 8 + k % 11 * 9; cam.aspect = k % 3 === 0 ? .56 : 2.39; cam.near = 1; cam.far = 1e6; cam.updateProjectionMatrix()
    cam.position.set(600 * Math.sin(k), 600 * Math.cos(1.7 * k), 25 + k * 3); cam.up.set(0, 0, 1)
    cam.lookAt(cam.position.x + Math.cos(turn) * Math.cos(tilt), cam.position.y + Math.sin(turn) * Math.cos(tilt), cam.position.z + Math.sin(tilt)); cam.updateMatrixWorld()
    app.setPicture(toClip.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse))
    const { x, y, z } = cam.position
    for (const [road, c] of at) {
      const keep = app.roadShows(road, x, y, z) && app.shows(c, 60, Math.hypot(c.x - x, c.y - y))
      all++; kept += keep
      // the car's own place, and the far end of a long shadow
      for (const [dx, dy] of [[0, 0], [45, 0], [0, 45], [-45, 0], [0, -45]]) { p.set(c.x + dx, c.y + dy, c.z).applyMatrix4(toClip); assert.ok(keep || Math.abs(p.x) > 1 || Math.abs(p.y) > 1 || Math.abs(p.z) > 1, `camera ${k}`) }
    }
  }
  assert.ok(kept < all * .6, `${kept} of ${all} kept`)
})

test('no traffic, no cars', () => assert.equal(cars(net(1), 1, 0, 3700).length, 0))

test('many towns, densities and jumps: no call takes long', { timeout: 60000 }, () => {
  let s = 12345
  const rnd = () => (s = Math.imul(s, 48271) >>> 0) / 4294967296
  for (let k = 0; k < 40; k++) {
    const seed = 1 + Math.floor(rnd() * 1000), dq = Math.round((.05 + rnd() * .95) * 40) / 40, n = net(seed)
    let t = 3600 + rnd() * 60
    for (let i = 0; i < 8; i++) {
      const a = performance.now()
      cars(n, seed, dq, t)
      const ms = performance.now() - a
      assert.ok(ms < 4000, `seed ${seed} density ${dq} at ${t}: ${ms.toFixed(0)} ms`)
      t = Math.max(3600, t + (i % 4 === 3 ? -90 : 80) * rnd())
    }
  }
})
