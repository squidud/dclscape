// Export in pieces: draws the scene one rectangle of the output frame at a
// time, then runs every effect once on the whole frame.
//
// Full map detail at 4K needs far more tile data than fits in memory at once
// (a single sixteenth of a 4K frame can need 3 GB at the finest setting). The
// tile renderer only loads what a camera sees, so a camera cropped to one
// piece (a view offset) loads only that piece's tiles, at exactly the detail
// per pixel the whole frame would get.
//
// Only the passes that draw scene geometry run per piece, at the piece's own
// size: the scene colour + depth, the normals and the atmosphere's lighting
// mask. Each piece is copied into full-frame storage, one set per sub-frame
// (motion-blur samples need their own geometry). Then the composite renders
// copy that storage into the composer's buffers in place of drawing the scene,
// and the effects (clouds, atmosphere, depth of field, glare, exposure, lens)
// see one whole frame, so nothing seams at piece borders.

import { NormalPass, RenderPass, type EffectComposer, type Pass } from 'postprocessing'
import { LightingMaskPass } from '@takram/three-atmosphere'
import { DepthTexture, FloatType, HalfFloatType, RedFormat, UnsignedByteType, WebGLRenderTarget, type Camera, type Scene, type WebGLRenderer } from 'three'

/** A rectangle of the output frame in pixels, top-left origin. */
export interface Piece { x: number; y: number; w: number; h: number }

/**
 * Extra pixels drawn around each piece, for the sub-pixel jitter. (Motion
 * within the shutter is covered by loading tiles for the camera at the
 * shutter's start and end too.)
 */
export const PIECE_MARGIN = 4

interface Slot { scene: WebGLRenderTarget; normal: WebGLRenderTarget; mask: WebGLRenderTarget }

type RenderFn = Pass['render']
/** the lighting mask's output (a private field of the pass) */
const maskTarget = (p: LightingMaskPass): WebGLRenderTarget => (p as unknown as { renderTarget: WebGLRenderTarget }).renderTarget

/** Bytes of GPU memory one full-frame storage set takes: colour (RGBA16F) + depth (F32) + normals (RGBA16F) + mask (R8). */
export const slotBytes = (w: number, h: number): number => w * h * (8 + 4 + 8 + 1)

export class PieceRenderer {
  private readonly slots: Slot[] = []
  private readonly mainRender: RenderPass
  private readonly mainNormal: NormalPass & { renderTarget: WebGLRenderTarget }
  private readonly mainMask: LightingMaskPass | null
  // the piece-sized geometry passes
  private readonly pScene: WebGLRenderTarget
  private readonly pRender: RenderPass
  private readonly pNormal: NormalPass & { renderTarget: WebGLRenderTarget }
  private readonly pMask: LightingMaskPass | null
  private readonly composerRender: EffectComposer['render']
  private readonly saved = new Map<Pass, RenderFn>()
  private pw = 0
  private ph = 0
  private mode: 'off' | 'draw' | 'restore' = 'off'

  private readonly gl: WebGLRenderer
  private readonly composer: EffectComposer
  private readonly camera: Camera
  private readonly W: number
  private readonly H: number

  constructor(gl: WebGLRenderer, composer: EffectComposer, scene: Scene, camera: Camera, W: number, H: number) {
    this.gl = gl; this.composer = composer; this.camera = camera; this.W = W; this.H = H
    const passes = composer.passes
    const render = passes.find(p => p instanceof RenderPass)
    const normal = passes.find(p => p instanceof NormalPass)
    if (render == null || normal == null) throw new Error('Export in pieces: the scene passes are missing')
    this.mainRender = render as RenderPass
    this.mainNormal = normal as NormalPass & { renderTarget: WebGLRenderTarget }
    this.mainMask = (passes.find(p => p instanceof LightingMaskPass) ?? null) as LightingMaskPass | null

    this.pScene = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthTexture: new DepthTexture(1, 1, FloatType) })
    this.pRender = new RenderPass(scene, camera)
    this.pNormal = new NormalPass(scene, camera, { renderTarget: new WebGLRenderTarget(1, 1, { type: HalfFloatType }) }) as NormalPass & { renderTarget: WebGLRenderTarget }
    if (this.mainMask != null) {
      const m = new LightingMaskPass(scene, camera)
      m.selection.layer = this.mainMask.selection.layer
      m.initialize(gl, false, HalfFloatType)
      m.setDepthTexture(this.pScene.depthTexture!)
      this.pMask = m
    } else this.pMask = null
    this.pRender.initialize(gl, false, HalfFloatType)
    this.pNormal.initialize(gl, false, HalfFloatType)

    this.composerRender = composer.render.bind(composer)
    composer.render = (dt?: number) => {
      if (this.mode === 'draw') this.drawPiece(dt ?? 0)
      else this.composerRender(dt)
    }
  }

  /** Full-frame storage sets in use (one per sub-frame of the current batch). */
  ensureSlots(n: number): void {
    while (this.slots.length < n) {
      const { W, H } = this
      this.slots.push({
        scene: new WebGLRenderTarget(W, H, { type: HalfFloatType, depthTexture: new DepthTexture(W, H, FloatType) }),
        normal: new WebGLRenderTarget(W, H, { type: HalfFloatType, depthBuffer: false }),
        mask: new WebGLRenderTarget(W, H, { type: UnsignedByteType, format: RedFormat, depthBuffer: false }),
      })
    }
  }

  /** Renders from now on draw only the scene, into a piece-sized buffer (the camera must carry the matching view offset). */
  beginDraw(piece: Piece, margin: number): void {
    this.endRestore()
    const pw = piece.w + 2 * margin, ph = piece.h + 2 * margin
    if (pw !== this.pw || ph !== this.ph) {
      this.pw = pw; this.ph = ph
      this.pScene.setSize(pw, ph)
      this.pNormal.setSize(pw, ph)
      this.pMask?.setSize(pw, ph)
    }
    this.mode = 'draw'
  }

  endDraw(): void { if (this.mode === 'draw') this.mode = 'off' }

  /** Copy the last drawn piece (without its margin) into storage set `slot`. */
  store(slot: number, piece: Piece, margin: number): void {
    const s = this.slots[slot]
    const sy = margin, dy = this.H - piece.y - piece.h // GL rows count from the bottom
    const src = { x: margin, y: sy, w: piece.w, h: piece.h }
    const dst = { x: piece.x, y: dy, w: piece.w, h: piece.h }
    this.blit(this.pScene, s.scene, src, dst, true)
    this.blit(this.pNormal.renderTarget, s.normal, src, dst, false)
    if (this.pMask != null) this.blit(maskTarget(this.pMask), s.mask, src, dst, false)
  }

  /** Composite renders: the scene passes copy storage set `slot` instead of drawing. */
  beginRestore(slot: number): void {
    this.endDraw()
    const s = this.slots[slot]
    const full = { x: 0, y: 0, w: this.W, h: this.H }
    const swap = (pass: Pass, fn: RenderFn): void => {
      if (!this.saved.has(pass)) this.saved.set(pass, pass.render.bind(pass))
      pass.render = fn
    }
    swap(this.mainRender, (_r, inputBuffer) => { if (inputBuffer != null) this.blit(s.scene, inputBuffer, full, full, true) })
    swap(this.mainNormal, () => this.blit(s.normal, this.mainNormal.renderTarget, full, full, false))
    if (this.mainMask != null) {
      const mask = this.mainMask
      swap(mask, () => this.blit(s.mask, maskTarget(mask), full, full, false))
    }
    this.mode = 'restore'
  }

  endRestore(): void {
    for (const [pass, fn] of this.saved) pass.render = fn
    this.saved.clear()
    if (this.mode === 'restore') this.mode = 'off'
  }

  dispose(): void {
    this.endDraw()
    this.endRestore()
    this.composer.render = this.composerRender
    for (const s of this.slots) { s.scene.depthTexture?.dispose(); s.scene.dispose(); s.normal.dispose(); s.mask.dispose() }
    this.slots.length = 0
    this.pScene.depthTexture?.dispose()
    this.pScene.dispose()
    this.pNormal.dispose()
    this.pMask?.dispose()
    this.pRender.dispose()
  }

  private drawPiece(dt: number): void {
    const gl = this.gl
    this.pRender.render(gl, this.pScene, null, dt, false)
    if (this.mainNormal.enabled) this.pNormal.render(gl, this.pScene, null, dt, false)
    if (this.pMask != null && this.mainMask?.enabled === true) {
      this.pMask.mainCamera = this.camera // near/far change every frame
      this.pMask.render(gl, this.pScene, null, dt, false)
    }
  }

  private blit(src: WebGLRenderTarget, dst: WebGLRenderTarget, a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, depth: boolean): void {
    const gl = this.gl
    const ctx = gl.getContext() as WebGL2RenderingContext
    const prev = gl.getRenderTarget()
    // make sure both framebuffers exist (three creates them on first bind)
    gl.setRenderTarget(src)
    gl.setRenderTarget(dst)
    const props = gl.properties as unknown as { get: (o: object) => { __webglFramebuffer?: WebGLFramebuffer } }
    const srcFb = props.get(src).__webglFramebuffer ?? null
    const dstFb = props.get(dst).__webglFramebuffer ?? null
    gl.state.bindFramebuffer(ctx.READ_FRAMEBUFFER, srcFb)
    gl.state.bindFramebuffer(ctx.DRAW_FRAMEBUFFER, dstFb)
    gl.state.setScissorTest(false)
    ctx.blitFramebuffer(a.x, a.y, a.x + a.w, a.y + a.h, b.x, b.y, b.x + b.w, b.y + b.h, ctx.COLOR_BUFFER_BIT | (depth ? ctx.DEPTH_BUFFER_BIT : 0), ctx.NEAREST)
    gl.state.bindFramebuffer(ctx.READ_FRAMEBUFFER, null)
    gl.setRenderTarget(prev)
  }
}
