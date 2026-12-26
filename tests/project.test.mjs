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

test('the folder of the last export stays out of the file', () => {
  const p = production(), settings = { format: 'png8', start: 0, end: 5, still: false, motionSamples: 8, waitForTiles: true, tileQuality: 3, warmup: 2 }
  const at = (more) => ({ ...p, shots: [{ ...p.shots[0], project: { ...p.shots[0].project, exportSettings: { ...settings, ...more } } }] })
  const text = app.serializeProduction(at({ directory: { kind: 'directory', path: 'D:\\Clients\\Secret', name: 'Secret' } }))
  assert.ok(!text.includes('Secret'))
  assert.equal(text, app.serializeProduction(at({})))
  assert.deepEqual(app.parseProduction(text).shots[0].project.exportSettings, settings)
})

test('every setting is kept, and Reset clears it', () => {
  const kept = () => JSON.parse(localStorage.getItem('dclscape-settings')).state
  app.useSettings.getState().setSettings({ renderRamGb: 32, renderGpuGb: 8 })
  assert.deepEqual([kept().renderRamGb, kept().renderGpuGb], [32, 8])
  assert.deepEqual(Object.keys(kept()).sort(), Object.entries(app.useSettings.getState()).filter(([, v]) => typeof v !== 'function').map(([k]) => k).sort())
  app.useSettings.getState().resetSettings()
  assert.deepEqual([kept().renderRamGb, kept().renderGpuGb], [0, 0])
})

test('only real changes count as unsaved', () => {
  const p = production(), was = app.signature(p)
  assert.equal(app.signature({ ...p, active: 's2', shots: p.shots.map(s => ({ ...s, time: 9 })) }), was, 'another shot or time')
  assert.notEqual(app.signature({ ...p, name: 'Other' }), was)
})

test('an empty project has nothing to save', () => {
  const unsaved = () => app.getState().savedSignature !== app.signature(app.currentProduction())
  app.firstProduction()
  assert.equal(unsaved(), false, 'the very first start')
  app.getState().addKey('alt', 1, 200)
  assert.equal(unsaved(), true, 'a keyframe')
  app.firstProduction()
  assert.equal(app.getState().project.tracks.alt.length, 1, 'work is never replaced')
  app.newProduction()
  assert.equal(unsaved(), false, 'New project')
})

test('names become file names in any language', () => {
  const name = n => app.safeName(n, 'Untitled')
  assert.equal(name(' Shot 1: Loop/Night '), 'Shot_1_Loop_Night')
  assert.equal(name('東京タワー – Zürich'), '東京タワー_Zürich')
  assert.equal(name('Zu\u0308rich'), 'Zürich')
  assert.equal(name('  '), 'Untitled'); assert.equal(name('nul'), '_nul')
  assert.equal([...name('😀'.repeat(3) + 'x'.repeat(200))].length, 80)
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

const open1 = damage => {
  const p = JSON.parse(JSON.stringify({ ...app.defaultProject(), year: 2031, tracks: { alt: [{ id: 'a', t: 0, v: 100, interp: 'smooth' }, { id: 'b', t: 3, v: 200, interp: 'bezier', ho: [.3, 5] }], focal: [{ id: 'c', t: 1, v: 35, interp: 'hold' }] },
    annotations: [{ id: 'n', kind: 'label', text: 'Hi', sub: '', style: 'tag', lon: 1, lat: 2, alt: 3, t0: 1, t1: null, fade: 0 }], placedLife: [{ id: 1, kind: 'birds', type: 'gull', lon: 1, lat: 2, groundAlt: 3, height: 30, heading: 0, t0: 0 }],
    customLenses: [{ ...app.LENS_PRESETS[3], id: 'mine', name: 'Mine' }], exportSettings: { format: 'mp4', start: 0, end: 4, motionSamples: 8, waitForTiles: true, tileQuality: 3, warmup: 2 }, outlineLook: { color: '#ff0000' } }))
  const whole = structuredClone(p); damage(p)
  let hurt = 0
  const out = app.parseProduction(JSON.stringify({ app: 'DCLScape', version: 2, production: { id: 'p', name: 'P', active: 's', shots: [{ id: 's', time: 0, project: p }] } }), () => hurt++).shots[0].project
  return { out, whole, hurt }
}

test('a sound project is left as it is', () => { const { out, whole, hurt } = open1(() => {}); assert.deepEqual(out, whole); assert.equal(hurt, 0) })

test('one damaged part is reset or left out, the rest stays', () => {
  const D = app.defaultProject(), damage = {
    tint: [p => { p.tint = null }, D.tint], duration: [p => { p.duration = 0 }, D.duration], cloudType: [p => { p.cloudType = 'custard' }, D.cloudType], shakeMix: [p => { p.shakeMix = [] }, D.shakeMix],
    afPoint: [p => { p.afPoint = [0] }, D.afPoint], customLenses: [p => { p.customLenses = [null] }, []], annotations: [p => { p.annotations[0].lon = null }, []], placedLife: [p => { p.placedLife = {} }, []],
    exportSettings: [p => { p.exportSettings.end = 'late' }, undefined], outlineLook: [p => { p.outlineLook.width = 'wide' }, { color: '#ff0000' }],
    values: [p => { p.values.focal = null }, D.values], tracks: [p => { p.tracks.focal = 7 }, undefined],
  }
  for (const [part, [hit, want]] of Object.entries(damage)) {
    const { out, whole, hurt } = open1(hit)
    assert.equal(hurt, 1, part)
    if (part !== 'tracks') assert.deepEqual(out[part], want, part); else assert.deepEqual(out.tracks, { alt: whole.tracks.alt })
    for (const k in whole) if (k !== part) assert.deepEqual(out[k], whole[k], `${k} after ${part}`)
  }
})

test('damaged keyframes are left out one by one, and the others put in order', () => {
  const { out, hurt } = open1(p => { p.tracks.alt = [{ id: 'z', t: 4, v: 1, interp: 'swoosh' }, null, { id: 'y', t: null, v: 3, interp: 'smooth' }, { id: 'x', t: 1, v: 2, interp: 'smooth' }, { id: 'x', t: 2, v: 2, interp: 'smooth' }] })
  assert.deepEqual(out.tracks.alt, [{ id: 'x', t: 1, v: 2, interp: 'smooth' }, { id: 'z', t: 4, v: 1, interp: 'smooth' }]); assert.equal(hurt, 4)
})

test('a project too big to be kept says so, once', () => {
  const { setItem } = localStorage, said = []
  const stop = app.useStore.subscribe(s => { if (s.ui.status !== said.at(-1)) said.push(s.ui.status) })
  const change = (n) => { app.getState().setValue('alt', n); app.flushStore() }
  try {
    localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    change(101); change(102); change(103)
    assert.equal(said.filter(t => /too big/.test(t)).length, 1)
  } finally { localStorage.setItem = setItem; stop() }
  change(104)
  assert.ok(localStorage.getItem([...Array(localStorage.length).keys()].map(i => localStorage.key(i)).find(k => /project|dclscape$/.test(k))).includes('104'))
})
