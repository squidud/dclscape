// Trailer clip: right-click Willis Tower, add a label, name it, try label looks and move
// the text. Chicago Loop in the afternoon.
// (Outline this building needs the building's outline from OpenStreetMap: add that part
// once the outline is in the shared store.)
export default {
  name: 'label', fps: 30, width: 1920, height: 1080, scale: 2, duration: 17,
  async setup(app) {
    await app.eval(`(async () => {
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Loop Labels', locationName: 'Chicago Loop', dayOfYear: 160, lensId: 'heli-zoom', grain: 0.03, focusMode: 'auto', aimMode: 'target', annotations: [], placedLife: [], tracks: {} }))
      for (const [k, v] of Object.entries({ lat: 41.8738, lon: -87.6195, alt: 470, focal: 32, tLat: 41.8789, tLon: -87.6359, tAlt: 360, timeOfDay: 16.2, evComp: 0, haze: 0.01, coverage: 0.2, rain: 0, snow: 0, cars: 0.6 })) st.setValue(k, v)
      st.setUI({ rightTab: 'camera', time: 0, playing: false })
      return 1
    })()`)
    await app.settle(90, 6000)
    await app.eval(`(async () => { for (let i = 0; i < 120 && /Placing traffic|Loading roads|Settling traffic|Roads loaded/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 1000)); return 1 })()`)
  },
  steps: [
    { at: 0.6, rclick: { canvas: [0.5, 0.46] }, dur: 1.2 },
    { at: 2.5, click: { text: 'Add label here' }, dur: 0.7 },
    { at: 4.0, click: { sel: 'input[value="Label 1"]' }, dur: 0.9 },
    { at: 5.3, select: true },
    { at: 5.5, type: 'Willis Tower', dur: 1.1 },
    { at: 6.9, key: 'Enter' },
    { at: 7.2, click: { text: 'Editorial' }, dur: 0.8 },
    { at: 8.8, click: { text: 'Map pin' }, dur: 0.6 },
    { at: 10.2, click: { text: 'Headline' }, dur: 0.6 },
    { at: 11.8, move: { slider: 'Move text' }, dur: 0.7 },
    { at: 12.7, drag: [{ slider: 'Move text' }, { slider: 'Move text', dx: 14 }], dur: 1.3 },
  ],
}
