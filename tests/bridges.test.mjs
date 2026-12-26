// Cars must find their way onto bridges, over them and off again.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app } from './app.mjs'

const LON = -87.63, LAT = 41.88, DEG = Math.PI / 180, R = 6378137
const at = (x, y) => ({ lon: LON + x / (R * Math.cos(LAT * DEG)) / DEG, lat: LAT + y / R / DEG })
const way = (id, tags, pts) => ({ type: 'way', id, tags, nodes: pts.map(p => p[0]), geometry: pts.map(p => at(p[1], p[2])) })
const net = ways => app.buildNetwork(ways, LON, LAT, 1)
const flow = ({ lane, road }) => ({ v: lane.speed, pres: road.weight })
const S = { highway: 'secondary', oneway: 'yes', lanes: '2' }

test('a road in pieces is one road, whichever piece the map lists first', () => {
  const parts = [way(1, S, [[1, -300, 0], [2, -60, 0]]), way(2, { ...S, bridge: 'yes', layer: '1' }, [[2, -60, 0], [3, 60, 0]]), way(3, S, [[3, 60, 0], [4, 300, 0]])]
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
    const { roads } = net(order.map(i => parts[i]))
    assert.equal(roads.length, 1, `order ${order}`)
    assert.ok(Math.abs(roads[0].len - 600) < 1)
  }
  // also where its class changes on the way
  const other = net([parts[0], way(2, { ...S, highway: 'primary', bridge: 'yes' }, [[2, -60, 0], [3, 60, 0]]), parts[2]])
  assert.equal(other.roads.length, 1)
})

test('roads part and join on a bridge and on a motorway, and those that only cross do not', () => {
  const M = { highway: 'motorway', oneway: 'yes', lanes: '3', bridge: 'yes', layer: '1' }, L = { highway: 'motorway_link', oneway: 'yes', lanes: '1', bridge: 'yes', layer: '1' }
  const n = net([way(1, M, [[1, -600, 0], [2, -200, 0], [3, 200, 0], [4, 600, 0]]), way(2, L, [[2, -200, 0], [5, -80, -25], [6, 60, -160]]), way(3, L, [[7, 40, 170], [8, 90, 28], [3, 200, 0]]), way(4, S, [[9, 0, -300], [10, 0, 300]])])
  const J = app.junctionsOf(n, 1), big = n.roads.find(r => r.cls === 'motorway')
  const ways = [...J.lanes.values()].flatMap(c => c.exits.map(e => `${e.from.road.cls}>${e.to.road.cls}`)).sort()
  assert.deepEqual(ways, ['link>motorway', 'motorway>link'])
  assert.ok(big.lanes.every(l => J.lanes.get(l).stops.length === 0), 'a stop line on a motorway')
  // the cars of the slip road go on along the motorway
  const link = n.roads.find(r => r.cls === 'link' && r.y[0] > 100), seen = new Map()
  let joined = 0
  for (let t = 3700; t < 3760; t += .5) {
    const all = app.trafficAt(n, 1, '1', t, flow, Infinity), now = new Map()
    for (const r of n.roads) for (const l of r.lanes) { const c = all.lanes.get(l); if (c != null) app.laneCars(c, t, m => now.set(m.id, r), {}) }
    for (const [id, r] of now) if (r === big && seen.get(id) === link) joined++
    for (const [id, r] of now) seen.set(id, r)
  }
  assert.ok(joined > 0, 'nobody joined')
})

/** a straight road with its measured surfaces */
function measured(surfaces, elev) {
  const n = net([way(1, S, [[1, 0, 0], [2, 18 * (surfaces.length - 1) - .01, 0]])]), p = n.roads[0]
  assert.equal(p.x.length, surfaces.length)
  surfaces.forEach((hs, i) => { p.elev[i] = elev(i) ? 1 : 0; if (hs != null) p.raw[i] = app.setLevels(p, i, hs); else p.gap[i] = 1 })
  app.filterHeights(p, .09, 0)
  return p
}

test('the deck is the road, not the truss above it or the bank below its ends', () => {
  const p = measured([[10], [10.2], [2, 10.4], [2, 10.6], [1, 11, 19], [0, 11, 19], [0, 11, 19], [1, 11, 19], [2, 10.6], [10.3], [10]], i => i > 3 && i < 8)
  for (let i = 0; i < p.h.length; i++) assert.ok(p.h[i] > 9.8 && p.h[i] < 11.3, `${i}: ${p.h[i]}`)
  // a ray that slipped through a crack in the map does not count
  const crack = measured([[10], [10], [10, 14], [-350], [-351], [10], [10]], i => i > 1 && i < 5)
  assert.ok(crack.h.every((h, i) => h > 9 && h < 15 && crack.known[i] === 1), String(crack.h))
  // the street runs level up to its bridge, though the bank below shows there too
  const bank = measured([[10], [10], [4, 10], [4, 10.5], [3.5, 11], [3.5, 11], [11]], i => i > 5)
  assert.ok(bank.h.every(h => h > 8.5), String(bank.h))
  // a street under a bridge stays below
  const under = measured([[5], [5], [5, 12], [5, 12], [5], [5]], () => false)
  assert.ok(under.h.every(h => Math.abs(h - 5) < .2))
})

test('cars go on through a short passage and over a gap in the map', () => {
  const p = measured([[4], [4], null, null, null, [5], [5]], () => false), out = { x: 0, y: 0, z: 0 }
  for (let s = 0; s < p.len; s += 5) { assert.ok(app.pathPoint(p, s, 1, 0, out), `hidden at ${s} m`); assert.ok(out.z >= 3.9 && out.z <= 5.1) }
  // but not where nothing was measured yet
  p.gap[3] = 0
  app.filterHeights(p, .09, 0)
  assert.ok(!app.pathPoint(p, 54, 1, 0, out))
  const T = { ...S, tunnel: 'yes', layer: '-1' }, tunnel = far => net([way(1, S, [[1, -200, 0], [2, 0, 0]]), way(2, T, [[2, 0, 0], [3, far, 0]]), way(3, S, [[3, far, 0], [4, far + 200, 0]])]).roads
  assert.equal(tunnel(90).length, 1)
  assert.ok(tunnel(90)[0].gap.some(g => g === 1))
  assert.equal(tunnel(900).length, 2)
})
