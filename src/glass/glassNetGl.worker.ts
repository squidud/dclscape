import type { Step } from './glassNet'
import { glassNetGl } from './glassNetGl'

interface Start { steps: Step[]; weights: ArrayBuffer; width: number; height: number }
let net: ((rgba: Uint8Array) => Uint8Array) | null = null
self.onmessage = (e: MessageEvent<Start | { id: number; rgba: Uint8Array }>) => {
  const d = e.data, post = (m: unknown, t: Transferable[] = []): void => { (self as unknown as Worker).postMessage(m, t) }
  if ('steps' in d) {
    try { net = glassNetGl(new OffscreenCanvas(d.width, d.height), d.steps, d.weights, d.width, d.height); post({ ready: true }) } catch (x) { post({ error: x instanceof Error ? x.message : String(x) }) }
    return
  }
  try { const out = net!(d.rgba); post({ id: d.id, out }, [out.buffer]) } catch (x) { post({ id: d.id, error: x instanceof Error ? x.message : String(x) }) }
}
