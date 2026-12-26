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

test('traffic keeps to the side people drive on', () => {
  const left = { London: [-0.13, 51.51], Dover: [1.31, 51.13], Dublin: [-6.26, 53.35], Jersey: [-2.1, 49.19], Valletta: [14.51, 35.9], Nicosia: [33.36, 35.17], Tokyo: [139.69, 35.69], Fukuoka: [130.4, 33.59], Nagasaki: [129.87, 32.75],
    Sapporo: [141.35, 43.06], Naha: [127.68, 26.21], 'Hong Kong': [114.16, 22.28], 'Tin Shui Wai': [114, 22.46], Macau: [113.55, 22.19], Bangkok: [100.5, 13.75], 'Chiang Mai': [98.98, 18.79], Phuket: [98.39, 7.89], 'Udon Thani': [102.79, 17.41],
    'Kuala Lumpur': [101.69, 3.14], Singapore: [103.85, 1.29], 'Kota Kinabalu': [116.07, 5.98], Jakarta: [106.83, -6.2], Bali: [115.19, -8.65], Makassar: [119.43, -5.14], Dili: [125.57, -8.55], Delhi: [77.21, 28.61], Mumbai: [72.88, 19.08],
    Leh: [77.58, 34.15], Guwahati: [91.74, 26.14], Imphal: [93.94, 24.82], Kathmandu: [85.32, 27.72], Thimphu: [89.64, 27.47], Dhaka: [90.41, 23.81], Colombo: [79.86, 6.93], 'Malé': [73.51, 4.18], Karachi: [67.01, 24.86], Quetta: [67, 30.18],
    Peshawar: [71.52, 34.01], Sydney: [151.21, -33.87], Perth: [115.86, -31.95], Hobart: [147.33, -42.88], Auckland: [174.76, -36.85], Queenstown: [168.66, -45.03], 'Port Moresby': [147.18, -9.44], Suva: [178.44, -18.14], Nairobi: [36.82, -1.29],
    Kampala: [32.58, 0.35], 'Dar es Salaam': [39.27, -6.79], Lusaka: [28.28, -15.42], Kitwe: [28.21, -12.8], Lilongwe: [33.79, -13.97], Harare: [31.05, -17.83], Maputo: [32.58, -25.97], Gaborone: [25.91, -24.65], Windhoek: [17.08, -22.56],
    'Cape Town': [18.42, -33.92], Johannesburg: [28.05, -26.2], 'Port Louis': [57.5, -20.16], Nassau: [-77.35, 25.05], Kingston: [-76.79, 17.97], 'George Town': [-81.38, 19.3], 'Charlotte Amalie': [-64.93, 18.34], Bridgetown: [-59.62, 13.1],
    'Port of Spain': [-61.52, 10.65], Georgetown: [-58.16, 6.8], Paramaribo: [-55.17, 5.85], Stanley: [-57.85, -51.7] }
  const right = { Paris: [2.35, 48.86], Calais: [1.86, 50.95], Dieppe: [1.08, 49.92], Cherbourg: [-1.62, 49.64], Sicily: [14.27, 37.07], Beirut: [35.5, 33.89], Seoul: [126.98, 37.57], Busan: [129.08, 35.18], Jeju: [126.53, 33.5], Pyongyang: [125.75, 39.03],
    Vladivostok: [131.89, 43.12], Shanghai: [121.47, 31.23], Taipei: [121.57, 25.03], Shenzhen: [114.06, 22.54], Shekou: [113.91, 22.48], Zhuhai: [113.55, 22.25], 'Phnom Penh': [104.92, 11.56], 'Siem Reap': [103.86, 13.36], Vientiane: [102.61, 17.97],
    'Luang Prabang': [102.13, 19.89], Yangon: [96.16, 16.8], Mandalay: [96.08, 21.98], Hanoi: [105.83, 21.03], 'Ho Chi Minh City': [106.7, 10.78], Manila: [120.98, 14.6], Zamboanga: [122.07, 6.91], Lhasa: [91.11, 29.65], Kabul: [69.17, 34.53],
    Kandahar: [65.71, 31.61], Tehran: [51.39, 35.69], Muscat: [58.41, 23.59], 'Nouméa': [166.45, -22.28], 'Port Vila': [168.32, -17.73], Kigali: [30.06, -1.94], Bujumbura: [29.36, -3.38], Goma: [29.23, -1.68], Lubumbashi: [27.48, -11.66],
    Juba: [31.58, 4.85], 'Addis Ababa': [38.75, 9.03], Mogadishu: [45.32, 2.05], Luanda: [13.23, -8.84], Antananarivo: [47.51, -18.88], 'Saint-Denis': [55.45, -20.88], Miami: [-80.19, 25.76], Havana: [-82.37, 23.11], 'Santiago de Cuba': [-75.82, 20.02],
    'San Juan': [-66.11, 18.47], Philipsburg: [-63.05, 18.03], 'Fort-de-France': [-61.07, 14.6], Cayenne: [-52.33, 4.92], 'Boa Vista': [-60.67, 2.82], 'New York': [-74.01, 40.71], Chicago: [-87.63, 41.88], Rio: [-43.2, -22.91], Berlin: [13.4, 52.52], Dubai: [55.27, 25.2] }
  for (const [name, at] of Object.entries(left)) assert.equal(app.drivesOnLeft(...at), true, name)
  for (const [name, at] of Object.entries(right)) assert.equal(app.drivesOnLeft(...at), false, name)
})

test('half a street map is not taken for a whole one', async t => {
  const road = { type: 'way', id: 1, nodes: [1, 2], geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }], tags: { highway: 'primary' } }, asked = []
  t.mock.method(globalThis, 'fetch', async url => {
    asked.push(url)
    // the first server runs out of time after the roads, before the water
    return Response.json(asked.length === 1 ? { elements: [road], remark: 'runtime error: Query timed out in "query" at line 9 after 91 seconds.' } : { elements: [road, { ...road, id: 2 }] })
  })
  assert.equal((await app.overpass('q')).elements.length, 2)
  assert.equal(new Set(asked).size, 2)
})
