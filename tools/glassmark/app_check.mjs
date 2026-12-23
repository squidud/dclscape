// Compares the building reflections with the old rule and with the window model, in the sandbox app (headless).
//   node app_check.mjs <folder for the pictures>
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..'), out = process.argv[2]; mkdirSync(out, { recursive: true })
const up = async p => { try { return (await fetch(`http://localhost:${p}/`, { signal: AbortSignal.timeout(3000) })).ok } catch { return false } }
let port = +(process.env.PORT ?? 5178), server = null
if (!(await up(port))) { port = +(process.env.PORT ?? 5188); server = spawn(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort'], { cwd: root, stdio: 'ignore', windowsHide: true }); for (let i = 0; i < 60 && !(await up(port)); i++) await new Promise(r => setTimeout(r, 500)) }
process.env.DCL_APP = `http://localhost:${port}/?sandbox`
const { openApp, settle, STORAGE_FILE } = await import('../capture/session.mjs'), { screenshot } = await import('../capture/cdp.mjs')
const C = [41.8842, -87.6285, 180], SHOTS = [[30, 340, 190], [120, 300, 170], [235, 360, 220], [300, 300, 90]]
const t0 = Date.now(), say = (...a) => console.log(`${Math.round((Date.now() - t0) / 1000)} s`, ...a), wait = s => new Promise(r => setTimeout(r, s * 1000)); let c = null
const set = o => c.evaluate(`import('/src/state/settings.ts').then(m => { m.useSettings.getState().setSettings(${JSON.stringify(o)}); return 1 })`)
const fps = () => c.evaluate(`new Promise(r => { let n = 0; const t = performance.now(), f = () => { n++; if (performance.now() - t > 3000) r((n / 3).toFixed(1)); else requestAnimationFrame(f) }; requestAnimationFrame(f) })`)
try {
  c = await openApp(JSON.parse(readFileSync(STORAGE_FILE, 'utf8')), { scale: 1, port: +(process.env.PORT ?? 5188) + 4200 })
  const errs = new Map(); c.on(m => { const t = m.method === 'Runtime.exceptionThrown' ? m.params.exceptionDetails.exception?.description : m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type) ? m.params.args.map(a => a.value ?? a.description).join(' ') : null; if (t) errs.set(t.slice(0, 500), (errs.get(t.slice(0, 500)) ?? 0) + 1) })
  for (let k = 0; k < 6 && !(await c.evaluate('!!window.__dcl?.runtime?.gl')); k++) { await c.send('Page.navigate', { url: process.env.DCL_APP }); for (let i = 0; i < 15; i++) { await wait(1); if (await c.evaluate('!!window.__dcl?.runtime?.gl').catch(() => false)) break } }
  say('app open', await c.evaluate('JSON.stringify(window.__dclGlass?.stats ?? null)'))
  await c.evaluate(`(() => { const st = window.__dcl.store.getState(); st.setUI({ exportOpen: false, previewMode: 'final' }); st.set(() => ({ lensId: 'optimo-24-290', exposureMode: 'auto' })); return 1 })()`)
  const only = process.env.VIEWS?.split(',').map(Number)
  for (const [i, [br, dist, h]] of SHOTS.entries()) {
    if (only && !only.includes(i)) continue
    const a = br * Math.PI / 180, view = { lat: C[0] + dist * Math.cos(a) / 111320, lon: C[1] + dist * Math.sin(a) / (111320 * Math.cos(C[0] * Math.PI / 180)), alt: C[2] + h, heading: (br + 180) % 360, pitch: -Math.round(Math.atan((h - 40) / dist) * 180 / Math.PI), focal: 24, timeOfDay: +(process.env.HOUR ?? 16), coverage: .25, wind: 0 }
    await c.evaluate(`(() => { const st = window.__dcl.store.getState(); for (const [k, x] of Object.entries(${JSON.stringify(view)})) st.setValue(k, x); return 1 })()`)
    await settle(c, 60, 2000); await set({ glassModel: true, glassModelShow: false })
    const t = Date.now(); let s; for (let n = 0; n < 60; n++) { await wait(.5); s = JSON.parse(await c.evaluate('JSON.stringify(window.__dclGlass?.stats ?? {})')); if (s.state !== 'ready' || (s.waiting === 0 && s.looks > 0 && n > 4)) break }
    say(`view ${i + 1}`, JSON.stringify(s), `marked after ${((Date.now() - t) / 1000).toFixed(1)} s`); await wait(4)
    const f1 = await fps(); writeFileSync(join(out, `${i}_model.png`), await screenshot(c)); await set({ glassModelShow: true }); await wait(1.5); writeFileSync(join(out, `${i}_show.png`), await screenshot(c))
    if (i === 0) writeFileSync(join(out, 'look.bin'), Buffer.from(await c.evaluate(`(() => { const b = window.__dclGlass.lastLook(); let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s) })()`), 'base64'))
    const k = v => c.evaluate(`(() => { window.__dcl.store.getState().setValue('glassReflect', ${v}); return 1 })()`)
    await set({ glassModelShow: false }); await k(1.5); await wait(2); writeFileSync(join(out, `${i}_model15.png`), await screenshot(c)); await set({ glassModel: false }); await wait(1.5); writeFileSync(join(out, `${i}_old15.png`), await screenshot(c))
    await k(1); await wait(1.5); const f0 = await fps(); writeFileSync(join(out, `${i}_old.png`), await screenshot(c)); await set({ glassModel: true }); say(`   frames a second: model ${f1}, old rule ${f0}`)
  }
  for (const [t, n] of errs) if (!/THREE.WebGLProgram|THREE.Clock/.test(t)) console.log(`${n}x`, t)
} finally { await c?.close(); server?.kill() }
