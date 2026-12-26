import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from './app.mjs'

const track = (id, list) => ({ [id]: list.map(([t, v, interp, more], i) => ({ id: `${id}${i}`, t, v, interp, ...more })) })

test('a clock whose speed has keyframes runs at that speed, evenly', () => {
  const shapes = {
    holds: [[2, 1, 'hold'], [5, 60, 'hold'], [10, 1, 'hold']],
    ramps: [[0, 1, 'linear'], [5, 60, 'linear'], [10, 1, 'linear'], [11, 1, 'linear']],
    smooth: [[0, 1, 'smooth'], [5, 60, 'smooth'], [10, 1, 'smooth'], [20, 1, 'smooth']],
    eased: [[1, 3, 'ease'], [4, 60, 'easeIn'], [6, 1, 'easeOut'], [9, 20, 'ease']],
    handles: [[0, 1, 'bezier', { ho: [.9, 0] }], [6, 60, 'bezier', { hi: [1, 0], ho: [.2, 40] }], [12, 2, 'bezier', { hi: [.4, 10] }]],
    one: [[4, 7, 'smooth']],
  }
  for (const [name, list] of Object.entries(shapes)) {
    const tracks = track('groundSpeed', list), keys = tracks.groundSpeed, d = 1 / 60
    const at = t => app.integratedTime(tracks, 'groundSpeed', t, 1), speed = t => app.inRange('groundSpeed', app.evaluateTrack(keys, t))
    assert.equal(at(0), 0)
    for (let t = -.5; t < 40; t += d) {
      // over one frame: between the lowest and the highest speed there (0.1 off where a curve swings past the setting's end)
      const s = Array.from({ length: 21 }, (_, i) => speed(t + (d * i) / 20)), lo = Math.min(...s), hi = Math.max(...s), run = (at(t + d) - at(t)) / d
      assert.ok(run > lo - .1 && run < hi + .1, `${name} at ${t.toFixed(2)}: ran at ${run}, speed ${lo} to ${hi}`)
    }
  }
})

test('a clock with keyframes arrives where it should', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`)
  near(app.integratedTime({}, 'airSpeed', 30, 4), 120)
  near(app.integratedTime(track('airSpeed', [[0, 1, 'hold'], [5, 60, 'hold'], [10, 1, 'hold']]), 'airSpeed', 30, 9), 5 + 300 + 20)
  near(app.integratedTime(track('airSpeed', [[0, 0.1, 'linear'], [10, 20.1, 'linear']]), 'airSpeed', 10, 9), 101)
  near(app.integratedTime(track('airSpeed', [[2, 1, 'ease'], [8, 11, 'ease']]), 'airSpeed', 8, 9), 2 + 36)
  // two settings at once, one of them without keyframes
  const o = new app.Odometer({ wind: .3, cloudSpeed: 1 }, (w, s) => (4 + 20 * w) * s)
  near(o.at({}, {}, 10), 100)
  near(o.at(track('cloudSpeed', [[0, 0, 'linear'], [10, 10, 'linear']]), { wind: .5 }, 10), 14 * 50)
  near(o.at(track('cloudSpeed', [[0, 0, 'linear'], [10, 10, 'linear']]), { wind: 1 }, 10), 24 * 50)
  near(o.at({ ...track('cloudSpeed', [[0, 0, 'linear'], [10, 10, 'linear']]), ...track('wind', [[0, 0, 'linear'], [10, 1, 'linear']]) }, {}, 10), 200 + 20 * 100 / 3)
})
