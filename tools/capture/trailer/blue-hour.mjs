// Trailer clip: the Chicago Loop from over the lake; drag the time of day from late
// afternoon into blue hour as the windows light up, then turn the city lights up.
export default {
  name: 'blue-hour', fps: 30, width: 1920, height: 1080, scale: 2, duration: 11,
  async setup(app) {
    await app.eval(`(async () => {
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Loop at Blue Hour', locationName: 'Chicago Loop', dayOfYear: 288, lensId: 'heli-zoom', cityLights: 1, grain: 0.05, focusMode: 'manual', annotations: [], placedLife: [] }))
      for (const [k, v] of Object.entries({ lat: 41.8800, lon: -87.6105, alt: 300, heading: 276, pitch: 2, focal: 30, focus: 3000, tstop: 5.6, tLat: 41.8819, tLon: -87.6278, timeOfDay: 16.55, evComp: -0.3, haze: 0.015, coverage: 0.25, rain: 0, snow: 0, cars: 0.7 })) st.setValue(k, v)
      st.setUI({ rightTab: 'environment' })
      return 1
    })()`)
    await app.settle(90, 4000)
    // traffic is placed on the measured roads over a few seconds: start once it is done
    await app.eval(`(async () => { for (let i = 0; i < 120 && /Placing traffic|Loading roads|Settling traffic|Roads loaded/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 1000)); return 1 })()`)
  },
  steps: [
    { at: 0.6, move: { slider: 'Local solar time' }, dur: 1.0 },
    { at: 1.9, drag: [{ slider: 'Local solar time' }, { slider: 'Local solar time', dx: 125 }], dur: 5.0 },
    { at: 7.6, move: { slider: 'City lights' }, dur: 0.8 },
    { at: 8.6, drag: [{ slider: 'City lights' }, { slider: 'City lights', dx: 12 }], dur: 1.6 },
  ],
}
