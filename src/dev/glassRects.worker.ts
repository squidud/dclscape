import { straighten } from './glassRects'
self.onmessage = (e: MessageEvent<{ id: number; p: Uint8Array<ArrayBuffer>; a: Uint8Array<ArrayBuffer> }>) => {
  const { glass, geo, panes } = straighten(e.data.p, e.data.a)
  self.postMessage({ id: e.data.id, glass, geo, panes }, { transfer: [glass.buffer, geo.buffer, panes.buffer] })
}
