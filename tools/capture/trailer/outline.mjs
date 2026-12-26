// Trailer clip: right-click the Aon Center, outline it, then play a slow move with the outline
// pinned to it. Chicago Loop in the morning (sun on the side we see).
// (The outline comes from the shared store, .osm-cache/bld_41.88525_-87.62154.json: right-click
// within 40 m of that point, or the app would have to ask a server, which capture blocks.)
export default {
  name: 'outline', fps: 30, width: 1920, height: 1080, scale: 2, duration: 10.3,
  async setup(app) {
    await app.eval(`(async () => {
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Loop Outline', locationName: 'Chicago Loop', dayOfYear: 160, duration: 8, lensId: 'heli-zoom', grain: 0.03, focusMode: 'auto', aimMode: 'target', annotations: [], outlineLook: { width: 2 }, placedLife: [], tracks: {} }))
      for (const [k, v] of Object.entries({ lat: 41.8776, lon: -87.6130, alt: 520, focal: 25, tLat: 41.88528, tLon: -87.62155, tAlt: 350, timeOfDay: 9.4, evComp: 0, haze: 0.01, coverage: 0.2, rain: 0, snow: 0, cars: 0, transit: 0 })) st.setValue(k, v)
      const s = window.__dcl.store.getState()
      for (const [k, a, b] of [['lat', 41.8776, 41.8806], ['lon', -87.6130, -87.6102]]) { s.addKey(k, 0, a); s.addKey(k, 7, b) }
      s.setUI({ rightTab: 'output', time: 0, playing: false, loop: false })
      return 1
    })()`)
    // load the tiles of the whole move first
    for (const t of [2, 4, 6, 7, 0]) { await app.eval(`(() => { window.__dcl.store.getState().setUI({ time: ${t} }); return 1 })()`); await app.settle(60, t === 0 ? 5000 : 1500) }
    await app.eval(`(async () => { for (let i = 0; i < 120 && /Placing traffic|Loading roads|Settling traffic|Roads loaded/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 1000)); return 1 })()`)
  },
  steps: [
    { at: 0.6, rclick: { canvas: [0.5, 0.5] }, dur: 1.2 },
    { at: 2.5, click: { text: 'Outline this building' }, dur: 0.8 },
    { at: 4.6, click: { sel: 'button.play' }, dur: 0.8 },
  ],
}
