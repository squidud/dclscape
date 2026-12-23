// Trailer clip: start a render with the native engine and watch the frames come in.
// Start the render engine first (native/engine: dcl-engine 5200, or set DCL_ENGINE_PORT).
// The render runs in real time while the recording steps frame by frame, so it plays back faster than it is.
export default {
  name: 'render', fps: 30, width: 1920, height: 1080, scale: 2, duration: 32, until: `/Export complete|could not|failed/i.test(document.querySelector('.modal')?.textContent ?? '')`, tail: 1.8,
  async setup(app) {
    await app.eval(`(async () => {
      localStorage.setItem('dclEnginePort', '${process.env.DCL_ENGINE_PORT ?? 5200}')
      // frames go nowhere: the folder picker can't open here
      const dir = { name: 'renders', kind: 'directory', queryPermission: async () => 'granted', requestPermission: async () => 'granted', getDirectoryHandle: async () => dir, getFileHandle: async name => ({ name, createWritable: async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} }) }) }
      window.showDirectoryPicker = async () => dir
      window.showSaveFilePicker = async o => dir.getFileHandle(o?.suggestedName ?? 'shot.mp4')
      const st = window.__dcl.store.getState()
      st.set(() => ({ name: 'Loop at Dusk', locationName: 'Chicago Loop', dayOfYear: 172, resolutionId: 'hd', lensId: 'optimo-24-290', bodyId: 'cine-drone', grain: 0.03, focusMode: 'auto', aimMode: 'free', annotations: [], placedLife: [], tracks: {}, duration: 1 }))
      for (const [k, v] of Object.entries({ lat: 41.8765, lon: -87.6400, alt: 420, heading: 25, pitch: -10, roll: 0, focal: 24, timeOfDay: 20.4, evComp: 0, haze: 0.05, coverage: 0.25, rain: 0, snow: 0, cars: 0.6 })) st.setValue(k, v)
      window.__dcl.store.getState().addKey('heading', 0, 18, 'linear'); window.__dcl.store.getState().addKey('heading', 1, 30, 'linear')
      window.__dcl.store.getState().setUI({ rightTab: 'output', timelineView: 'curves', selectedParam: 'heading', time: 0, playing: false, exportOpen: false })
      return 1
    })()`)
    await app.settle(90, 8000)
    await app.eval(`(async () => { for (let i = 0; i < 150 && /Placing traffic|Loading roads|Settling traffic|Roads loaded|Finding windows/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 1000)); return 1 })()`)
  },
  steps: [
    { at: 0.5, click: { text: 'Export' }, dur: 0.9 },
    { at: 2.0, click: { text: 'Native engine' }, dur: 0.7 },
    { at: 3.0, scroll: '.export-body', dur: 0.9 },
    { at: 4.1, click: { sel: '.modal button.primary.big' }, dur: 0.8 },
    { at: 5.4, move: [1560, 860], dur: 0.8 },
  ],
}
