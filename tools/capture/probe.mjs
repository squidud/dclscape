import { writeFileSync } from 'node:fs'
import { screenshot } from './cdp.mjs'
import { openApp, receiveStorage, settle } from './session.mjs'

const out = process.argv[2] ?? '.'
const storage = await receiveStorage()
const c = await openApp(storage)
console.log(await c.evaluate(`(() => { const g = window.__dcl.runtime.gl.getContext(); const d = g.getExtension('WEBGL_debug_renderer_info'); return JSON.stringify({ renderer: d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : '?', w: innerWidth, dpr: devicePixelRatio, cw: window.__dcl.runtime.gl.domElement.width }) })()`))
await settle(c, 40)
writeFileSync(`${out}/probe.png`, await screenshot(c))
console.log('saved')
await c.close()
