// Tile memory: makes room for more map tiles without losing any detail.
//
// 1. Compression. Tile textures arrive as plain RGBA (4 bytes a pixel, ~80% of
//    a tile's memory). The GPU encodes each to BC7 (1 byte a pixel) as the tile
//    loads: no visible loss (median 42 dB PSNR, 0.006% of values off by more
//    than 16 levels), ~0.2 ms a texture. The same cache then holds ~2.3x the
//    tiles, so a big view needs fewer pieces and fewer passes.
// 2. System memory. A tile dropped from the GPU cache keeps its geometry and
//    compressed texture in RAM, keyed by its place in the tile tree. When the
//    same tile is needed again (the next pass of a frame, the next frame) it
//    comes back without a download, a parse or its normals: ~3x faster reloads.
//
// Page memory is the limit here, not the GPU: the browser garbage-collects
// harder the more it holds, and at ~8 GB a 4K export froze for 10 s at a time
// and then crashed. So the compressed copy of a loaded tile's texture waits in
// GPU memory (read back only when the tile is kept), each tile drops its
// downloaded file once parsed, and the kept tiles stay under a fixed cap.
//
// Both are on when the GPU supports BC7 (EXT_texture_compression_bptc, any
// desktop GPU); without it tiles load as before.

import {
  ExternalTexture, LinearFilter, SRGBColorSpace,
  type BufferGeometry, type Material, type Mesh, type Object3D, type Texture, type WebGLRenderer,
} from 'three'

export const tileMemory = {
  /** compress tile textures to BC7 as they load */
  compress: true,
  /** keep tiles evicted from the GPU cache in system memory */
  keep: true,
  /** most system memory the kept tiles may take */
  keepCapBytes: defaultKeepCap(),
  stats: { compressed: 0, compressMs: 0, savedBytes: 0, kept: 0, restored: 0, keptBytes: 0, full: 0, notKept: 0 },
  plugin: null as TileMemoryPlugin | null,
}

function defaultKeepCap(): number {
  // navigator.deviceMemory reports at most 8 (GB). The page itself is the
  // tighter limit: it has to stay well under ~8 GB in all (see above)
  const gb = (navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 8
  return (gb < 8 ? gb / 8 : 2.5) * 2 ** 30
}

// ---------------------------------------------------------------------------
// BC7 encoder (mode 6: one RGBA endpoint pair, 4-bit indices), on the GPU.
// One fragment = one 4x4 block. Endpoints from the block's principal axis,
// then the best of the four p-bit choices, one least-squares refit.

const VS = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1); gl_Position = vec4(p, 0., 1.); }`

const FS = `#version 300 es
precision highp float; precision highp int;
uniform highp sampler2D src;
out uvec4 o;
const float W[16] = float[16](0.,4.,9.,13.,17.,21.,26.,30.,34.,38.,43.,47.,51.,55.,60.,64.);
vec4 px[16];
uvec4 bits; int pos;
void put(uint v, int n){
  int w = pos >> 5, s = pos & 31;
  bits[w] |= v << uint(s);
  if (s + n > 32) bits[w + 1] |= v >> uint(32 - s);
  pos += n;
}
vec4 ep(uvec4 q, uint p){ return vec4(q * 2u + p); }
vec4 pal(vec4 a, vec4 b, int i){ return floor(((64. - W[i]) * a + W[i] * b + 32.) / 64.); }
uvec4 quant(vec4 c, uint p){ return uvec4(clamp(floor((c - float(p)) / 2. + .5), 0., 127.)); }
float fit(vec4 a, vec4 b, out int idx[16]){
  vec4 P[16]; for (int i = 0; i < 16; i++) P[i] = pal(a, b, i);
  float err = 0.;
  for (int k = 0; k < 16; k++){
    float best = 1e30; int bi = 0;
    for (int i = 0; i < 16; i++){ vec4 d = px[k] - P[i]; float e = dot(d, d); if (e < best){ best = e; bi = i; } }
    idx[k] = bi; err += best;
  }
  return err;
}
void main(){
  ivec2 b = ivec2(gl_FragCoord.xy) * 4;
  vec4 mean = vec4(0.);
  for (int k = 0; k < 16; k++){ px[k] = floor(texelFetch(src, b + ivec2(k & 3, k >> 2), 0) * 255. + .5); mean += px[k]; }
  mean /= 16.;
  mat4 C = mat4(0.);
  for (int k = 0; k < 16; k++){ vec4 d = px[k] - mean; C += outerProduct(d, d); }
  vec4 ax = vec4(.577, .577, .577, 0.);
  for (int i = 0; i < 8; i++){ ax = C * ax; float l = length(ax); ax = l > 1e-6 ? ax / l : vec4(.577, .577, .577, 0.); }
  float lo = 1e30, hi = -1e30;
  for (int k = 0; k < 16; k++){ float t = dot(px[k] - mean, ax); lo = min(lo, t); hi = max(hi, t); }
  vec4 e0 = clamp(mean + ax * lo, 0., 255.), e1 = clamp(mean + ax * hi, 0., 255.);
  int idx[16], bidx[16]; float best = 1e30; uvec4 bq0, bq1; uint bp0 = 0u, bp1 = 0u;
  for (int it = 0; it < 2; it++){
    for (int pc = 0; pc < 4; pc++){
      uint p0 = uint(pc & 1), p1 = uint(pc >> 1);
      uvec4 q0 = quant(e0, p0), q1 = quant(e1, p1);
      float err = fit(ep(q0, p0), ep(q1, p1), idx);
      if (err < best){ best = err; bq0 = q0; bq1 = q1; bp0 = p0; bp1 = p1; for (int k = 0; k < 16; k++) bidx[k] = idx[k]; }
    }
    if (it == 1) break;
    float aa = 0., ab = 0., bb = 0.; vec4 ax2 = vec4(0.), bx = vec4(0.);
    for (int k = 0; k < 16; k++){ float w = W[bidx[k]] / 64., v = 1. - w; aa += v * v; ab += v * w; bb += w * w; ax2 += v * px[k]; bx += w * px[k]; }
    float det = aa * bb - ab * ab;
    if (abs(det) < 1e-6) break;
    e0 = clamp((ax2 * bb - bx * ab) / det, 0., 255.); e1 = clamp((bx * aa - ax2 * ab) / det, 0., 255.);
  }
  // the anchor (pixel 0) index must have its top bit clear: swap the endpoints
  if (bidx[0] >= 8){ uvec4 t = bq0; bq0 = bq1; bq1 = t; uint tp = bp0; bp0 = bp1; bp1 = tp; for (int k = 0; k < 16; k++) bidx[k] = 15 - bidx[k]; }
  bits = uvec4(0u); pos = 0;
  put(64u, 7);
  put(bq0.r, 7); put(bq1.r, 7); put(bq0.g, 7); put(bq1.g, 7);
  put(bq0.b, 7); put(bq1.b, 7); put(bq0.a, 7); put(bq1.a, 7);
  put(bp0, 1); put(bp1, 1);
  put(uint(bidx[0]), 3);
  for (int k = 1; k < 16; k++) put(uint(bidx[k]), 4);
  o = bits;
}`

const BPTC_RGBA = 0x8E8C, BPTC_SRGB = 0x8E8D
const GL_WRAP: Record<number, number> = { 1000: 0x2901, 1001: 0x812F, 1002: 0x8370 }

/**
 * What a BC7 tile texture needs to be put back on the GPU. Its compressed
 * bytes sit in a GPU buffer while the tile is loaded (`buf`) and in system
 * memory while it is kept (`bytes`).
 */
interface Bc7Data { w: number; h: number; srgb: boolean; wrapS: number; wrapT: number; size: number; buf: WebGLBuffer | null; bytes: Uint8Array | null }

class Bc7Encoder {
  private gl: WebGL2RenderingContext
  private prog: WebGLProgram
  private srcLoc: WebGLUniformLocation | null
  private vao: WebGLVertexArrayObject
  private fb: WebGLFramebuffer
  private src: WebGLTexture
  private targets = new Map<string, WebGLTexture>()
  private pbo: WebGLBuffer
  private pboSize = 0

  private renderer: WebGLRenderer

  constructor(renderer: WebGLRenderer) {
    this.renderer = renderer
    const gl = this.gl = renderer.getContext() as WebGL2RenderingContext
    if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) throw new Error('WebGL2 needed')
    if (gl.getExtension('EXT_texture_compression_bptc') == null) throw new Error('no BC7 support')
    const sh = (type: number, s: string): WebGLShader => {
      const x = gl.createShader(type)!
      gl.shaderSource(x, s); gl.compileShader(x)
      if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x) ?? 'shader')
      return x
    }
    const p = this.prog = gl.createProgram()!
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link')
    this.srcLoc = gl.getUniformLocation(p, 'src')
    this.vao = gl.createVertexArray()!
    this.fb = gl.createFramebuffer()!
    this.src = gl.createTexture()!
    this.pbo = gl.createBuffer()!
  }

  private target(bw: number, bh: number): WebGLTexture {
    const gl = this.gl, k = `${bw}x${bh}`
    let t = this.targets.get(k)
    if (t == null) {
      t = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, bw, bh)
      this.targets.set(k, t)
    }
    return t
  }

  /** compress an image into a new GPU texture; with keepCopy the compressed bytes also stay in a GPU buffer of their own */
  encode(img: TexImageSource & { width: number; height: number }, data: { w: number; h: number; srgb: boolean; wrapS: number; wrapT: number }, keepCopy: boolean): { tex: WebGLTexture; size: number; buf: WebGLBuffer | null } | null {
    const gl = this.gl, { w, h } = data
    if ((w & 3) !== 0 || (h & 3) !== 0 || w === 0 || h === 0) return null
    const bw = w >> 2, bh = h >> 2, size = bw * bh * 16
    gl.bindVertexArray(null)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
    gl.activeTexture(gl.TEXTURE0)
    const tgt = this.target(bw, bh) // before binding the source: creating a target rebinds unit 0
    gl.bindTexture(gl.TEXTURE_2D, this.src)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, img)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tgt, 0)
    gl.drawBuffers([gl.COLOR_ATTACHMENT0])
    gl.viewport(0, 0, bw, bh)
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST); gl.colorMask(true, true, true, true)
    gl.useProgram(this.prog); gl.uniform1i(this.srcLoc, 0)
    gl.bindVertexArray(this.vao); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindVertexArray(null)
    // GPU to GPU: framebuffer -> pixel buffer -> compressed texture
    const pbo = keepCopy ? gl.createBuffer()! : this.pbo
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
    if (keepCopy) gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STATIC_COPY)
    else if (this.pboSize < size) { gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_COPY); this.pboSize = size }
    gl.readPixels(0, 0, bw, bh, gl.RGBA_INTEGER, gl.UNSIGNED_INT, 0)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    const out = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, out)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo)
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, data.srgb ? BPTC_SRGB : BPTC_RGBA, w, h, 0, size, 0)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
    this.params(out, data)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.renderer.resetState()
    return { tex: out, size, buf: keepCopy ? pbo : null }
  }

  /** a GPU buffer's bytes, in system memory (the GPU finished with it long ago) */
  read(buf: WebGLBuffer, size: number): Uint8Array {
    const gl = this.gl, out = new Uint8Array(size)
    gl.bindBuffer(gl.COPY_READ_BUFFER, buf)
    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out)
    gl.bindBuffer(gl.COPY_READ_BUFFER, null)
    return out
  }

  /** system-memory bytes back into a GPU buffer, and a texture made from it */
  restore(d: Bc7Data): { tex: WebGLTexture; buf: WebGLBuffer } {
    const gl = this.gl, buf = gl.createBuffer()!
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buf)
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, d.bytes!, gl.STATIC_COPY)
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, d.srgb ? BPTC_SRGB : BPTC_RGBA, d.w, d.h, 0, d.size, 0)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
    this.params(tex, d)
    this.renderer.resetState()
    return { tex, buf }
  }

  deleteTexture(t: WebGLTexture): void { this.gl.deleteTexture(t) }
  deleteBuffer(b: WebGLBuffer): void { this.gl.deleteBuffer(b) }

  private params(t: WebGLTexture, d: { wrapS: number; wrapT: number }): void {
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, d.wrapS); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, d.wrapT)
    // tile textures have no mipmaps (TileCompressionPlugin turns them off)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  }

  dispose(): void {
    const gl = this.gl
    for (const t of this.targets.values()) gl.deleteTexture(t)
    gl.deleteTexture(this.src); gl.deleteFramebuffer(this.fb); gl.deleteBuffer(this.pbo); gl.deleteVertexArray(this.vao); gl.deleteProgram(this.prog)
  }
}

// ---------------------------------------------------------------------------

interface EngineData { scene: Object3D | null; materials: Material[] | null; geometry: BufferGeometry[] | null; textures: Texture[] | null; metadata: unknown }
interface TileLike { engineData: EngineData; parent: TileLike | null; children: TileLike[]; internal: { hasUnrenderableContent: boolean } }
interface Kept { scene: Object3D; materials: Material[]; geometry: BufferGeometry[]; textures: Texture[]; metadata: unknown; bytes: number }
interface TilesLike {
  plugins: { fetchData?: (url: string, o: unknown) => unknown }[]
  fetchData: (url: string, o: unknown) => Promise<Response>
  parseTile: (buffer: ArrayBuffer, tile: TileLike, ext: string, url: string, signal: AbortSignal) => Promise<void>
  addEventListener: (type: string, cb: (e: never) => void) => void
  removeEventListener: (type: string, cb: (e: never) => void) => void
}

/**
 * Page memory one tile-index node takes (its JSON, bounds, transform and
 * traversal state), counted in the tile cache so that index files nothing
 * uses get unloaded like any other tile. They used to count as nothing: an
 * export (which lifts the cache's item cap) never unloaded one, and the tree
 * grew to 1.4 million nodes, 90% of them under index files no view used.
 */
const INDEX_NODE_BYTES = 1024

/** stands in for a download when the tile is kept in system memory */
const KEPT = { dclKeptTile: true }

const bc7Of = (t: Texture): Bc7Data | undefined => (t.userData as { bc7?: Bc7Data }).bc7

/**
 * A tile's place in the tile tree ("2/0/3/"). Not its file: Google names the
 * same tile's file anew each time the index above it is downloaded again,
 * while the tree itself stays the same.
 */
function treeKey(tile: TileLike): string | null {
  let k = '', t = tile
  while (t.parent != null) {
    const i = t.parent.children.indexOf(t)
    if (i < 0) return null
    k = `${i}/${k}`
    t = t.parent
  }
  return k
}

export class TileMemoryPlugin {
  name = 'DCL_TILE_MEMORY'
  // first in line: parseTile and fetchData must run before the renderer's and
  // the auth plugin's, and disposeTile before the renderer clears the tile
  priority = -2000
  private tiles: TilesLike | null = null
  private enc: Bc7Encoder | null = null
  private renderer: WebGLRenderer
  /** kept tiles by place in the tree, oldest first */
  private kept = new Map<string, Kept>()
  /** kept tiles whose reload has started */
  private claimed = new Map<string, Kept>()
  private keyOf = new WeakMap<object, string>()
  /** the tile each download in flight is for (announced right after fetchData) */
  private urlTile = new Map<string, TileLike>()
  private onDownloadStart = (e: { url: string; tile: TileLike }): void => {
    if (this.keepOn && this.kept.size > 0) this.urlTile.set(e.url, e.tile)
  }
  // a parsed tile keeps its whole download alive through the glTF loader's
  // leftovers (~a third of its size again). Only Google's copyright line is
  // read from them (attribution): keep that, let the rest go
  private onLoadModel = (e: { tile: TileLike }): void => {
    const ed = e.tile.engineData
    const m = ed.metadata as { asset?: { copyright?: string } } | null
    if (m != null && 'parser' in m) ed.metadata = { asset: { copyright: m.asset?.copyright ?? '' } }
  }

  constructor(options: { renderer: WebGLRenderer }) {
    this.renderer = options.renderer
  }

  init(tiles: TilesLike): void {
    this.tiles = tiles
    try { this.enc = new Bc7Encoder(this.renderer) } catch (e) { this.enc = null; console.warn('Tile compression off:', (e as Error).message) }
    tiles.addEventListener('tile-download-start', this.onDownloadStart)
    tiles.addEventListener('load-model', this.onLoadModel)
    tileMemory.plugin = this
  }

  get active(): boolean { return this.enc != null }

  private indexBytes = new WeakMap<object, number>()

  /** the tile cache asks this of every tile, on top of the renderer's own count */
  calculateBytesUsed(tile: TileLike): number {
    if (!tile.internal.hasUnrenderableContent || tile.children.length === 0) return 0
    let b = this.indexBytes.get(tile)
    if (b == null) {
      // the nodes this index file brought (nested index files count their own)
      let n = 0
      const walk = (t: { children?: unknown[] }): void => { n++; for (const c of t.children ?? []) walk(c as { children?: unknown[] }) }
      for (const c of tile.children) walk(c)
      b = n * INDEX_NODE_BYTES
      this.indexBytes.set(tile, b)
    }
    return b
  }
  private get keepOn(): boolean { return this.enc != null && tileMemory.compress && tileMemory.keep }

  private tileKey(tile: TileLike): string | null {
    let k: string | null | undefined = this.keyOf.get(tile)
    if (k == null) { k = treeKey(tile); if (k != null) this.keyOf.set(tile, k) }
    return k
  }

  /** the download the other plugins / the renderer would have made */
  private nextFetch(url: string, options: unknown): Promise<unknown> {
    const tiles = this.tiles!
    for (const p of tiles.plugins) {
      if (p === (this as unknown) || p.fetchData == null) continue
      const r = p.fetchData(url, options)
      if (r) return r as Promise<unknown>
    }
    return tiles.fetchData(url, options)
  }

  fetchData(url: string, options: unknown): Promise<unknown> | null {
    if (!this.keepOn || this.kept.size === 0) return null
    // which tile this is for is only announced after this call returns
    return Promise.resolve().then(() => {
      const tile = this.urlTile.get(url)
      this.urlTile.delete(url)
      const k = tile == null ? null : this.tileKey(tile)
      const e = k == null ? undefined : this.kept.get(k)
      if (k == null || e == null) return this.nextFetch(url, options)
      this.kept.delete(k)
      this.claimed.set(k, e)
      return KEPT
    })
  }

  parseTile(buffer: unknown, tile: TileLike, ext: string, url: string, signal: AbortSignal): Promise<boolean> | null {
    const k = this.tileKey(tile) // while the tree above it is intact
    if (buffer !== KEPT) return null
    const e = k == null ? undefined : this.claimed.get(k)
    if (k == null || e == null || this.enc == null) return this.refetch(tile, ext, url, signal)
    this.claimed.delete(k)
    tileMemory.stats.keptBytes -= e.bytes
    for (const t of e.textures) {
      const d = bc7Of(t)
      if (d == null || d.bytes == null) continue
      const r = this.enc.restore(d)
      ;(t as ExternalTexture).sourceTexture = r.tex
      d.buf = r.buf; d.bytes = null
    }
    e.scene.traverse(c => { c.userData.tile = tile }) // the tile object is new if the index above it was reloaded
    const ed = tile.engineData
    ed.scene = e.scene; ed.materials = e.materials; ed.geometry = e.geometry; ed.textures = e.textures; ed.metadata = e.metadata
    tileMemory.stats.restored++
    return Promise.resolve(true)
  }

  /** the kept copy went missing: load the tile the normal way */
  private async refetch(tile: TileLike, ext: string, url: string, signal: AbortSignal): Promise<boolean> {
    const tiles = this.tiles!
    const r = (await this.nextFetch(url, { signal })) as Response
    if (!r.ok) throw new Error(`Failed to load model with error code ${r.status}`)
    await tiles.parseTile(await r.arrayBuffer(), tile, ext, url, signal)
    return true
  }

  processTileModel(scene: Object3D): void {
    const enc = this.enc
    if (enc == null || !tileMemory.compress) return
    const keepCopy = tileMemory.keep
    const done = new Map<Texture, Texture>()
    const old: Texture[] = []
    const t0 = performance.now()
    scene.traverse(c => {
      const m = (c as Mesh).material as (Material & { map?: Texture | null }) | undefined
      const t = m?.map
      if (m == null || t == null) return
      const swapped = done.get(t)
      if (swapped != null) { m.map = swapped; m.needsUpdate = true; return }
      const img = t.image as { width?: number; height?: number } | null
      if (!(img instanceof ImageBitmap) || img.width === 0) return
      const data = { w: img.width, h: img.height, srgb: t.colorSpace === SRGBColorSpace, wrapS: GL_WRAP[t.wrapS] ?? 0x812F, wrapT: GL_WRAP[t.wrapT] ?? 0x812F }
      const r = enc.encode(img, data, keepCopy)
      if (r == null) return
      const x = new ExternalTexture(r.tex)
      x.colorSpace = t.colorSpace; x.wrapS = t.wrapS; x.wrapT = t.wrapT; x.flipY = t.flipY; x.channel = t.channel
      x.minFilter = LinearFilter; x.magFilter = LinearFilter; x.generateMipmaps = false
      x.userData.byteLength = r.buf != null ? 2 * r.size : r.size // the tile cache counts this (texture + copy)
      x.userData.bc7 = { ...data, size: r.size, buf: r.buf, bytes: null } satisfies Bc7Data
      tileMemory.stats.savedBytes += data.w * data.h * 4 - r.size
      tileMemory.stats.compressed++
      m.map = x; m.needsUpdate = true
      done.set(t, x); old.push(t)
    })
    for (const t of old) { (t.image as ImageBitmap).close(); t.dispose() }
    tileMemory.stats.compressMs += performance.now() - t0
  }

  disposeTile(tile: TileLike): void {
    const k = this.tileKey(tile)
    // a reload from memory that was cancelled before it ran: keep it kept
    const c = k == null ? undefined : this.claimed.get(k)
    if (k != null && c != null) { this.claimed.delete(k); this.kept.set(k, c) }
    const ed = tile.engineData
    if (ed.scene == null || this.enc == null) return
    const textures = ed.textures ?? []
    let keep = this.keepOn && k != null && !this.kept.has(k)
    // geometry stays on the CPU after upload: the renderer's dispose next only frees the GPU copies
    let bytes = 0
    for (const g of ed.geometry ?? []) {
      for (const name in g.attributes) bytes += g.attributes[name].array.byteLength
      if (g.index != null) bytes += g.index.array.byteLength
    }
    for (const t of textures) {
      const d = bc7Of(t)
      if (d == null || d.buf == null) keep = false // a plain texture: the renderer closes its image now
      else bytes += d.size
    }
    // Full: keep what is kept. The pieces of a frame are visited in the same
    // order every pass, so dropping the oldest to make room would drop exactly
    // the tiles the next pass needs first, every time
    if (keep && tileMemory.stats.keptBytes + bytes > tileMemory.keepCapBytes) { keep = false; tileMemory.stats.full++ }
    for (const t of textures) {
      const d = bc7Of(t)
      if (d == null) continue
      if (d.buf != null) {
        if (keep) d.bytes = this.enc.read(d.buf, d.size)
        this.enc.deleteBuffer(d.buf); d.buf = null
      }
      const x = t as ExternalTexture
      if (x.sourceTexture != null) { this.enc.deleteTexture(x.sourceTexture as WebGLTexture); x.sourceTexture = null }
    }
    if (!keep) { if (this.keepOn) tileMemory.stats.notKept++; return }
    this.kept.set(k!, { scene: ed.scene, materials: ed.materials ?? [], geometry: ed.geometry ?? [], textures, metadata: ed.metadata, bytes })
    tileMemory.stats.kept++
    tileMemory.stats.keptBytes += bytes
  }

  /** forget every kept tile */
  clear(): void {
    this.kept.clear(); this.claimed.clear()
    tileMemory.stats.keptBytes = 0
  }

  get keptCount(): number { return this.kept.size }

  dispose(): void {
    this.tiles?.removeEventListener('tile-download-start', this.onDownloadStart)
    this.tiles?.removeEventListener('load-model', this.onLoadModel)
    this.urlTile.clear()
    this.clear()
    this.enc?.dispose()
    this.enc = null
    if (tileMemory.plugin === this) tileMemory.plugin = null
  }
}
