// Trailer clip: open Render & Export, pick the native engine, look at stills and quality,
// then close. Liberty Island at golden hour.
// Start the render engine first (native/engine: dcl-engine 5200), so the browser app can
// use it like the desktop app does.
export default {
  name: 'export-dialog', fps: 30, width: 1920, height: 1080, scale: 2, duration: 12,
  async setup(app) {
    await app.eval(`(async () => {
      localStorage.setItem('dclEnginePort', '5200')
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Liberty Golden Hour', locationName: 'Liberty Island', dayOfYear: 200, lensId: 'heli-zoom', grain: 0.04, focusMode: 'auto', aimMode: 'free', annotations: [], placedLife: [], tracks: {} }))
      for (const [k, v] of Object.entries({ lat: 40.6872, lon: -74.0560, alt: 95, heading: 73, pitch: -2.5, focal: 45, timeOfDay: 18.85, evComp: 0, haze: 0.015, coverage: 0.2, rain: 0, snow: 0, cars: 0, transit: 0, freight: 0, birds: 0.3 })) st.setValue(k, v)
      st.setUI({ rightTab: 'output', time: 0, playing: false, exportOpen: false })
      return 1
    })()`)
    await app.settle(90, 6000)
  },
  steps: [
    { at: 0.6, click: { text: 'Export' }, dur: 1.0 },
    { at: 2.4, click: { text: 'Native engine' }, dur: 0.9 },
    { at: 4.0, click: { text: 'Still image' }, dur: 0.9 },
    { at: 5.6, click: { text: 'Video / sequence' }, dur: 0.8 },
    { at: 7.0, move: { sel: 'button.primary.big' }, dur: 1.0 },
    { at: 9.2, click: { text: 'Close' }, dur: 0.8 },
  ],
}
