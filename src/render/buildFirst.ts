// Builds the graphics programs before the first picture.
//
// three.js builds a program when something is first drawn with it and waits for it there, one after another. On a
// first start (or after an update, when the graphics driver has none of them stored) that froze the app and its
// start-up screen for 14 s. And the big ones were built again each time a late setting changed them (the clouds'
// shadow, the light shafts, the window model): five times over for the sky.
//
// So the first frames run without drawing, until nothing about their materials changes any more. Then all of them
// are handed to the driver at once, which builds them side by side on its own threads (KHR_parallel_shader_compile),
// and the drawing starts when they are done. Without that extension it goes on at once and waits as before.
//
// Asking whether a program is done (COMPLETION_STATUS) keeps Chrome and WebView2 from storing it: it was built again
// at every start. So the slowest ones get a stand-in, given to the driver right after them with the same shaders, and
// only the stand-ins are asked: when those are done, so is nearly everything. Which programs were built here before is
// remembered (localStorage): the browser has those stored, and they need no waiting.

import type { Camera, Group, Material, Mesh, Object3D, Scene, ShaderMaterial, WebGLRenderer } from 'three'
import type { EffectComposer, Pass } from 'postprocessing'
import { boot } from '../lib/boot'
import { runtime } from '../state/runtime'

const STEADY_FRAMES = 2
const STORED_KEY = 'dclscape-programs' // sources of the programs built here before, as hashes
const STAND_INS = 3 // for the longest sources
const LIMIT_MS = 45000 // then draw anyway

let held: EffectComposer | null = null

const hashOf = (text: string): string => {
  let a = 0x9e3779b1, b = 0x85ebca77
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x5bd1e995) }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36)
}
const storedBefore = (): Set<string> => {
  try { return new Set(JSON.parse(localStorage.getItem(STORED_KEY) ?? '[]') as string[]) } catch { return new Set() }
}

/** what decides a material's program (its version does not: some of the clouds' go up every frame for nothing) */
const look = (m: Material): string => {
  const s = m as Partial<ShaderMaterial>
  return `${m.id} ${s.vertexShader?.length} ${s.fragmentShader?.length} ${JSON.stringify(m.defines)}\n`
}

/**
 * Holds the composer's drawing until its programs are built. `ready`: everything that belongs to the picture is
 * there. `skip`: passes that remember what they drew or read back, left out until the pictures are real. `also`: draws
 * what else has a big program.
 */
export function buildFirst(composer: EffectComposer, gl: WebGLRenderer, scene: Object3D, ready: () => boolean, skip: () => Pass[], also: (c: Camera) => void): void {
  if (boot.state === 'done' || held === composer) return
  held = composer
  boot.state = 'building'
  const t0 = performance.now()
  let seen = '', frames = 0, handedOver = false
  interface Build { program: WebGLProgram; vertexShader: WebGLShader; fragmentShader: WebGLShader; hash: string; standIn: WebGLProgram | null }
  const builds: Build[] = []
  const stored = storedBefore()
  let taken = 0

  const standInFor = (b: Build): void => {
    const c = gl.getContext()
    b.standIn = c.createProgram()
    c.attachShader(b.standIn, b.vertexShader); c.attachShader(b.standIn, b.fragmentShader)
    c.bindAttribLocation(b.standIn, 7, 'dclStandIn') // not the same program to the store
    c.linkProgram(b.standIn)
  }

  const handOver = (): void => {
    const c = gl.getContext()
    for (const p of (gl.info.programs ?? []) as unknown as Omit<Build, 'hash' | 'standIn'>[]) {
      if (!c.isShader(p.fragmentShader)) continue // drawn with already: its shaders are gone
      builds.push({ program: p.program, vertexShader: p.vertexShader, fragmentShader: p.fragmentShader, hash: hashOf((c.getShaderSource(p.vertexShader) ?? '') + (c.getShaderSource(p.fragmentShader) ?? '')), standIn: null })
    }
    if (c.getExtension('KHR_parallel_shader_compile') != null) {
      const length = (b: Build): number => (c.getShaderSource(b.fragmentShader) ?? '').length
      builds.filter(b => !stored.has(b.hash)).sort((a, b) => length(b) - length(a)).slice(0, STAND_INS).forEach(standInFor)
    }
    c.flush()
  }

  /** a few milliseconds of taking programs; true when all are here */
  const built = (): boolean => {
    const c = gl.getContext(), ext = c.getExtension('KHR_parallel_shader_compile') as { COMPLETION_STATUS_KHR: number } | null
    if (ext != null && !builds.every(b => b.standIn == null || c.getProgramParameter(b.standIn, ext.COMPLETION_STATUS_KHR) as boolean)) return false
    const t = performance.now()
    while (taken < builds.length) {
      const b = builds[taken++]
      c.getProgramParameter(b.program, c.LINK_STATUS) // its result: now it is stored
      stored.add(b.hash)
      if (performance.now() - t > 10) return false
    }
    try { localStorage.setItem(STORED_KEY, JSON.stringify([...stored].slice(-400))) } catch { /* it is only slower next time */ }
    return true
  }

  const start = (): void => {
    delete (composer as { render?: unknown }).render // the class's own again
    for (const b of builds) if (b.standIn != null) gl.getContext().deleteProgram(b.standIn)
    builds.length = 0
    held = null
    boot.state = 'done'
  }

  /** one frame with `draw` in place of the renderer's own drawing */
  const pretend = (dt: number | undefined, draw: (s: Object3D, c: Camera) => void): void => {
    const real = gl.render, off = skip().filter(p => p.enabled)
    gl.render = draw as typeof gl.render
    for (const p of off) p.enabled = false
    try { Object.getPrototypeOf(composer).render.call(composer, dt) } finally {
      gl.render = real
      for (const p of off) p.enabled = true
    }
  }

  /** lets the materials pick their last settings, as they do right before being drawn; returns what they look like now */
  const settle = (s: Object3D, c: Camera): string => {
    let all = ''
    s.traverse(o => {
      for (const m of [(o as Mesh).material].flat() as (Material | undefined)[]) {
        if (m == null) continue
        m.onBeforeRender(gl, s as Scene, c, (o as Mesh).geometry, o, null as unknown as Group)
        all += look(m)
      }
    })
    return all
  }

  composer.render = (dt?: number) => {
    const now = performance.now()
    if (runtime.exportMode || now - t0 > LIMIT_MS) { start(); composer.render(dt); return }
    if (handedOver) {
      if (built()) { start(); composer.render(dt) }
      return
    }
    if (ready() && frames >= STEADY_FRAMES) {
      pretend(dt, (s, c) => { if (s === scene) also(c); else settle(s, c); gl.compile(s, c) })
      handedOver = true
      handOver()
      return
    }
    let looks = ''
    pretend(dt, (s, c) => {
      if (s === scene) return // the map tiles: they keep coming, with small programs of their own
      looks += settle(s, c)
    })
    if (looks !== seen) { seen = looks; frames = 0 } else frames++
  }
}
