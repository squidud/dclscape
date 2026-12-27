// The app's own modules for node, without the page around them: one bundle of everything the tests use.
import { mkdirSync, unlinkSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rolldown } from 'rolldown'

const root = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/')
const MODULES = ['lib/clock', 'lib/credits', 'lib/keys', 'lib/timeline', 'lib/geo', 'lib/exposure', 'lib/bodies', 'lib/lenses', 'lib/locations', 'lib/places', 'lib/drivingSide', 'lib/sunTime', 'lib/presets', 'lib/rings', 'sim/traffic', 'lib/projectArchive', 'state/production', 'state/settings', 'state/store', 'sim/ground', 'sim/junctions', 'render/inPicture', 'render/mapAgain', 'lib/safeName', 'lib/mapAccess', 'lib/problems']

// what the page would have
const kept = new Map()
const storage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)), removeItem: k => void kept.delete(k), clear: () => kept.clear(), key: i => [...kept.keys()][i] ?? null, get length() { return kept.size } }
for (const [name, value] of Object.entries({ localStorage: storage, location: new URL('http://localhost/') })) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
const events = new EventTarget()
for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) globalThis[name] ??= events[name].bind(events)
globalThis.window ??= globalThis
globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: 'visible' })

const bundle = await rolldown({
  input: 'app', platform: 'node', logLevel: 'silent',
  transform: { define: { 'import.meta.env': '{"DEV":false,"PROD":true,"MODE":"test","BASE_URL":"/"}' } },
  plugins: [{
    name: 'app', resolveId: id => id === 'app' ? `${root}src/app-under-test.ts` : null,
    load: id => id.replaceAll('\\', '/').endsWith('/app-under-test.ts') ? MODULES.map(m => `export * from './${m}'`).join('\n') : null,
  }],
})
mkdirSync(`${root}node_modules/.tmp`, { recursive: true })
const file = `${root}node_modules/.tmp/app-under-test-${process.pid}.mjs`
await bundle.write({ file, format: 'esm', codeSplitting: false })
await bundle.close()
export const app = await import(pathToFileURL(file).href).finally(() => unlinkSync(file))
