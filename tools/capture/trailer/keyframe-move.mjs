// Trailer clip: key the camera, move the playhead, turn and tilt the camera with the
// sliders, key it again, then play the move back. New York Upper Bay at golden hour.
const scroll = label => `(() => { const r = [...document.querySelectorAll('.row')].find(r => r.querySelector('.row-label')?.textContent.trim() === '${label}'); r?.scrollIntoView({ block: 'center' }); return 1 })()`
export default {
  name: 'keyframe-move', fps: 30, width: 1920, height: 1080, scale: 2, duration: 20,
  async setup(app) {
    await app.eval(`(async () => {
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Harbour Move', locationName: 'Upper New York Bay', dayOfYear: 200, lensId: 'heli-zoom', grain: 0.04, focusMode: 'auto', aimMode: 'free', annotations: [], placedLife: [], tracks: {} }))
      for (const [k, v] of Object.entries({ lat: 40.6835, lon: -74.0235, alt: 120, heading: 2, pitch: -4, focal: 35, timeOfDay: 18.55, evComp: 0, haze: 0.015, coverage: 0.25, rain: 0, snow: 0, cars: 0.6, birds: 0.3 })) st.setValue(k, v)
      st.setUI({ rightTab: 'camera', time: 0, playing: false, loop: false })
      return 1
    })()`)
    await app.eval(scroll('Heading'))
    await app.settle(90, 6000)
  },
  steps: [
    { at: 0.5, move: { sel: 'button.keycam' }, dur: 0.9 },
    { at: 1.5, click: true },
    { at: 2.3, drag: [{ ruler: 0 }, { ruler: 6 }], dur: 1.4 },
    { at: 4.3, move: { slider: 'Heading' }, dur: 0.9 },
    { at: 5.3, drag: [{ slider: 'Heading' }, { slider: 'Heading', dx: 9 }], dur: 1.8 },
    { at: 7.6, move: { slider: 'Tilt' }, dur: 0.6 },
    { at: 8.3, drag: [{ slider: 'Tilt' }, { slider: 'Tilt', dx: -35 }], dur: 1.2 },
    { at: 10.0, move: { sel: 'button.keycam' }, dur: 0.9 },
    { at: 11.0, click: true },
    { at: 11.8, drag: [{ ruler: 6 }, { ruler: 0 }], dur: 0.7 },
    { at: 12.9, click: { sel: 'button.play' }, dur: 0.6 },
  ],
}
