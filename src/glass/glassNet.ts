// Runs the small window model (public/glass, made with tools/glassmark/small.py) on the graphics card: as WebGPU
// compute shaders, or where the web view has no WebGPU, with WebGL 2 (glassNetGl.ts) in a worker.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any

/** picture size: 60 x 45 m of wall at 8 pixels a metre */
export const NW = 480, NH = 360

export interface Step { op: 'conv' | 'upadd' | 'upcat'; in: string; out: string; big?: string; co: number; k: number; stride: number; dil: number; relu: boolean; w?: number; b?: number }
interface Tensor { w: number; h: number; c: number; b: Any }

const HEAD = 'struct P { iw:u32, ih:u32, ic:u32, ow:u32, oh:u32, oc:u32, w:u32, b:u32 }; @group(0) @binding(0) var<uniform> p: P;'
const conv = (k: number, s: number, d: number, relu: boolean): string => `${HEAD}
@group(0) @binding(1) var<storage, read> x: array<vec4f>; @group(0) @binding(2) var<storage, read_write> o: array<vec4f>; @group(0) @binding(3) var<storage, read> w: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) { if (g.x >= p.ow || g.y >= p.oh) { return; } var a = w[p.b + g.z];
 for (var j = 0; j < ${k}; j++) { let y = i32(g.y) * ${s} + (j - ${k >> 1}) * ${d}; if (y < 0 || y >= i32(p.ih)) { continue; }
  for (var i = 0; i < ${k}; i++) { let q = i32(g.x) * ${s} + (i - ${k >> 1}) * ${d}; if (q < 0 || q >= i32(p.iw)) { continue; }
   let e = (u32(y) * p.iw + u32(q)) * p.ic; var m = p.w + (g.z * p.ic * ${k * k}u + u32(j * ${k} + i)) * 4u;
   for (var c = 0u; c < p.ic; c++) { let v = x[e + c]; a += w[m] * v.x + w[m + 1u] * v.y + w[m + 2u] * v.z + w[m + 3u] * v.w; m += ${k * k * 4}u; } } }
 o[(g.y * p.ow + g.x) * p.oc + g.z] = ${relu ? 'max(a, vec4f(0.))' : 'a'}; }`
const up = (cat: boolean): string => `${HEAD}
@group(0) @binding(1) var<storage, read> x: array<vec4f>; @group(0) @binding(2) var<storage, read_write> o: array<vec4f>; @group(0) @binding(3) var<storage, read> b: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) { if (g.x >= p.ow || g.y >= p.oh) { return; } let at = (g.y * p.ow + g.x) * p.oc + g.z;
 ${cat ? 'if (g.z >= p.ic) { o[at] = b[(g.y * p.ow + g.x) * (p.oc - p.ic) + g.z - p.ic]; return; }' : ''}
 let z = vec2f(f32(p.iw), f32(p.ih)); let q = clamp((vec2f(g.xy) + .5) * z / vec2f(f32(p.ow), f32(p.oh)) - .5, vec2f(0.), z - 1.); let i = vec2u(q); let f = q - floor(q); let n = min(i + 1u, vec2u(p.iw, p.ih) - 1u);
 let r = mix(mix(x[(i.y * p.iw + i.x) * p.ic + g.z], x[(i.y * p.iw + n.x) * p.ic + g.z], f.x), mix(x[(n.y * p.iw + i.x) * p.ic + g.z], x[(n.y * p.iw + n.x) * p.ic + g.z], f.x), f.y); o[at] = r${cat ? '' : ' + b[at]'}; }`

// WebGPU usage flags (the types aren't in this project)
const MAP_READ = 1, COPY_SRC = 4, COPY_DST = 8, UNIFORM = 64, STORAGE = 128

/** picture (RGBA bytes, top row first) -> how likely each pixel is glass, 0-255 */
export type GlassNet = (rgba: Uint8Array) => Promise<Uint8Array>

export async function loadGlassNet(onLost?: (why: string) => void): Promise<GlassNet> {
  const file = async (f: string): Promise<Response> => { const r = await fetch(`${import.meta.env.BASE_URL}glass/${f}`); if (!r.ok) throw new Error(`model file ${f} is missing`); return r }
  const steps = await (await file('windows.json')).json() as Step[]
  const weights = await (await file('windows.bin')).arrayBuffer()
  // (dev: ?glassgl tries the WebGL way)
  if (!(import.meta.env.DEV && location.search.includes('glassgl'))) {
    try { return await gpuNet(steps, weights, onLost) } catch (e) { console.info('glass model: WebGL instead of WebGPU,', e instanceof Error ? e.message : e) }
  }
  return await workerNet(steps, weights, onLost)
}

/** WebGL 2 in a worker, so the picture doesn't stutter; on this thread where a worker can't draw */
async function workerNet(steps: Step[], weights: ArrayBuffer, onLost?: (why: string) => void): Promise<GlassNet> {
  const worker = new Worker(new URL('./glassNetGl.worker.ts', import.meta.url), { type: 'module' })
  const waits = new Map<number, { ok: (o: Uint8Array) => void; no: (e: Error) => void }>()
  let id = 0
  const problem = await new Promise<string | null>(done => {
    worker.onerror = e => { done(e.message); for (const w of waits.values()) w.no(new Error(e.message)); waits.clear() }
    worker.onmessage = (e: MessageEvent<{ ready?: boolean; id?: number; out?: Uint8Array; error?: string }>) => {
      const d = e.data
      if (d.id == null) { done(d.ready === true ? null : d.error ?? 'failed'); return }
      const w = waits.get(d.id)
      waits.delete(d.id)
      if (d.out != null) w?.ok(d.out); else { w?.no(new Error(d.error)); onLost?.(d.error ?? 'failed') }
    }
    worker.postMessage({ steps, weights, width: NW, height: NH })
  })
  if (problem == null) return rgba => new Promise((ok, no) => { waits.set(++id, { ok, no }); worker.postMessage({ id, rgba }) })
  worker.terminate()
  const { glassNetGl } = await import('./glassNetGl')
  const net = glassNetGl(document.createElement('canvas'), steps, weights, NW, NH)
  return async rgba => net(rgba)
}

async function gpuNet(steps: Step[], weights: ArrayBuffer, onLost?: (why: string) => void): Promise<GlassNet> {
  const adapter = await (navigator as Any).gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (adapter == null) throw new Error('no WebGPU here')
  const dev: Any = await adapter.requestDevice()
  void dev.lost.then((i: Any) => onLost?.(String(i.message)))
  dev.addEventListener('uncapturederror', (e: Any) => console.error('glass model:', e.error.message))
  const buf = (n: number, usage = STORAGE | COPY_SRC | COPY_DST): Any => dev.createBuffer({ size: Math.ceil(n / 16) * 16, usage })
  const pipes: Record<string, Any> = {}
  const pipe = (key: string, code: string): Any => (pipes[key] ??= dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code }), entryPoint: 'main' } }))
  const wt = buf(weights.byteLength)
  dev.queue.writeBuffer(wt, 0, weights)
  const T: Record<string, Tensor> = { x: { w: NW, h: NH, c: 1, b: buf(NW * NH * 16) } }
  const jobs: [Any, Any, number, number, number][] = []
  for (const s of steps) {
    const i = T[s.in], g = s.big != null ? T[s.big] : null
    const o: Tensor = g == null
      ? { w: Math.ceil(i.w / s.stride), h: Math.ceil(i.h / s.stride), c: Math.ceil(s.co / 4), b: null }
      : { w: g.w, h: g.h, c: s.op === 'upcat' ? i.c + g.c : g.c, b: null }
    o.b = buf(o.w * o.h * o.c * 16)
    T[s.out] = o
    const p = g == null ? pipe([s.k, s.stride, s.dil, s.relu].join(), conv(s.k, s.stride, s.dil, s.relu)) : pipe(s.op, up(s.op === 'upcat'))
    const u = buf(32, UNIFORM | COPY_DST)
    dev.queue.writeBuffer(u, 0, new Uint32Array([i.w, i.h, i.c, o.w, o.h, o.c, (s.w ?? 0) / 4, (s.b ?? 0) / 4]))
    const entries = [u, i.b, o.b, g == null ? wt : g.b].map((b, n) => ({ binding: n, resource: { buffer: b } }))
    jobs.push([p, dev.createBindGroup({ layout: p.getBindGroupLayout(0), entries }), Math.ceil(o.w / 8), Math.ceil(o.h / 8), o.c])
  }
  const back = buf(NW * NH * 16, MAP_READ | COPY_DST)
  const input = new Float32Array(NW * NH * 4)
  return async rgba => {
    for (let i = 0; i < input.length; i++) input[i] = i % 4 === 3 ? 0 : rgba[i] / 127.5 - 1
    dev.queue.writeBuffer(T.x.b, 0, input)
    const e = dev.createCommandEncoder(), q = e.beginComputePass()
    for (const [p, g, a, b, c] of jobs) { q.setPipeline(p); q.setBindGroup(0, g); q.dispatchWorkgroups(a, b, c) }
    q.end()
    e.copyBufferToBuffer(T.y.b, 0, back, 0, NW * NH * 16)
    dev.queue.submit([e.finish()])
    await back.mapAsync(MAP_READ)
    const y = new Float32Array(back.getMappedRange()), out = new Uint8Array(NW * NH)
    for (let i = 0; i < out.length; i++) out[i] = Math.round(255 / (1 + Math.exp(-y[i * 4])))
    back.unmap()
    return out
  }
}
