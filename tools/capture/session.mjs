// Opens the dev app (?sandbox) in a capture Chrome with a copy of a sandbox project.
// The project arrives over a local relay (POST http://127.0.0.1:5301/storage from a page
// that has it). The user asked (2026-12-18) for it to survive restarts, map token
// included: it is kept in their user folder (~/.dclscape/sandbox-storage.json), outside
// the repo, and read from there on the next start. Delete that file to forget it.
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { launch, setViewport } from './cdp.mjs'

export const APP = process.env.DCL_APP ?? 'http://localhost:5178/?sandbox'

export const STORAGE_FILE = join(homedir(), '.dclscape', 'sandbox-storage.json')

export function receiveStorage(port = 5301) {
  try {
    if (existsSync(STORAGE_FILE)) {
      const saved = JSON.parse(readFileSync(STORAGE_FILE, 'utf8'))
      if (saved != null && Object.keys(saved).length > 0) { console.log(`sandbox project from ${STORAGE_FILE}`); return Promise.resolve(saved) }
    }
  } catch { /* unreadable: wait for a fresh copy */ }
  return new Promise(resolve => {
    const srv = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', '*')
      if (req.method === 'OPTIONS') { res.end(); return }
      let body = ''
      req.on('data', d => { body += d })
      req.on('end', () => {
        res.end('ok'); srv.close()
        const got = JSON.parse(body)
        if (Object.keys(got).length > 0) {
          try { mkdirSync(join(homedir(), '.dclscape'), { recursive: true }); writeFileSync(STORAGE_FILE, JSON.stringify(got), { mode: 0o600 }) } catch (e) { console.log(`could not keep the sandbox project: ${e}`) }
        }
        resolve(got)
      })
    })
    srv.listen(port, '127.0.0.1')
    console.log(`waiting for the sandbox project on http://127.0.0.1:${port}/storage`)
  })
}

export async function openApp(storage, { width = 1600, height = 900, scale = 2, headless = true, port = 9333 } = {}) {
  const c = await launch({ headless, port })
  await setViewport(c, width, height, scale)
  // put the project in place before the app's own scripts run (first load only)
  const { identifier } = await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { if (sessionStorage.getItem('dcl-capture-seeded')) return; const s = ${JSON.stringify(storage)}; for (const k in s) localStorage.setItem(k, s[k]); sessionStorage.setItem('dcl-capture-seeded', '1') })()` })
  // never ask the public OpenStreetMap servers from here: they ban connections
  // that ask too much. The app reads areas from the dev server's shared store
  // (.osm-cache/), filled by normal use of the app.
  await c.send('Network.enable')
  await c.send('Network.setBlockedURLs', { urls: ['*overpass*', '*/api/interpreter*', '*nominatim.openstreetmap.org*'] })
  await c.send('Page.navigate', { url: APP })
  await new Promise(r => setTimeout(r, 2000))
  await c.evaluate(`(async () => { for (let i = 0; i < 60 && !(window.__dcl?.runtime?.gl); i++) await new Promise(r => setTimeout(r, 500)); return !!window.__dcl?.runtime?.gl })()`)
  await c.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  return c
}

/** Waits until map tiles stop loading (or the time runs out), then a little longer for exposure to settle. */
export async function settle(c, maxS = 60, extraMs = 4000) {
  await c.evaluate(`(async () => { await new Promise(r => setTimeout(r, 1500)); for (let i = 0; i < ${maxS} && window.__dcl.runtime.tilesBusy(); i++) await new Promise(r => setTimeout(r, 1000)); await new Promise(r => setTimeout(r, ${extraMs})) })()`)
}
