import { createRoot } from 'react-dom/client'
import '@fontsource-variable/ibm-plex-sans'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './index.css'
import './workspace.css'
import './motion.css'
import { boot, endBoot } from './lib/boot'
import { mirrorDurableStorage, restoreDurableStorage } from './lib/durableStorage'
import { keepAwake } from './lib/native'
import { watchProblems } from './lib/problems'
import { followPointer } from './ui/motion'

watchProblems()
followPointer()
// restore the desktop app's saved state before the store reads localStorage
void restoreDurableStorage().then(async () => {
  mirrorDurableStorage()
  keepAwake(false) // (a page that is loaded anew has lost its render)
  const [{ default: App }, { Safe }] = await Promise.all([import('./App'), import('./ui/Safe')])
  createRoot(document.getElementById('root')!).render(<Safe><App /></Safe>)
  // (Viewport.tsx ends it with its first picture; this is for when none comes)
  const late = (): void => { if (boot.state === 'building' && performance.now() < 60000) setTimeout(late, 1000); else endBoot() }
  setTimeout(late, 15000)
})

if (import.meta.env.DEV) {
  void Promise.all([import('./state/runtime'), import('./state/store'), import('./render/Effects'), import('./render/SkyTrafficPass'), import('./sim/flight'), import('./render/GroundTraffic'), import('./render/tileMemory'), import('./render/exporter')]).then(([r, s, e, sky, fl, gt, tm, ex]) => {
    ;(window as unknown as Record<string, unknown>).__dcl = {
      runtime: r.runtime, store: s.useStore, passes: e.passRefs, sky: sky.skyTraffic, flight: fl.flight, keys: fl.keys, ground: gt.groundStatus, tileMemory: tm.tileMemory, r3f: ex.r3f,
      // dev: freeze the current frame into a zoomable overlay (click to close)
      snap: (scale = 1, ox = '50%', oy = '50%') => new Promise(res => requestAnimationFrame(() => {
        document.getElementById('__shotimg')?.remove()
        const c = document.querySelector('canvas')
        if (c == null) return res(null)
        const im = document.createElement('img')
        im.id = '__shotimg'
        im.style.cssText = `position:fixed;inset:0;width:100vw;height:100vh;object-fit:contain;z-index:99999;background:#000;transform-origin:${ox} ${oy};transform:scale(${scale})`
        im.onclick = () => im.remove()
        im.src = c.toDataURL()
        document.body.appendChild(im)
        res(true)
      })),
    }
  })
}
