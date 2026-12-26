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
