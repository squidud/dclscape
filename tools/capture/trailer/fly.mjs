// Trailer clip: click into the view, fly up the river with W and the mouse, record it with R.
// Midtown Manhattan in the evening light.
export default {
  name: 'fly', fps: 30, width: 1920, height: 1080, scale: 2, duration: 15,
  async setup(app) {
    await app.eval(`(async () => {
      // a hidden browser never hands over the mouse: say yes in its place (Esc gives it back)
      let locked = null
      const lock = e => { locked = e; document.dispatchEvent(new Event('pointerlockchange')) }
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => locked })
      Element.prototype.requestPointerLock = function () { lock(this); return Promise.resolve() }
      document.exitPointerLock = () => lock(null)
      window.addEventListener('keydown', e => { if (e.key === 'Escape') lock(null) })
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'East River Flight', locationName: 'New York', dayOfYear: 172, lensId: 'heli-zoom', grain: 0.03, focusMode: 'auto', aimMode: 'free', annotations: [], placedLife: [], tracks: {}, duration: 12, flySpeed: 2.6 }))
      for (const [k, v] of Object.entries({ lat: 40.7262, lon: -73.9668, alt: 110, heading: 335, pitch: -3, roll: 0, focal: 24, timeOfDay: 18.9, evComp: 0, haze: 0.015, coverage: 0.25, rain: 0, snow: 0, birds: 0.3 })) st.setValue(k, v)
      st.setUI({ rightTab: 'camera', timelineView: 'path', viewMode: 'fpv', time: 0, playing: false })
      return 1
    })()`)
    await app.settle(90, 6000)
    await app.eval(`(async () => { for (let i = 0; i < 150 && /Placing traffic|Loading roads|Settling traffic|Roads loaded|Finding windows/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 1000)); return 1 })()`)
  },
  steps: [
    { at: 0.5, click: { canvas: [0.5, 0.55] }, dur: 0.9 },
    { at: 1.9, key: 'r' },
    { at: 2.0, hold: 'w', dur: 10.2 },
    { at: 3.2, look: [-200, 10], dur: 2.8 },
    { at: 5.6, hold: 'e', dur: 2.4 },
    { at: 6.4, look: [380, 40], dur: 3.4 },
    { at: 9.8, look: [-240, -30], dur: 2.6 },
    { at: 12.6, key: 'r' },
    { at: 13.0, key: 'Escape' },
  ],
}
