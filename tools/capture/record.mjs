// Scripted, frame-exact screen recordings of the editor for the trailer/demo.
//
//   node record.mjs <outDir> <script.mjs>... [--show] [--keep-png]
//
// Several scripts record one after another in the same browser.
//
// Then POST the sandbox project to 127.0.0.1:5301/storage from a page that has it
// (as for daemon.mjs). Never the user's live project.
//
// The app's render loop is stopped and stepped one frame at a time on a fixed clock
// (as the exporter does), and the playhead moves on that clock while playing, so motion
// is perfectly even however long each frame takes to capture. A drawn cursor shows where the scripted mouse is (headless Chrome has none).
// Frames go to <outDir>/frames, then ffmpeg joins them into <outDir>/<name>.mp4
// (H.264 4:4:4, CRF 8: visually lossless, so the edit can punch in).
//
// A script module exports default { name, fps, width, height, scale, duration, setup, steps }:
//   width x height  CSS pixels of the page; scale = device pixels per CSS pixel
//                   (1920x1080 at 2 = a 3840x2160 recording)
//   until, tail     stop `tail` seconds after this script expression comes true (duration is then the longest it may run)
//   setup(app)      runs before recording: app.eval(js), app.settle(maxS, extraMs)
//   steps           [{ at: seconds, ...action }], actions:
//     move:  target, dur        glide the cursor to target
//     click: target?, dur?      glide there (if given) and click
//     rclick: target, dur?      glide there and right-click
//     drag:  [from, to], dur    press at from, glide to to, release
//     eval:  'js'               run once at `at`
//     key:   'Escape'           press a key
//     type:  'text', dur?       type into the focused field, a letter at a time
//     scroll: '.sel', dur       scroll a panel to its end
//     hold:  'w', dur           hold a key down
//     look:  [dx, dy], dur      move the mouse by that much while it steers the camera (no cursor then)
//     select: true              select all text in the focused field (to type over it)
//   target: [x, y] (CSS px) | { text: 'Export' } (a button/tab/label showing that text)
//           | { sel: 'css selector' } | { slider: 'Row label', frac?: 0..1, dx?: px } (a slider's thumb, or a point on its
//           track; dx moves on from there: drag sliders like time of day move 100 px an hour)
//           | { canvas: [fx, fy] } (a point in the viewport, 0..1) | { ruler: seconds } (on the timeline ruler)
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { screenshot, setViewport } from './cdp.mjs'
import { openApp, receiveStorage, settle } from './session.mjs'

const [outDir, ...scripts] = process.argv.slice(2).filter(a => !a.startsWith('--'))
if (outDir == null || scripts.length === 0) { console.error('usage: node record.mjs <outDir> <script.mjs>... [--show] [--keep-png]'); process.exit(1) }
const first = (await import(pathToFileURL(resolve(scripts[0])).href)).default
const storage = await receiveStorage()
const c = await openApp(storage, { width: first.width ?? 1920, height: first.height ?? 1080, scale: first.scale ?? 2, headless: !process.argv.includes('--show') })
const app = { eval: js => c.evaluate(js), settle: (m, e) => settle(c, m, e) }

/** where a target is, in CSS pixels */
async function where(t) {
  if (Array.isArray(t)) return t
  return JSON.parse(await c.evaluate(`(() => {
    const t = ${JSON.stringify(t)}
    const mid = r => [r.left + r.width / 2, r.top + r.height / 2]
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    let p = null
    if (t.ruler != null) { const e = [...document.querySelectorAll('.ruler')].find(vis), r = e.getBoundingClientRect(), d = window.__dcl.store.getState().project.duration; p = [r.left + t.ruler / d * r.width, r.top + r.height / 2] }
    else if (t.canvas) { const r = document.querySelector('.viewport-frame').getBoundingClientRect(); p = [r.left + t.canvas[0] * r.width, r.top + t.canvas[1] * r.height] }
    else if (t.sel) { const e = [...document.querySelectorAll(t.sel)].find(vis); if (e) p = mid(e.getBoundingClientRect()) }
    else if (t.slider) {
      const row = [...document.querySelectorAll('.row')].find(r => vis(r) && r.querySelector('.row-label')?.textContent.trim() === t.slider)
      const inp = row?.querySelector('input[type=range]')
      if (inp) { const r = inp.getBoundingClientRect(), f = t.frac ?? parseFloat(inp.value), k = 8; p = [r.left + k + f * (r.width - 2 * k) + (t.dx ?? 0), r.top + r.height / 2] }
    } else if (t.text) {
      // an open menu first, then buttons and tabs, then any text
      const pools = ['.ctx-menu .ctx-item', 'button, [role=tab], [role=menuitem]', 'label, a, span, b']
      let e = null
      for (const q of pools) {
        const all = [...document.querySelectorAll(q)].filter(vis)
        e = all.find(e => e.textContent.trim() === t.text) ?? all.find(e => e.textContent.trim().startsWith(t.text))
        if (e) break
      }
      if (e) p = mid(e.getBoundingClientRect())
    }
    return JSON.stringify(p)
  })()`)) ?? (() => { throw new Error(`target not found: ${JSON.stringify(t)}`) })()
}

const ease = x => x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2
const mouse = (type, x, y, buttons = 0, button = 'left') => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? button : 'none') : button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1 })

try {
  for (const path of scripts) await record((await import(pathToFileURL(resolve(path)).href)).default)
} finally { await c.close() }
process.exit(0)

async function record(S) {
// REC_FPS / REC_SCALE: a quick low-resolution preview of a script
const fps = +(process.env.REC_FPS ?? 0) || (S.fps ?? 30), W = S.width ?? 1920, H = S.height ?? 1080, scale = +(process.env.REC_SCALE ?? 0) || (S.scale ?? 2)
const frames = join(outDir, `${S.name ?? 'recording'}_frames`)
rmSync(frames, { recursive: true, force: true }); mkdirSync(frames, { recursive: true })
await setViewport(c, W, H, scale)
console.log(`recording ${S.name}`)
await S.setup?.(app)
// the drawn cursor and click ring, above everything, never catching the mouse
await c.evaluate(`(() => {
  document.getElementById('__reccur')?.remove()
  const d = document.createElement('div'); d.id = '__reccur'
  d.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none'
  d.innerHTML = '<div id="__recring" style="position:absolute;left:-18px;top:-18px;width:36px;height:36px;border-radius:50%;border:2px solid rgba(255,255,255,.9);box-shadow:0 0 6px rgba(0,0,0,.5);opacity:0"></div>'
    + '<svg width="22" height="26" viewBox="0 0 22 26" style="position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))"><path d="M2 2 L2 21 L7 16.5 L10.5 24 L14 22.5 L10.5 15 L17 15 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>'
  document.body.appendChild(d)
  window.__rec = (x, y, ring) => {
    d.style.transform = 'translate(' + x + 'px,' + y + 'px)'
    const r = document.getElementById('__recring')
    r.style.opacity = ring == null ? 0 : String(1 - ring)
    r.style.transform = 'scale(' + (ring == null ? 1 : 0.5 + ring) + ')'
  }
})()`)

let cur = [W / 2, H / 2], down = 0, glide = null, ringAt = null, typing = null, looks = [], held = [], scroll = null
const keyInfo = k => ({ key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) })
const steps = [...S.steps].sort((a, b) => a.at - b.at)
let next = 0
let total = Math.round((S.duration ?? (steps.at(-1)?.at ?? 0) + 2) * fps)

await c.evaluate(`(() => { window.__dcl.r3f.current.setFrameloop('never'); window.__dcl.runtime.externalClock = true })()`)
let clock = 0 // seconds, as three-fiber's own clock, which setFrameloop starts over at 0
const t0 = Date.now()
try {
  for (let f = 0; f < total; f++) {
    // the wait is over (a render finished): a moment to read the result, then stop
    if (S.until != null && f % 5 === 0 && await c.evaluate(`!!(${S.until})`)) { total = Math.min(total, f + Math.round((S.tail ?? 1.5) * fps)); S = { ...S, until: null } }
    const t = f / fps
    // start the steps due by now
    while (next < steps.length && steps[next].at <= t + 1e-9) {
      const s = steps[next++]
      if (s.eval != null) await c.evaluate(s.eval)
      if (s.key != null) for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: s.key, code: s.key, windowsVirtualKeyCode: s.key === 'Escape' ? 27 : s.key === 'Enter' ? 13 : 0 })
      if (s.hold != null) { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', ...keyInfo(s.hold) }); held.push({ k: s.hold, until: t + (s.dur ?? 1) }) }
      if (s.scroll != null) scroll = { sel: s.scroll, t0: t, dur: s.dur ?? 1, from: await c.evaluate(`document.querySelector(${JSON.stringify(s.scroll)}).scrollTop`) }
      if (s.look != null) looks.push({ d: s.look, t0: t, dur: s.dur ?? 1, k: 0 })
      if (s.move != null) glide = { from: cur, to: await where(s.move), t0: t, dur: s.dur ?? 0.8, end: null }
      if (s.click !== undefined) {
        const to = s.click === true || s.click == null ? cur : await where(s.click)
        glide = { from: cur, to, t0: t, dur: s.click === true ? 0 : (s.dur ?? 0.7), end: 'click' }
      }
      if (s.select) await c.evaluate(`document.activeElement?.select?.()`)
      if (s.type != null) typing = { text: s.type, t0: t, dur: s.dur ?? s.type.length * 0.08, done: 0 }
      if (s.rclick != null) glide = { from: cur, to: await where(s.rclick), t0: t, dur: s.dur ?? 0.7, end: 'rclick' }
      if (s.drag != null) {
        const [a, b] = [await where(s.drag[0]), await where(s.drag[1])]
        cur = a; await mouse('mouseMoved', ...a); await mouse('mousePressed', ...a, 1); down = 1; ringAt = t
        glide = { from: a, to: b, t0: t, dur: s.dur ?? 1.5, end: 'release' }
      }
    }
    for (const h of held.filter(h => h.until <= t)) await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...keyInfo(h.k) })
    held = held.filter(h => h.until > t)
    // steering: relative mouse movement, as the browser reports it while the view has the mouse
    for (const l of looks) {
      const e = ease(Math.min(1, (t - l.t0) / l.dur)), dx = l.d[0] * (e - l.k), dy = l.d[1] * (e - l.k)
      l.k = e
      await c.evaluate(`window.dispatchEvent(new MouseEvent('mousemove', { movementX: ${dx}, movementY: ${dy} }))`)
    }
    looks = looks.filter(l => l.k < 1)
    if (scroll != null) {
      const k = Math.min(1, (t - scroll.t0) / scroll.dur)
      await c.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(scroll.sel)}); if (e) e.scrollTop = ${scroll.from} + (e.scrollHeight - e.clientHeight - ${scroll.from}) * ${ease(k)} })()`)
      if (k >= 1) scroll = null
    }
    // move the cursor along its glide
    if (glide != null) {
      const k = glide.dur > 0 ? Math.min(1, (t - glide.t0) / glide.dur) : 1, e = ease(k)
      cur = [glide.from[0] + (glide.to[0] - glide.from[0]) * e, glide.from[1] + (glide.to[1] - glide.from[1]) * e]
      await mouse('mouseMoved', ...cur, down)
      if (k >= 1) {
        if (glide.end === 'click' || glide.end === 'rclick') { const b = glide.end === 'rclick' ? 'right' : 'left'; await mouse('mousePressed', ...cur, b === 'right' ? 2 : 1, b); await mouse('mouseReleased', ...cur, 0, b); ringAt = t }
        if (glide.end === 'release') { await mouse('mouseReleased', ...cur, 0); down = 0 }
        glide = null
      }
    }
    if (typing != null) {
      const n = Math.min(typing.text.length, Math.floor((t - typing.t0) / typing.dur * typing.text.length) + 1)
      if (n > typing.done) { await c.send('Input.insertText', { text: typing.text.slice(typing.done, n) }); typing.done = n }
      if (n >= typing.text.length) typing = null
    }
    const ring = ringAt != null && t - ringAt < 0.35 ? (t - ringAt) / 0.35 : null
    // let React commit what the input did, then draw one frame of the scene on the fixed clock
    clock += 1 / fps
    await c.evaluate(`(async () => { window.__rec(document.pointerLockElement ? -99 : ${cur[0]}, ${cur[1]}, ${ring}); const st = window.__dcl.store.getState(); if (st.ui.playing) { const d = st.project.duration, t = st.ui.time + ${1 / fps}; st.setUI(t >= d ? (st.ui.loop ? { time: 0 } : { time: d, playing: false }) : { time: t }) } await new Promise(r => requestAnimationFrame(() => r())); if (!st.ui.exporting) window.__dcl.runtime.advance(${clock}); await new Promise(r => requestAnimationFrame(() => r())) })()`)
    writeFileSync(join(frames, `f${String(f).padStart(5, '0')}.png`), await screenshot(c, 'png'))
    if (f % fps === 0) console.log(`frame ${f} / ${total} · ${((Date.now() - t0) / 1000).toFixed(0)} s`)
  }
} finally {
  try { await c.evaluate(`(() => { window.__dcl.runtime.externalClock = false; window.__dcl.r3f.current.setFrameloop('always') })()`) } catch { /* closed */ }
}

await new Promise(r => setTimeout(r, 500))
const mp4 = join(outDir, `${S.name ?? 'recording'}.mp4`)
const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', join(frames, 'f%05d.png'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '8', '-pix_fmt', 'yuv444p', '-movflags', '+faststart', mp4], { stdio: 'inherit' })
if (ff.status !== 0) console.error('ffmpeg failed; the frames are in', frames)
else {
  console.log('saved', mp4)
  if (!process.argv.includes('--keep-png')) rmSync(frames, { recursive: true, force: true })
}
}
