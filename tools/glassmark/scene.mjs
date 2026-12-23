// Loads a few drone views of downtown Chicago in the sandbox app (headless) and hands what the app
// shows there (building shapes and photos) to scene.py over 127.0.0.1. Nothing is written to disk.
//   node scene.mjs <port of scene.py>
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..'), out = `http://127.0.0.1:${+process.argv[2]}/`
const up = async p => { try { return (await fetch(`http://localhost:${p}/`, { signal: AbortSignal.timeout(3000) })).ok } catch { return false } }
let port = 5178, server = null
if (!(await up(port))) {  // no dev server running: our own, on another port, only for this
  port = 5188; server = spawn(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort'], { cwd: root, stdio: 'ignore', windowsHide: true })
  for (let i = 0; i < 60 && !(await up(port)); i++) await new Promise(r => setTimeout(r, 500))
}
process.env.DCL_APP = `http://localhost:${port}/?sandbox`
const { openApp, STORAGE_FILE } = await import('../capture/session.mjs')
const { readFileSync } = await import('node:fs')

const C = [41.8842, -87.6285, 180]  // the Loop, Randolph and Dearborn: glass towers next to old stone ones
const SHOTS = [[30, 340, 190], [120, 300, 170], [235, 360, 220], [300, 300, 90]]  // from which side, how far, how high

const GRAB = i => `(async () => {
  const r = window.__dcl.runtime, THREE = await import(performance.getEntriesByType('resource').map(e => e.name).find(n => /deps\\/three\\.js/.test(n)))
  const cam = r.camera; cam.updateMatrixWorld(); const O = cam.position.clone(), Up = O.clone().normalize(), E = new THREE.Vector3(0, 0, 1).cross(Up).normalize(), N = Up.clone().cross(E), fw = cam.getWorldDirection(new THREE.Vector3())
  const L = [], R3 = window.__dcl.r3f.current; R3.setFrameloop('never'); r.tiles.group.traverse(o => { if (!o.isMesh || !o.visible || !o.material?.map?.image || !o.geometry.attributes.uv) return; for (let p = o.parent; p; p = p.parent) if (!p.visible) return; o.geometry.computeBoundingSphere(); const s = o.geometry.boundingSphere; if (s.center.clone().applyMatrix4(o.matrixWorld).distanceTo(O) - s.radius < 1500) L.push(o) })
  const send = async (u, b) => { for (let k = 0; ; k++) try { return await fetch(u, { method: 'POST', body: b }) } catch (e) { if (k > 4) throw e; await new Promise(r => setTimeout(r, 300 * (k + 1))) } }
  let n = 0; const v = new THREE.Vector3(), W = []
  for (const o of L) {
    const g = o.geometry, p = g.attributes.position, t = g.attributes.uv, ix = g.index, k = ix ? ix.count : p.count, A = new Float32Array(k * 5), img = o.material.map.image
    for (let j = 0; j < k; j++) { const q = ix ? ix.getX(j) : j; v.fromBufferAttribute(p, q).applyMatrix4(o.matrixWorld).sub(O); A[5 * j] = v.dot(E); A[5 * j + 1] = v.dot(N); A[5 * j + 2] = v.dot(Up); A[5 * j + 3] = t.getX(q); A[5 * j + 4] = 1 - t.getY(q) }
    let c; try { c = new OffscreenCanvas(img.width, img.height); c.getContext('2d').drawImage(img, 0, 0) } catch { continue }
    const b = await c.convertToBlob({ type: 'image/jpeg', quality: .96 }); W.push(send('${out}mesh?shot=${i}&n=' + k, new Blob([A, b]))); if (W.length > 12) await Promise.all(W.splice(0)); n++
  }
  await Promise.all(W); await send('${out}shot?shot=${i}', JSON.stringify({ dir: [fw.dot(E), fw.dot(N), fw.dot(Up)], fov: cam.fov })); R3.setFrameloop('always'); return n + ' of ' + L.length + ' meshes, fov ' + cam.fov.toFixed(1) })()`

// done when nothing loads any more, or when what is on screen has stayed the same for 10 s
const still = async (c, maxS) => {
  let old = '', same = 0
  for (let i = 0; i < maxS && same < 10; i++) {
    await new Promise(r => setTimeout(r, 1000))
    const [busy, now] = JSON.parse(await c.evaluate(`(() => { let n = 0, h = 0; window.__dcl.runtime.tiles.group.traverse(o => { if (o.isMesh && o.visible && o.parent) { n++; h = (h + o.id * 31) % 1e9 } }); return JSON.stringify([window.__dcl.runtime.tilesBusy(), n + ':' + h]) })()`))
    same = now === old && !now.startsWith('0:') ? same + (busy ? 1 : 3) : 0; old = now
  }
}
let c = null; const t0 = Date.now(), say = (...a) => console.log(`${Math.round((Date.now() - t0) / 1000)} s`, ...a)
try {
  if (!existsSync(STORAGE_FILE)) throw new Error('no sandbox project saved')
  c = await openApp(JSON.parse(readFileSync(STORAGE_FILE, 'utf8')), { scale: 1, port: 9347 })
  // a dev server that just started can leave the first page hanging: load it again
  for (let k = 0; k < 3 && !(await c.evaluate('!!window.__dcl?.runtime?.gl')); k++) { await c.send('Page.navigate', { url: process.env.DCL_APP }); for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 1000)); if (await c.evaluate('!!window.__dcl?.runtime?.gl').catch(() => false)) break } }
  await c.evaluate(`(async () => { const tm = (await import('/src/render/tileMemory.ts')).tileMemory; tm.compress = false; tm.keep = false; window.__dcl.runtime.tiles.errorTarget = 4; const st = window.__dcl.store.getState(); st.setUI({ exportOpen: false, previewMode: 'unlit' }); st.set(() => ({ lensId: 'optimo-24-290', exposureMode: 'auto' })); return 1 })()`)
  say('app open')
  for (const [i, [br, dist, h]] of SHOTS.entries()) {
    const a = br * Math.PI / 180, view = { lat: C[0] + dist * Math.cos(a) / 111320, lon: C[1] + dist * Math.sin(a) / (111320 * Math.cos(C[0] * Math.PI / 180)), alt: C[2] + h, heading: (br + 180) % 360, pitch: -Math.round(Math.atan((h - 40) / dist) * 180 / Math.PI), focal: 24, timeOfDay: 13 }
    await c.evaluate(`(() => { const st = window.__dcl.store.getState(); for (const [k, x] of Object.entries(${JSON.stringify(view)})) st.setValue(k, x); return 1 })()`)
    await new Promise(r => setTimeout(r, 5000)); await still(c, 45)
    // tiles that came in before the setting above are compressed: load them again as photos
    if (await c.evaluate(`(() => { let n = 0; window.__dcl.runtime.tiles.group.traverse(o => { const m = o.isMesh && o.visible && o.material?.map; if (m && (m.isCompressedTexture || !m.image || !(m.image instanceof ImageBitmap || m.image instanceof HTMLImageElement || m.image instanceof HTMLCanvasElement))) n++ }); return n })()`) > 0) {
      await c.evaluate(`(() => { const l = window.__dcl.runtime.tiles.lruCache, a = l.minSize, b = l.maxSize; l.minSize = 0; l.maxSize = 1; l.markAllUnused(); l.unloadUnusedContent(); l.minSize = a; l.maxSize = b; return 1 })()`)
      await new Promise(r => setTimeout(r, 4000)); await still(c, 45)
    }
    say('view', i + 1, 'loaded'); say('view', i + 1, await c.evaluate(GRAB(i)))
  }
} catch (e) { console.log('failed', String(e).slice(0, 400)); process.exitCode = 1 } finally { await c?.close().catch(() => {}); server?.kill() }
process.exit()
