import { test } from 'node:test'
import assert from 'node:assert/strict'
import { app } from './app.mjs'

const s = () => app.getState(), end = async name => { window.dispatchEvent(new Event(name)); await new Promise(r => setTimeout(r)) }
const steps = async change => { const n = s().past.length; await change(); return s().past.length - n }

test('a drag, a held key and a field being typed in are one undo step each', async () => {
  for (const until of ['pointerup', 'keyup', 'focusout']) {
    const was = s().project.grain
    assert.equal(await steps(() => { app.beginGesture(until); for (const grain of [.1, .7, 1.3]) s().set(() => ({ grain })); return end(until) }), 1, until)
    assert.equal(s().project.grain, 1.3)
    s().undo(); assert.equal(s().project.grain, was)
    s().redo(); assert.equal(s().project.grain, 1.3)
    assert.equal(await steps(() => { s().set(() => ({ grain: .2 })); s().set(() => ({ grain: .3 })) }), 2, `after ${until} each change counts again`)
  }
})

test('a gesture that changes nothing leaves no undo step', async () => assert.equal(await steps(() => { app.beginGesture(); return end('pointerup') }), 0))

test('choosing what is already chosen leaves no undo step and keeps what can be redone', async () => {
  s().set(() => ({ grain: 1.1 })); s().undo()
  assert.equal(await steps(() => { const p = s().project; s().set(() => ({ fps: p.fps, shakeMix: { ...p.shakeMix } })); s().setValue('focal', p.values.focal) }), 0)
  s().redo(); assert.equal(s().project.grain, 1.1)
})

test('the end of an earlier gesture does not cut a new one short', async () => {
  assert.equal(await steps(async () => { app.beginGesture('focusout'); app.beginGesture(); await end('focusout'); for (const tint of [.1, .2, .3]) s().set(() => ({ tint })); await end('pointerup') }), 1)
})

test('changes made together are undone together, also in the middle of a drag', async () => {
  const both = () => app.oneStep(() => { s().set(() => ({ focusMode: 'manual' })); s().setValue('focus', 77) })
  s().set(() => ({ focusMode: 'auto' }))
  assert.equal(await steps(both), 1)
  s().undo(); assert.equal(s().project.focusMode, 'auto'); assert.notEqual(s().project.values.focus, 77)
  assert.equal(await steps(() => { app.beginGesture(); both(); s().set(() => ({ tint: .5 })); s().set(() => ({ tint: .6 })); return end('pointerup') }), 2)
})

test('undo in the middle of a drag: what the drag does after it can be undone too', async () => {
  s().set(() => ({ grain: .4 }))
  const was = s().past.length
  app.beginGesture(); s().set(() => ({ grain: .8 })); s().set(() => ({ grain: .9 }))
  s().undo(); assert.equal(s().project.grain, .4)
  s().set(() => ({ grain: 1.4 })); s().set(() => ({ grain: 1.5 })); await end('pointerup')
  assert.equal(s().past.length, was + 1)
  s().undo(); assert.equal(s().project.grain, .4)
  app.beginGesture(); s().redo(); s().set(() => ({ grain: .1 })); await end('pointerup')
  s().undo(); assert.equal(s().project.grain, 1.5)
})

test('a keyframe stays within its setting, however it is moved', () => {
  s().replaceTracks({}); s().addKey('focal', 1, 35); s().addKey('heading', 1, 350); s().addKey('timeOfDay', 1, 23)
  const put = (p, v) => { s().setKey(p, s().project.tracks[p][0].id, { v }); return s().project.tracks[p][0].v }
  assert.deepEqual([put('focal', -20), put('focal', 5000), put('focal', 50)], [1, 1200, 50])
  assert.equal(put('heading', 700), 700, 'a camera may turn twice')
  assert.equal(put('timeOfDay', 25.5), 25.5, 'a night runs past midnight')
})

test('a curve that swings past its keys stays within the setting too', () => {
  const key = (t, v, more) => ({ id: `k${t}`, t, v, interp: 'bezier', ...more }), T = { focal: [key(0, 20, { ho: [.3, -400] }), key(2, 20, { hi: [-.3, -400] })], alt: [key(0, 30000), key(1, 30000)] }
  for (let t = 0; t <= 2; t += .1) { const v = app.evaluateAll(T, t, { focal: 35 }); assert.ok(v.focal >= 1 && v.focal <= 20, `${v.focal}`); assert.ok(Math.abs(v.alt - 30000) < 1e-6) }
})
