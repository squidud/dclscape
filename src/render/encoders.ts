// File encoders that run in the browser without native dependencies.

// --- 16-bit PNG ---------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

async function zlib(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate')
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(cs)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * Encode float RGBA pixels (bottom-up, 0..1) to a 16-bit RGB PNG.
 * Optional text chunks carry metadata (log curve, gamut, credits).
 */
export async function encodePNG16(px: Float32Array, w: number, h: number, text: Record<string, string> = {}): Promise<Blob> {
  const stride = 1 + w * 6
  const raw = new Uint8Array(stride * h)
  for (let y = 0; y < h; y++) {
    const src = (h - 1 - y) * w * 4
    let o = y * stride
    raw[o++] = 0 // filter: none
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        const v = Math.round(Math.min(1, Math.max(0, px[src + x * 4 + c])) * 65535)
        raw[o++] = v >> 8
        raw[o++] = v & 255
      }
    }
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, w)
  dv.setUint32(4, h)
  ihdr[8] = 16 // bit depth
  ihdr[9] = 2 // RGB
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)]
  for (const [k, v] of Object.entries(text)) parts.push(chunk('tEXt', new TextEncoder().encode(`${k}\0${v}`)))
  parts.push(chunk('IDAT', await zlib(raw)))
  parts.push(chunk('IEND', new Uint8Array()))
  return new Blob(parts as BlobPart[], { type: 'image/png' })
}

/** Float RGBA (bottom-up) -> 8-bit RGBA ImageData (top-down). */
export function toImageData(px: Float32Array, w: number, h: number, dither = true): ImageData {
  const out = new ImageData(w, h)
  const d = out.data
  for (let y = 0; y < h; y++) {
    const src = (h - 1 - y) * w * 4
    const dst = y * w * 4
    for (let x = 0; x < w * 4; x += 4) {
      // triangular dither before quantising to 8 bits to avoid banding in skies
      const n = dither ? (Math.random() + Math.random() - 1) / 255 : 0
      d[dst + x] = Math.min(255, Math.max(0, (px[src + x] + n) * 255 + 0.5))
      d[dst + x + 1] = Math.min(255, Math.max(0, (px[src + x + 1] + n) * 255 + 0.5))
      d[dst + x + 2] = Math.min(255, Math.max(0, (px[src + x + 2] + n) * 255 + 0.5))
      d[dst + x + 3] = 255
    }
  }
  return out
}
