// The window model without WebGPU (older macOS web views): the same steps as glassNet.ts, drawn with WebGL 2.
// A tensor is a texture array, four channels a layer, and each layer is drawn with one full-frame triangle.

import type { Step } from './glassNet'

const VS = `#version 300 es
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }`
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray; precision highp sampler2D;
uniform sampler2DArray x; uniform sampler2DArray big; uniform sampler2D w; uniform ivec3 si; uniform ivec3 so; uniform ivec2 at; uniform int z;
out vec4 o;
vec4 W(int i) { return texelFetch(w, ivec2(i & 1023, i >> 10), 0); }
`
const conv = (k: number, s: number, d: number, relu: boolean): string => `${HEAD}
void main() { ivec2 g = ivec2(gl_FragCoord.xy); vec4 a = W(at.y + z);
  for (int j = 0; j < ${k}; j++) { int y = g.y * ${s} + (j - ${k >> 1}) * ${d}; if (y < 0 || y >= si.y) continue;
    for (int i = 0; i < ${k}; i++) { int q = g.x * ${s} + (i - ${k >> 1}) * ${d}; if (q < 0 || q >= si.x) continue;
      int m = at.x + (z * si.z * ${k * k} + j * ${k} + i) * 4;
      for (int c = 0; c < si.z; c++) { vec4 v = texelFetch(x, ivec3(q, y, c), 0); a += W(m) * v.x + W(m + 1) * v.y + W(m + 2) * v.z + W(m + 3) * v.w; m += ${k * k * 4}; } } }
  o = ${relu ? 'max(a, vec4(0.0))' : 'a'}; }`
const up = (cat: boolean): string => `${HEAD}
void main() { ivec2 g = ivec2(gl_FragCoord.xy);
  ${cat ? 'if (z >= si.z) { o = texelFetch(big, ivec3(g, z - si.z), 0); return; }' : ''}
  vec2 s = vec2(si.xy), q = clamp((vec2(g) + 0.5) * s / vec2(so.xy) - 0.5, vec2(0.0), s - 1.0); ivec2 i = ivec2(q); vec2 f = q - floor(q); ivec2 n = min(i + 1, si.xy - 1);
  o = mix(mix(texelFetch(x, ivec3(i, z), 0), texelFetch(x, ivec3(n.x, i.y, z), 0), f.x), mix(texelFetch(x, ivec3(i.x, n.y, z), 0), texelFetch(x, ivec3(n, z), 0), f.x), f.y)${cat ? '' : ' + texelFetch(big, ivec3(g, z), 0)'}; }`
const LAST = `${HEAD}
void main() { float y = texelFetch(x, ivec3(ivec2(gl_FragCoord.xy), 0), 0).x; o = vec4(1.0 / (1.0 + exp(-y))); }`

interface Tensor { w: number; h: number; c: number; t: WebGLTexture }

/** builds the model in this canvas; returns: picture (RGBA bytes, top row first) -> how likely each pixel is glass, 0-255 */
export function glassNetGl(canvas: OffscreenCanvas | HTMLCanvasElement, steps: Step[], weights: ArrayBuffer, width: number, height: number): (rgba: Uint8Array) => Uint8Array {
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, alpha: true, powerPreference: 'high-performance' }) as WebGL2RenderingContext | null
  if (gl == null) throw new Error('no WebGL 2 here')
  if (gl.getExtension('EXT_color_buffer_float') == null) throw new Error('this graphics card cannot draw to float textures')
  const programs = new Map<string, { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }>()
  const program = (key: string, fs: string): { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> } => {
    let r = programs.get(key)
    if (r != null) return r
    const p = gl.createProgram()
    for (const [type, code] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]] as const) { const s = gl.createShader(type)!; gl.shaderSource(s, code); gl.compileShader(s); gl.attachShader(p, s) }
    gl.linkProgram(p)
    if (gl.getProgramParameter(p, gl.LINK_STATUS) !== true) throw new Error(`shader ${key}: ${gl.getProgramInfoLog(p) ?? ''}${(gl.getAttachedShaders(p) ?? []).map(s => gl.getShaderInfoLog(s) ?? '').join(' ')}`)
    r = { p, u: Object.fromEntries(['x', 'big', 'w', 'si', 'so', 'at', 'z'].map(n => [n, gl.getUniformLocation(p, n)])) }
    programs.set(key, r)
    return r
  }
  const texture = (target: number): WebGLTexture => {
    const t = gl.createTexture()
    gl.bindTexture(target, t)
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(target, k, v)
    return t
  }
  const tensor = (w: number, h: number, c: number): Tensor => { const t = texture(gl.TEXTURE_2D_ARRAY); gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA16F, w, h, c); return { w, h, c, t } }

  const n = Math.ceil(weights.byteLength / 16), rows = Math.ceil(n / 1024), padded = new Float32Array(rows * 4096)
  padded.set(new Float32Array(weights))
  const wt = texture(gl.TEXTURE_2D)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 1024, rows)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, rows, gl.RGBA, gl.FLOAT, padded)

  const T: Record<string, Tensor> = { x: tensor(width, height, 1) }, jobs: { r: ReturnType<typeof program>; i: Tensor; g: Tensor | null; o: Tensor; at: [number, number] }[] = []
  for (const s of steps) {
    const i = T[s.in], g = s.big != null ? T[s.big] : null
    const o = g == null ? tensor(Math.ceil(i.w / s.stride), Math.ceil(i.h / s.stride), Math.ceil(s.co / 4)) : tensor(g.w, g.h, s.op === 'upcat' ? i.c + g.c : g.c)
    T[s.out] = o
    jobs.push({ r: g == null ? program([s.k, s.stride, s.dil, s.relu].join(), conv(s.k, s.stride, s.dil, s.relu)) : program(s.op, up(s.op === 'upcat')), i, g, o, at: [(s.w ?? 0) / 4, (s.b ?? 0) / 4] })
  }
  const end = texture(gl.TEXTURE_2D), fb = gl.createFramebuffer(), last = program('last', LAST), input = new Float32Array(width * height * 4), px = new Uint8Array(width * height * 4)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
  gl.bindVertexArray(gl.createVertexArray())
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, wt)
  const use = (r: ReturnType<typeof program>, i: Tensor, g: Tensor | null): void => {
    gl.useProgram(r.p)
    gl.uniform1i(r.u.x, 0); gl.uniform1i(r.u.big, 1); gl.uniform1i(r.u.w, 2)
    gl.uniform3i(r.u.si, i.w, i.h, i.c)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, i.t)
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, g?.t ?? null)
  }
  return rgba => {
    if (gl.isContextLost()) throw new Error('the graphics card was reset')
    for (let i = 0; i < input.length; i++) input[i] = i % 4 === 3 ? 0 : rgba[i] / 127.5 - 1
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, T.x.t)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, width, height, 1, gl.RGBA, gl.FLOAT, input)
    for (const { r, i, g, o, at } of jobs) {
      use(r, i, g)
      gl.uniform3i(r.u.so, o.w, o.h, o.c); gl.uniform2i(r.u.at, at[0], at[1])
      gl.viewport(0, 0, o.w, o.h)
      for (let z = 0; z < o.c; z++) { gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, o.t, 0, z); gl.uniform1i(r.u.z, z); gl.drawArrays(gl.TRIANGLES, 0, 3) }
    }
    use(last, T.y, null)
    gl.viewport(0, 0, width, height)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, end, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px)
    const out = new Uint8Array(width * height)
    for (let i = 0; i < out.length; i++) out[i] = px[i * 4]
    return out
  }
}
