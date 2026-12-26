import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from './app.mjs'

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a))
const DT = 1 / 30

/** the worst step and the worst angle between where they point and where they go, over `secs` seconds */
function follow(at, secs, from = 0) {
  let step = 0, off = 0, rise = 0
  let last = at(from)
  for (let t = from + DT; t < from + secs; t += DT) {
    const now = at(t)
    assert.equal(now.length, last.length)
    now.forEach((p, i) => {
      const q = last[i], dx = p.x - q.x, dy = p.y - q.y, d = Math.hypot(dx, dy)
      step = Math.max(step, d / DT)
      rise = Math.max(rise, Math.abs((p.z ?? p.alt) - (q.z ?? q.alt)) / DT)
      if (d / DT > 2) off = Math.max(off, Math.abs(wrap(Math.atan2(dx, dy) - q.heading - wrap(p.heading - q.heading) / 2)))
      assert.ok([p.x, p.y, p.heading, p.pitch, p.bank].every(Number.isFinite) && Math.abs(p.bank) < 1.2)
    })
    last = now
  }
  return { step, off, rise }
}

test('birds of prey point where they fly, and never jump', () => {
  for (const id of [3, 77, 1234]) {
    const p = { id, kind: 'birds', type: 'raptor', lon: 0, lat: 0, groundAlt: 0, height: 100, heading: 0, t0: 0, count: 4 }
    const r = follow(t => { const out = []; app.placedFlock(p, 0, 0, 100, t, out); return out }, 320)
    assert.ok(r.step < 16 && r.rise < 3 && r.off < .1, `flock ${id}: ${JSON.stringify(r)}`)
  }
})

test('aircraft point where they fly', () => {
  let seen = 0
  for (const seed of [1, 5, 9]) {
    const near = t => { const out = []; app.cellAircraft(seed, 0, 0, t, 1, out); return out.filter(a => a.kind === 'light' || a.kind === 'heli') }
    seen += near(0).length
    // (a new pass starts far away: only stretches without one)
    for (let from = 0; from < 3000; from += 97) {
      const a = near(from), b = near(from + 6)
      if (a.some((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y) > 1000)) continue
      const r = follow(near, 6, from)
      assert.ok(r.off < .1 && r.step < 95, `seed ${seed} at ${from}: ${JSON.stringify(r)}`)
    }
  }
  assert.ok(seen > 3)
})
