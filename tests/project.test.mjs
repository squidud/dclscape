import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app } from './app.mjs'

const production = () => {
  const p = app.defaultProject()
  return { id: 'p', name: 'Test', active: 's1', shots: [
    { id: 's1', time: 1.5, project: { ...p, name: 'One', source: { ...p.source, googleKey: 'SECRET-A', ionToken: 'SECRET-B' } } },
    { id: 's2', time: 0, project: { ...p, name: 'Two' } }] }
}

test('a saved project comes back the same, without the keys', () => {
  const p = production(), text = app.serializeProduction(p), back = app.parseProduction(text)
  assert.ok(!text.includes('SECRET'))
  assert.deepEqual(back.shots.map(s => [s.id, s.time, s.project.name]), [['s1', 1.5, 'One'], ['s2', 0, 'Two']])
  assert.deepEqual(back.shots[0].project.values, p.shots[0].project.values)
  assert.equal(app.serializeProduction(back), text)
})

test('only real changes count as unsaved', () => {
  const p = production(), was = app.signature(p)
  assert.equal(app.signature({ ...p, active: 's2', shots: p.shots.map(s => ({ ...s, time: 9 })) }), was, 'another shot or time')
  assert.notEqual(app.signature({ ...p, name: 'Other' }), was)
})

test('projects from the first versions still open', () => {
  const project = { ...app.defaultProject(), name: 'Old' }
  const p = app.parseProduction(JSON.stringify({ app: 'DCLScape', version: 1, project }))
  assert.equal(p.shots.length, 1)
  assert.equal(p.shots[0].project.name, 'Old')
})

test('damaged or foreign files are refused', () => {
  const p = production(), wrap = production => JSON.stringify({ app: 'DCLScape', version: 2, production })
  for (const text of ['', '{', '{}', '[]', JSON.stringify({ app: 'Other', version: 2 }), wrap(null), wrap({ ...p, active: 'x' }), wrap({ ...p, shots: [p.shots[0], p.shots[0]] }), wrap({ ...p, shots: [null] }), wrap({ ...p, shots: 'no' })]) assert.throws(() => app.parseProduction(text), Error, text.slice(0, 40))
})

test('a package opens again; a cut or changed one is refused', async () => {
  const p = production(), blob = await app.packProject(p)
  assert.equal(app.serializeProduction(await app.unpackProject(blob)), app.serializeProduction(p))
  await assert.rejects(app.unpackProject(blob.slice(0, blob.size - 5)))
  await assert.rejects(app.unpackProject(new Blob([blob, 'more'])))
  await assert.rejects(app.unpackProject(new Blob(['DCLPACK'])))
})
