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

test('the link opens in the desktop app however long the report is', () => {
  const facts = ['DCLScape 0.7.10', 'Windows 11'], open = u => u.startsWith('https://github.com/squidud/dclscape/issues/new?') && u.length < 2000 && /^[!-~]+$/.test(u) && !/["\\<>^|`]/.test(u)
  const a = app.reportLink('It "broke" <here> | é 日本 ^`\\\nsecond line', facts, ['one'])
  assert.ok(open(a.url) && a.whole)
  const q = new URL(a.url).searchParams
  assert.equal(q.get('title'), 'It "broke" <here> | é 日本 ^`\\'); assert.match(q.get('body'), /second line[\s\S]*Windows 11[\s\S]*one/)
  const b = app.reportLink('Short', facts, ['x'.repeat(900), 'y'.repeat(900), 'last one'])
  assert.ok(open(b.url) && !b.whole); assert.match(new URL(b.url).searchParams.get('body'), /last one/)
  const c = app.reportLink('日本'.repeat(2000), facts, [])
  assert.ok(open(c.url) && !c.whole); assert.match(new URL(c.url).searchParams.get('body'), /clipboard/)
})
