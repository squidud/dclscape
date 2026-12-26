import test from 'node:test'
import assert from 'node:assert/strict'

const kept = new Map()
globalThis.sessionStorage ??= { getItem: k => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) }
const { app } = await import('./app.mjs')

test('a bug report holds no keys, file names or map addresses', () => {
  const secret = ['AIzaSyA-abcdefghijklmnop_123456', 'eyJhbGciOiJIUzI1NiJ9.eyJqdGkiOiJhYmMifQ.sig-1', 'jane', 'client film', 'AJVsH2xq']
  const s = app.scrub([
    `GET https://tile.googleapis.com/v1/3dtiles/files/AJVsH2xq?key=${secret[0]}&session=1 failed`, `token ${secret[1]} refused`, `key ${secret[0]}`,
    'Could not write C:\\Users\\jane\\client film\\shot 1.mp4: disk full', 'no file "D:/client film/a.png" here', '/Users/jane/Movies/client film.mov: gone', '\\\\nas\\jane\\x.exr missing', 'file:///C:/Users/jane/x.html',
  ].join('\n'))
  for (const x of secret) assert.ok(!s.includes(x), `${x} in:\n${s}`)
  assert.match(s, /tile\.googleapis\.com/); assert.match(s, /disk full/); assert.match(s, /here$/m)
})

test('where in the app it happened stays readable', () => {
  assert.equal(app.scrub('at f (http://tauri.localhost/assets/index-Ab1.js:12:345)'), 'at f (assets/index-Ab1.js:12:345)')
  assert.equal(app.scrub('g@tauri://localhost/assets/a.js:1:2'), 'g@assets/a.js:1:2')
  assert.equal(app.scrub('10 m/s and 24/48 fps'), '10 m/s and 24/48 fps')
})

test('the last few errors are kept, each once, without cancelled work', () => {
  for (let i = 0; i < 8; i++) app.noteProblem(new Error(`e${i}`))
  app.noteProblem(new Error('e7 again')); app.noteProblem('plain'); app.noteProblem('plain')
  app.noteProblem(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); app.noteProblem(null === 1 ? '' : 'ResizeObserver loop completed')
  const p = app.problems()
  assert.equal(p.length, 5); assert.equal(p.at(-1), 'plain'); assert.ok(!p.some(x => /Cancelled|Resize/.test(x)))
})

test('a report is sent once, as shown, and says what went wrong if it was not taken', async () => {
  const real = globalThis.fetch, sent = []
  const text = app.reportText(' It broke ', ['DCLScape 0.7.11', 'Windows 11'], ['one'])
  assert.equal(text, 'It broke\n\nDetails\n- DCLScape 0.7.11\n- Windows 11\n\nRecent errors\none')
  try {
    let answer = { ok: true, status: 200 }
    globalThis.fetch = async (url, o) => { sent.push([url, JSON.parse(o.body)]); if (answer == null) throw new TypeError('offline'); return answer }
    assert.equal(await app.sendReport(text, 'a@b.c'), null)
    assert.match(sent[0][0], /^https:\/\//); assert.deepEqual(sent[0][1], { text, contact: 'a@b.c' }); assert.equal(sent.length, 1)
    answer = { ok: false, status: 429 }; assert.match(await app.sendReport(text, ''), /hour/)
    answer = { ok: false, status: 502 }; assert.match(await app.sendReport(text, ''), /502/)
    answer = null; assert.match(await app.sendReport(text, ''), /internet/)
  } finally { globalThis.fetch = real }
})
