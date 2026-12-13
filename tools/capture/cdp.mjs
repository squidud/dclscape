// Minimal Chrome DevTools Protocol driver for scripted UI captures (README screenshots,
// trailer recordings). Starts its own Chrome with a throwaway profile, so it never touches
// a browser the user is using, and captures the page itself (not the screen), so other
// windows can't get in the way.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'

export async function launch({ headless = true, port = 9333 } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'dcl-capture-'))
  const args = [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--enable-unsafe-swiftshader=false',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--hide-scrollbars', '--mute-audio',
    ...(headless ? ['--headless=new'] : []), 'about:blank',
  ]
  const proc = spawn(CHROME, args, { stdio: 'ignore' })
  let ws
  for (let i = 0; i < 50 && ws == null; i++) {
    await new Promise(r => setTimeout(r, 200))
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find(t => t.type === 'page')
      if (page) ws = page.webSocketDebuggerUrl
    } catch { /* not up yet */ }
  }
  if (ws == null) { proc.kill(); throw new Error('Chrome did not start') }
  const sock = new WebSocket(ws)
  await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej })
  let id = 0
  const waiting = new Map()
  const listeners = new Set()
  sock.onmessage = ev => {
    const m = JSON.parse(ev.data)
    if (m.id != null && waiting.has(m.id)) {
      const { res, rej } = waiting.get(m.id); waiting.delete(m.id)
      if (m.error) rej(new Error(`${m.error.message}`)); else res(m.result)
    } else if (m.method) for (const l of listeners) l(m)
  }
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; waiting.set(i, { res, rej }); sock.send(JSON.stringify({ id: i, method, params })) })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  const close = async () => {
    try { await send('Browser.close') } catch { /* gone */ }
    proc.kill()
    await new Promise(r => setTimeout(r, 500))
    try { rmSync(profile, { recursive: true, force: true }) } catch { /* locked */ }
  }
  await send('Page.enable'); await send('Runtime.enable')
  return { send, evaluate, close, on: f => listeners.add(f), proc }
}

/** Page size in CSS pixels and how many device pixels per CSS pixel (2 = a 2x / "retina" capture). */
export async function setViewport(c, width, height, scale = 2) {
  await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
}

export async function screenshot(c, format = 'png', quality) {
  const r = await c.send('Page.captureScreenshot', { format, ...(quality ? { quality } : {}), captureBeyondViewport: false, optimizeForSpeed: format !== 'png' })
  return Buffer.from(r.data, 'base64')
}
