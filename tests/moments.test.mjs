import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app } from './app.mjs'

test('every key is in one mark of its row, with those of the same moment', () => {
  const tracks = { alt: [0, 1, 2.5].map((t, i) => ({ id: `a${i}`, t, v: 0, interp: 'smooth' })), fov: [1.004, 2, 2.5].map((t, i) => ({ id: `f${i}`, t, v: 0, interp: 'smooth' })) }
  assert.deepEqual(app.moments(tracks, ['alt', 'fov', 'nothing'], .02), [
    { t: 0, refs: ['alt:a0'] }, { t: 1, refs: ['alt:a1', 'fov:f0'] }, { t: 2, refs: ['fov:f1'] }, { t: 2.5, refs: ['alt:a2', 'fov:f2'] },
  ])
  assert.deepEqual(app.moments(tracks, ['fov'], .02).map(m => m.t), [1.004, 2, 2.5])
  assert.deepEqual(app.moments({}, ['alt'], .02), [])
})
