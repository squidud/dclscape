// Light meter: downsamples the HDR scene (pre-exposure) to a tiny float
// buffer and reads it back asynchronously to get a centre-weighted log
// average, like a camera's evaluative metering. Also reports the colour
// average for auto white balance.

import { Pass } from 'postprocessing'
import { FloatType, NearestFilter, RGBAFormat, ShaderMaterial, Uniform, Vector2, WebGLRenderTarget, type WebGLRenderer } from 'three'

const W = 48, H = 27

export class MeterPass extends Pass {
  private target = new WebGLRenderTarget(W, H, { type: FloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false })
  private pixels = new Float32Array(W * H * 4)
  private pending = false
  private frame = 0
  interval = 4
  /** read back synchronously (export: the exposure must come from this exact frame) */
  sync = false
  /** pre-exposure gain of the frame being metered (removed from the result) */
  gain = 1
  private gainAtRender = 1
  onMeter: ((logAvgLum: number, rgb: [number, number, number]) => void) | null = null

  constructor() {
    super('MeterPass')
    this.needsSwap = false
    this.fullscreenMaterial = new ShaderMaterial({
      vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy*0.5+0.5; gl_Position = vec4(position.xy,1.0,1.0); }',
      fragmentShader: /* glsl */ `
        uniform sampler2D inputBuffer; uniform vec2 cell; varying vec2 vUv;
        void main() {
          vec3 s = vec3(0.0); float ll = 0.0;
          for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
            vec3 c = texture2D(inputBuffer, vUv + (vec2(float(x), float(y)) - 1.5) * cell * 0.25).rgb;
            s += c; ll += log(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 1e-7));
          }
          gl_FragColor = vec4(s / 16.0, ll / 16.0);
        }`,
      uniforms: { inputBuffer: new Uniform(null), cell: new Uniform(new Vector2(1 / W, 1 / H)) },
      depthTest: false, depthWrite: false,
    })
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    if (this.sync) { this.meterNow(renderer, inputBuffer); return }
    if (this.pending || this.frame++ % this.interval !== 0) return
    ;(this.fullscreenMaterial as ShaderMaterial).uniforms.inputBuffer.value = inputBuffer.texture
    renderer.setRenderTarget(this.target)
    renderer.render(this.scene, this.camera)
    renderer.setRenderTarget(null)
    this.gainAtRender = this.gain
    this.pending = true
    renderer.readRenderTargetPixelsAsync(this.target, 0, 0, W, H, this.pixels).then(() => {
      this.pending = false
      this.process()
    }).catch(() => { this.pending = false })
  }

  /**
   * Evaluative metering like a modern camera: centre-weighted zones, but the
   * brightest 20% (sun, specular glints, white roofs, sky) and the darkest
   * 5% of the weighted zones are excluded, so a single bright element no
   * longer pulls the whole exposure down.
   */
  private process(): void {
    const cells: { l: number; w: number }[] = []
    let wsum = 0, r = 0, g = 0, b = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const l = this.pixels[i + 3]
      if (!Number.isFinite(l)) continue
      const dx = (x + 0.5) / W - 0.5, dy = (y + 0.5) / H - 0.5
      const w = Math.exp(-(dx * dx * 4 + dy * dy * 6)) + 0.35
      cells.push({ l, w })
      wsum += w
      if (Number.isFinite(this.pixels[i]) && this.pixels[i] < 1e3) { r += this.pixels[i] * w; g += this.pixels[i + 1] * w; b += this.pixels[i + 2] * w }
    }
    if (wsum <= 0) return
    cells.sort((p, q) => p.l - q.l)
    const lo = wsum * 0.05, hi = wsum * 0.8
    let acc = 0, ls = 0, ws = 0
    for (const c of cells) {
      const a0 = acc, a1 = acc + c.w
      acc = a1
      const part = Math.max(0, Math.min(a1, hi) - Math.max(a0, lo))
      if (part > 0) { ls += c.l * part; ws += part }
    }
    if (ws <= 0) return
    // Highlight protection, as modern cameras meter: the brightest ~2% of the
    // frame (lit streets, windows, a sunlit cloud; not the sun itself, which is
    // one or two cells) may sit at most ~3 EV above middle grey. It only bites
    // in high-contrast frames, which at night is the norm: a city by water or
    // open country meters as near-black and would otherwise be pushed to max
    // ISO, blowing out every lit surface.
    let top = -Infinity
    acc = 0
    for (const c of cells) { acc += c.w; if (acc >= wsum * 0.98) { top = c.l; break } } // cells hold log luminance
    const avg = Math.exp(ls / ws)
    // low light only (average below ~3 cd/m²; full below ~0.1): daylight
    // metering is unchanged. 1 cd/m² = 1.44 / 327680 renderer units.
    const avgCd = avg / this.gainAtRender * (327680 / 1.44)
    const night = Math.min(1, Math.max(0, Math.log10(3 / Math.max(avgCd, 1e-9)) / 1.5))
    const lum = Math.max(avg, Math.exp(top) / Math.pow(2, 3 + 3 * (1 - night)) * night)
    this.onMeter?.(lum / this.gainAtRender, [r / wsum, g / wsum, b / wsum])
  }

  /** Synchronous meter for export (deterministic). */
  meterNow(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.frame = 0
    this.pending = false
    ;(this.fullscreenMaterial as ShaderMaterial).uniforms.inputBuffer.value = inputBuffer.texture
    renderer.setRenderTarget(this.target)
    renderer.render(this.scene, this.camera)
    renderer.readRenderTargetPixels(this.target, 0, 0, W, H, this.pixels)
    renderer.setRenderTarget(null)
    this.gainAtRender = this.gain
    this.process()
  }

  override dispose(): void {
    super.dispose()
    this.target.dispose()
  }
}
