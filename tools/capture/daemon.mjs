// Keeps a capture Chrome open on the sandbox app and takes commands over HTTP (127.0.0.1:5302),
// for composing shots by hand or from a script:
//   POST /eval      body: JS expression (awaited)        -> JSON result
//   POST /mouse     body: {"type":"mouseMoved|mousePressed|mouseReleased","x":..,"y":..,"button":"left|right"}
//   POST /key       body: {"key":"Escape"}
//   POST /viewport  body: {"width":1600,"height":900,"scale":2}
//   GET  /shot?file=C:/path/out.png[&format=jpeg&quality=95]
//   GET  /settle?max=60&extra=4000
//   GET  /quit
// Start it, then POST the sandbox project to 127.0.0.1:5301/storage from a page that has it.
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { screenshot, setViewport } from './cdp.mjs'
import { openApp, receiveStorage, settle } from './session.mjs'

const storage = await receiveStorage()
const c = await openApp(storage, { headless: !process.argv.includes('--show') })
console.log('app open; commands on http://127.0.0.1:5302')

const body = req => new Promise(r => { let b = ''; req.on('data', d => { b += d }); req.on('end', () => r(b)) })
createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  try {
    let out = 'ok'
    if (u.pathname === '/eval') out = JSON.stringify(await c.evaluate(await body(req)) ?? null)
    else if (u.pathname === '/mouse') {
      const m = JSON.parse(await body(req))
      await c.send('Input.dispatchMouseEvent', { button: 'none', clickCount: m.type === 'mouseMoved' ? 0 : 1, ...m })
    } else if (u.pathname === '/key') {
      const { key } = JSON.parse(await body(req))
      for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Escape' ? 27 : 0 })
    } else if (u.pathname === '/viewport') {
      const v = JSON.parse(await body(req)); await setViewport(c, v.width, v.height, v.scale ?? 2)
    } else if (u.pathname === '/shot') {
      const f = u.searchParams.get('format') ?? 'png'
      writeFileSync(u.searchParams.get('file'), await screenshot(c, f, f === 'jpeg' ? +(u.searchParams.get('quality') ?? 95) : undefined))
    } else if (u.pathname === '/settle') await settle(c, +(u.searchParams.get('max') ?? 60), +(u.searchParams.get('extra') ?? 4000))
    else if (u.pathname === '/quit') { res.end('bye'); await c.close(); process.exit(0) }
    res.end(out)
  } catch (e) { res.statusCode = 500; res.end(String(e)) }
}).listen(5302, '127.0.0.1')
