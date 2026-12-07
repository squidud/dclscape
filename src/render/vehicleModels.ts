// Procedural vehicle and rolling-stock models.
//
// Bodies are lofted from cross-sections (rounded trapezoids) along the length,
// so cars get real hoods, raked windscreens, curved roofs and tumblehome, and
// rail cars get rounded roofs, flared radiators and sloped hopper bays.
// Every model is split into material groups (paint, glass, rubber, metal,
// steel, lit glass) so it can be shaded with physically based materials, plus
// a separate lamp geometry for emissive head / tail lamps.
//
// Frame: x right, y up, −z forward; origin on the ground (rail: top of rail)
// at the centre of the vehicle. Units: metres.

import { BufferGeometry, CylinderGeometry, Float32BufferAttribute, SphereGeometry } from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

const M = { PAINT: 0, GLASS: 1, RUBBER: 2, METAL: 3, STEEL: 4, LITGLASS: 5 } as const
type MaterialSlot = (typeof M)[keyof typeof M]
export const MATERIAL_SLOTS = 6

export interface Model {
  geo: BufferGeometry // groups by material slot
  lamps: BufferGeometry | null // vertex colour: r = front end, g = white lamp
  height: number
  length: number
  width: number
}

type Part = { g: BufferGeometry; m: MaterialSlot; tint?: [number, number, number] }

// --- primitives ------------------------------------------------------------------
interface Sec { z: number; y0: number; y1: number; wb: number; wt: number; r: number }

function ring(s: Sec, k: number): [number, number][] {
  const C: [number, number][] = [[s.wb, s.y0], [s.wt, s.y1], [-s.wt, s.y1], [-s.wb, s.y0]]
  const out: [number, number][] = []
  for (let i = 0; i < 4; i++) {
    const c = C[i], p = C[(i + 3) % 4], n = C[(i + 1) % 4]
    const lp = Math.hypot(p[0] - c[0], p[1] - c[1]), ln = Math.hypot(n[0] - c[0], n[1] - c[1])
    const rr = Math.max(0.001, Math.min(s.r, 0.49 * lp, 0.49 * ln))
    const a: [number, number] = [c[0] + (p[0] - c[0]) / lp * rr, c[1] + (p[1] - c[1]) / lp * rr]
    const b: [number, number] = [c[0] + (n[0] - c[0]) / ln * rr, c[1] + (n[1] - c[1]) / ln * rr]
    for (let j = 0; j <= k; j++) {
      const t = j / k, u = 1 - t
      out.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]])
    }
  }
  return out
}

/** Loft rounded-trapezoid sections (ordered by z) into a closed solid. */
function loft(secs: Sec[], k = 3, caps = true): BufferGeometry {
  const rings = secs.map(s => ring(s, k))
  const n = rings[0].length
  const pos: number[] = []
  const idx: number[] = []
  rings.forEach((r, i) => r.forEach(([x, y]) => pos.push(x, y, secs[i].z)))
  for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < n; j++) {
    const a = i * n + j, b = i * n + ((j + 1) % n), c = (i + 1) * n + ((j + 1) % n), d = (i + 1) * n + j
    idx.push(a, b, d, b, c, d)
  }
  const side = new BufferGeometry()
  side.setAttribute('position', new Float32BufferAttribute(pos, 3))
  side.setIndex(idx)
  side.computeVertexNormals()
  const parts = [side.toNonIndexed()]
  if (caps) {
    for (const [ri, sign] of [[0, -1], [rings.length - 1, 1]] as const) {
      const r = rings[ri], z = secs[ri].z
      let cx = 0, cy = 0
      for (const [x, y] of r) { cx += x; cy += y }
      cx /= n; cy /= n
      const cp: number[] = [], cn: number[] = []
      for (let j = 0; j < n; j++) {
        const p0 = r[j], p1 = r[(j + 1) % n]
        const tri = sign < 0 ? [[cx, cy], p1, p0] : [[cx, cy], p0, p1]
        for (const [x, y] of tri) { cp.push(x, y, z); cn.push(0, 0, sign) }
      }
      const g = new BufferGeometry()
      g.setAttribute('position', new Float32BufferAttribute(cp, 3))
      g.setAttribute('normal', new Float32BufferAttribute(cn, 3))
      parts.push(g)
    }
  }
  return mergeGeometries(parts)
}

/** Rounded box: width, height, length, centre x, bottom y, centre z, edge radius. */
function rbox(w: number, h: number, l: number, x: number, y: number, z: number, r = 0.03): BufferGeometry {
  const g = loft([{ z: z - l / 2, y0: y, y1: y + h, wb: w / 2, wt: w / 2, r }, { z: z + l / 2, y0: y, y1: y + h, wb: w / 2, wt: w / 2, r }], 2)
  if (x !== 0) g.translate(x, 0, 0)
  return g
}

function cyl(r: number, len: number, seg: number, axis: 'x' | 'z', x: number, y: number, z: number): BufferGeometry {
  const g = new CylinderGeometry(r, r, len, seg)
  if (axis === 'x') g.rotateZ(Math.PI / 2); else g.rotateX(Math.PI / 2)
  return g.translate(x, y, z)
}

/** Road wheel: tyre, alloy face and dark hub, outer face at |x| = xOut. */
function roadWheel(r: number, w: number, xOut: number, z: number): Part[] {
  const s = Math.sign(xOut), xc = xOut - s * w / 2
  return [
    { g: cyl(r, w, 18, 'x', xc, r, z), m: M.RUBBER },
    { g: cyl(r * 0.64, 0.02, 16, 'x', xOut + s * 0.005, r, z), m: M.METAL },
    { g: cyl(r * 0.2, 0.03, 8, 'x', xOut + s * 0.012, r, z), m: M.RUBBER },
  ]
}

/** Rail truck (bogie): side frames, axles and wheels; `axles` 2 or 3. */
function bogie(z: number, axles: 2 | 3, wheelR = 0.46, wheelBase = 2.6): Part[] {
  const parts: Part[] = []
  const half = wheelBase / 2
  const zs = axles === 2 ? [-half, half] : [-half * 1.4, 0, half * 1.4]
  for (const s of [-1, 1]) {
    parts.push({ g: rbox(0.22, 0.42, wheelBase * (axles === 3 ? 1.75 : 1.25), s * 0.98, 0.42, z, 0.05), m: M.STEEL })
    parts.push({ g: rbox(0.26, 0.25, 0.6, s * 1.0, 0.5, z, 0.03), m: M.STEEL }) // spring nest
  }
  parts.push({ g: rbox(1.7, 0.3, 0.7, 0, 0.75, z, 0.04), m: M.STEEL }) // bolster
  for (const dz of zs) {
    for (const s of [-1, 1]) parts.push({ g: cyl(wheelR, 0.14, 16, 'x', s * 0.79, wheelR, z + dz), m: M.STEEL })
    parts.push({ g: cyl(0.09, 1.5, 6, 'x', 0, wheelR, z + dz), m: M.STEEL })
  }
  return parts
}

function lampBox(w: number, h: number, d: number, x: number, y: number, z: number, front: boolean, white: boolean): BufferGeometry {
  const g = rbox(w, h, d, x, y, z, Math.min(w, h) * 0.3)
  const n = g.attributes.position.count
  const c = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) { c[i * 3] = front ? 1 : 0; c[i * 3 + 1] = white ? 1 : 0; c[i * 3 + 2] = 0 }
  g.setAttribute('color', new Float32BufferAttribute(c, 3))
  return g
}

function assemble(parts: Part[], lamps: BufferGeometry[], dims: { height: number; length: number; width: number }): Model {
  const bySlot: BufferGeometry[][] = Array.from({ length: MATERIAL_SLOTS }, () => [])
  for (const p of parts) {
    const g = p.g.index != null ? p.g.toNonIndexed() : p.g
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k)
    const n = g.attributes.position.count
    const t = p.tint ?? [1, 1, 1]
    const c = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) { c[i * 3] = t[0]; c[i * 3 + 1] = t[1]; c[i * 3 + 2] = t[2] }
    g.setAttribute('color', new Float32BufferAttribute(c, 3))
    bySlot[p.m].push(g)
  }
  const merged: BufferGeometry[] = []
  const slots: number[] = []
  bySlot.forEach((l, i) => { if (l.length > 0) { merged.push(mergeGeometries(l)); slots.push(i) } })
  const geo = mergeGeometries(merged, true)
  geo.groups.forEach((gr, i) => { gr.materialIndex = slots[i] })
  const lampGeo = lamps.length > 0 ? mergeGeometries(lamps.map(g => { for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'color'].includes(k)) g.deleteAttribute(k); return g.index != null ? g.toNonIndexed() : g })) : null
  return { geo, lamps: lampGeo, ...dims }
}

// --- road vehicles ------------------------------------------------------------------
interface CarSpec {
  L: number; W: number; ride: number; hood: number; belt: number; deck: number; roof: number
  hoodLen: number; wsLen: number; roofEnd: number; ghEnd: number; ghEndY: number; wheelR: number; axF: number; axR: number
  cargo?: boolean
}

function car(s: CarSpec): Model {
  const F = -s.L / 2, R = s.L / 2, W = s.W
  const cowl = F + s.hoodLen
  const parts: Part[] = []
  // lower body
  parts.push({ m: M.PAINT, g: loft([
    { z: F, y0: s.ride + 0.1, y1: s.hood - 0.14, wb: W - 0.22, wt: W - 0.3, r: 0.12 },
    { z: F + 0.14, y0: s.ride, y1: s.hood - 0.03, wb: W - 0.05, wt: W - 0.12, r: 0.15 },
    { z: F + 0.55, y0: s.ride, y1: s.hood, wb: W, wt: W - 0.08, r: 0.14 },
    { z: cowl, y0: s.ride, y1: s.belt, wb: W, wt: W - 0.06, r: 0.12 },
    { z: R - Math.max(0.35, R - s.ghEnd), y0: s.ride, y1: s.deck, wb: W, wt: W - 0.06, r: 0.12 },
    { z: R - 0.14, y0: s.ride, y1: s.deck - 0.04, wb: W - 0.04, wt: W - 0.12, r: 0.15 },
    { z: R, y0: s.ride + 0.12, y1: s.deck - 0.16, wb: W - 0.22, wt: W - 0.3, r: 0.12 },
  ], 3) })
  // greenhouse
  const gw = W - 0.08, gt = W - 0.3
  const gh: Sec[] = [
    { z: cowl, y0: s.belt - 0.02, y1: s.belt + 0.01, wb: gw, wt: gw - 0.02, r: 0.05 },
    { z: cowl + s.wsLen, y0: s.belt - 0.02, y1: s.roof, wb: gw, wt: gt, r: 0.14 },
    { z: s.roofEnd, y0: s.belt - 0.02, y1: s.roof - 0.03, wb: gw, wt: gt, r: 0.14 },
    { z: s.ghEnd, y0: s.belt - 0.02, y1: s.ghEndY, wb: gw - 0.02, wt: Math.min(gw - 0.04, gt + 0.12), r: 0.1 },
  ]
  parts.push({ m: M.GLASS, g: loft(gh, 3) })
  // roof skin and pillars over the glass
  parts.push({ m: M.PAINT, g: loft([
    { z: cowl + s.wsLen - 0.06, y0: s.roof - 0.05, y1: s.roof + 0.012, wb: gt + 0.03, wt: gt - 0.02, r: 0.04 },
    { z: s.roofEnd + 0.06, y0: s.roof - 0.08, y1: s.roof - 0.018, wb: gt + 0.03, wt: gt - 0.02, r: 0.04 },
  ], 2) })
  const bz = (cowl + s.wsLen + s.roofEnd) / 2
  for (const x of [-1, 1]) {
    // B pillar, sloped with the tumblehome
    const b = rbox(0.06, s.roof - s.belt, 0.12, 0, s.belt, bz, 0.02)
    const p = b.attributes.position
    for (let i = 0; i < p.count; i++) { const t = (p.getY(i) - s.belt) / (s.roof - s.belt); p.setX(i, x * (gw + 0.005 - t * (gw - gt)) + p.getX(i)) }
    parts.push({ m: M.PAINT, g: b })
    parts.push({ m: M.PAINT, g: rbox(0.12, 0.1, 0.22, x * (W + 0.05), s.belt + 0.06, cowl + s.wsLen * 0.3, 0.03) }) // mirror
    parts.push({ m: M.RUBBER, g: rbox(0.04, 0.1, s.L * 0.6, x * (W - 0.01), s.ride + 0.02, (F + R) / 2, 0.02) }) // rocker trim
    // window frame line at the belt
    parts.push({ m: M.RUBBER, g: rbox(0.025, 0.025, s.ghEnd - cowl - 0.1, x * (gw + 0.005), s.belt - 0.01, (cowl + s.ghEnd) / 2, 0.01) })
  }
  // grille, bumpers' lower lips, plate
  parts.push({ m: M.RUBBER, g: rbox(W * 0.9, 0.16, 0.06, 0, s.hood - 0.38, F + 0.08, 0.03) })
  parts.push({ m: M.RUBBER, g: rbox(W * 1.6, 0.08, 0.1, 0, s.ride + 0.02, F + 0.12, 0.03) })
  parts.push({ m: M.RUBBER, g: rbox(W * 1.6, 0.08, 0.1, 0, s.ride + 0.04, R - 0.12, 0.03) })
  // wheels (in the arches: the tyre face sits proud of the body side)
  for (const z of [s.axF, s.axR]) for (const x of [-1, 1]) parts.push(...roadWheel(s.wheelR, 0.22, x * (W + 0.012), z))
  if (s.cargo) parts.push({ m: M.RUBBER, g: rbox(2 * W - 0.12, 0.04, R - s.ghEnd - 0.2, 0, s.deck - 0.02, (s.ghEnd + R) / 2 + 0.05, 0.02) }) // tonneau
  const lamps = [-1, 1].flatMap(x => [
    lampBox(0.34, 0.11, 0.08, x * (W - 0.3), s.hood - 0.12, F + 0.13, true, true),
    lampBox(0.32, 0.1, 0.06, x * (W - 0.24), s.deck - 0.13, R - 0.1, false, false),
  ])
  return assemble(parts, lamps, { height: s.roof, length: s.L, width: 2 * W })
}

function van(): Model {
  const L = 5.4, W = 1.0, F = -L / 2, R = L / 2
  const parts: Part[] = []
  parts.push({ m: M.PAINT, g: loft([
    { z: F, y0: 0.42, y1: 0.85, wb: W - 0.2, wt: W - 0.25, r: 0.12 },
    { z: F + 0.2, y0: 0.32, y1: 1.05, wb: W - 0.03, wt: W - 0.07, r: 0.14 },
    { z: F + 0.75, y0: 0.32, y1: 1.2, wb: W, wt: W - 0.05, r: 0.12 },
    { z: F + 1.35, y0: 0.32, y1: 2.42, wb: W, wt: W - 0.1, r: 0.16 },
    { z: R - 0.05, y0: 0.32, y1: 2.45, wb: W, wt: W - 0.1, r: 0.16 },
    { z: R, y0: 0.36, y1: 2.4, wb: W - 0.05, wt: W - 0.14, r: 0.14 },
  ], 3) })
  // windscreen and cab side windows as glass panels
  parts.push({ m: M.GLASS, g: loft([
    { z: F + 0.78, y0: 1.18, y1: 1.22, wb: W - 0.06, wt: W - 0.08, r: 0.06 },
    { z: F + 1.38, y0: 1.18, y1: 2.2, wb: W - 0.06, wt: W - 0.14, r: 0.1 },
  ], 2) })
  for (const x of [-1, 1]) {
    parts.push({ m: M.GLASS, g: rbox(0.02, 0.7, 0.8, x * (W + 0.002), 1.35, F + 1.75, 0.04) })
    parts.push({ m: M.PAINT, g: rbox(0.12, 0.2, 0.18, x * (W + 0.07), 1.55, F + 1.0, 0.03) })
    parts.push({ m: M.RUBBER, g: rbox(0.015, 1.7, 0.02, x * (W + 0.003), 0.45, F + 2.4, 0.005) }) // door seam
    parts.push({ m: M.RUBBER, g: rbox(0.015, 0.02, 0.9, x * (W + 0.003), 1.4, F + 2.9, 0.005) }) // slide rail
  }
  parts.push({ m: M.RUBBER, g: rbox(1.6, 0.25, 0.06, 0, 0.62, F + 0.05, 0.03) })
  parts.push({ m: M.RUBBER, g: rbox(2 * W, 0.12, 0.12, 0, 0.34, R - 0.05, 0.03) })
  for (const z of [F + 0.95, R - 1.15]) for (const x of [-1, 1]) parts.push(...roadWheel(0.36, 0.22, x * (W + 0.01), z))
  const lamps = [-1, 1].flatMap(x => [lampBox(0.3, 0.14, 0.08, x * (W - 0.28), 0.98, F + 0.22, true, true), lampBox(0.12, 0.5, 0.06, x * (W - 0.08), 1.0, R - 0.02, false, false)])
  return assemble(parts, lamps, { height: 2.45, length: L, width: 2 * W })
}

function cabOver(F: number, W: number, H: number, len: number): Part[] {
  return [
    { m: M.PAINT, g: loft([
      { z: F, y0: 0.55, y1: H - 0.25, wb: W - 0.06, wt: W - 0.16, r: 0.18 },
      { z: F + 0.25, y0: 0.5, y1: H, wb: W, wt: W - 0.08, r: 0.2 },
      { z: F + len, y0: 0.5, y1: H, wb: W, wt: W - 0.08, r: 0.15 },
    ], 3) },
    { m: M.GLASS, g: loft([
      { z: F + 0.02, y0: H * 0.55, y1: H - 0.35, wb: W - 0.05, wt: W - 0.13, r: 0.06 },
      { z: F + 0.2, y0: H * 0.55, y1: H - 0.12, wb: W - 0.01, wt: W - 0.09, r: 0.06 },
    ], 2) },
    ...[-1, 1].map(x => ({ m: M.GLASS, g: rbox(0.02, H * 0.3, 0.8, x * (W + 0.002), H * 0.55, F + 0.75, 0.03) })),
    ...[-1, 1].map(x => ({ m: M.METAL, g: rbox(0.05, 0.35, 0.05, x * (W + 0.25), H * 0.62, F + 0.35, 0.02) })), // mirror arms
    ...[-1, 1].map(x => ({ m: M.RUBBER, g: rbox(0.1, 0.4, 0.15, x * (W + 0.28), H * 0.56, F + 0.38, 0.03) })),
    { m: M.RUBBER, g: rbox(2 * W - 0.4, 0.5, 0.05, 0, 0.75, F - 0.005, 0.04) }, // grille
    { m: M.METAL, g: rbox(2 * W, 0.25, 0.15, 0, 0.42, F + 0.05, 0.05) }, // bumper
  ]
}

function boxTruck(): Model {
  const L = 8.0, W = 1.22, F = -L / 2, R = L / 2
  const parts: Part[] = [...cabOver(F, W - 0.05, 2.75, 2.1)]
  parts.push({ m: M.PAINT, g: rbox(2.48, 2.75, L - 2.3, 0, 1.0, F + 2.3 + (L - 2.3) / 2, 0.05), tint: [1.15, 1.15, 1.15] })
  parts.push({ m: M.STEEL, g: rbox(1.0, 0.25, L - 1, 0, 0.6, 0.3, 0.02) })
  parts.push({ m: M.RUBBER, g: rbox(2.5, 0.06, 0.06, 0, 1.0, R + 0.01, 0.02) })
  for (const z of [F + 1.2, R - 1.6]) for (const x of [-1, 1]) parts.push(...roadWheel(0.48, 0.3, x * (W + 0.02), z))
  const lamps = [-1, 1].flatMap(x => [lampBox(0.3, 0.15, 0.08, x * (W - 0.3), 0.75, F + 0.02, true, true), lampBox(0.14, 0.24, 0.05, x * (W - 0.1), 1.2, R + 0.03, false, false)])
  return assemble(parts, lamps, { height: 3.75, length: L, width: 2.45 })
}

function semi(): Model {
  // conventional tractor + 53' dry van
  const L = 21, W = 1.25, F = -L / 2, R = L / 2
  const parts: Part[] = []
  // hood
  parts.push({ m: M.PAINT, g: loft([
    { z: F, y0: 0.7, y1: 1.6, wb: 0.55, wt: 0.5, r: 0.15 },
    { z: F + 0.25, y0: 0.6, y1: 1.85, wb: 0.65, wt: 0.58, r: 0.2 },
    { z: F + 1.9, y0: 0.6, y1: 2.0, wb: 0.72, wt: 0.62, r: 0.2 },
  ], 3) })
  for (const x of [-1, 1]) parts.push({ m: M.PAINT, g: loft([{ z: F + 0.25, y0: 0.95, y1: 1.3, wb: 0.18, wt: 0.12, r: 0.1 }, { z: F + 1.4, y0: 0.9, y1: 1.4, wb: 0.18, wt: 0.12, r: 0.1 }], 2).translate(x * 0.9, 0, 0) }) // fenders
  // cab + sleeper
  parts.push({ m: M.PAINT, g: loft([
    { z: F + 1.85, y0: 1.0, y1: 2.3, wb: W - 0.05, wt: W - 0.15, r: 0.15 },
    { z: F + 2.6, y0: 1.0, y1: 3.15, wb: W, wt: W - 0.12, r: 0.25 },
    { z: F + 4.8, y0: 1.0, y1: 3.95, wb: W, wt: W - 0.1, r: 0.3 },
    { z: F + 5.3, y0: 1.0, y1: 3.95, wb: W, wt: W - 0.1, r: 0.25 },
  ], 3) })
  parts.push({ m: M.GLASS, g: loft([
    { z: F + 1.95, y0: 2.25, y1: 2.32, wb: W - 0.08, wt: W - 0.12, r: 0.05 },
    { z: F + 2.55, y0: 2.25, y1: 3.05, wb: W - 0.04, wt: W - 0.16, r: 0.08 },
  ], 2) })
  for (const x of [-1, 1]) {
    parts.push({ m: M.GLASS, g: rbox(0.02, 0.6, 0.85, x * (W + 0.002), 2.25, F + 3.05, 0.03) })
    parts.push({ m: M.METAL, g: cyl(0.12, 1.6, 8, 'z', 0, 0, 0).rotateX(Math.PI / 2).translate(x * (W - 0.1), 4.1, F + 5.0) }) // stacks
    parts.push({ m: M.METAL, g: cyl(0.3, 1.0, 12, 'z', x * (W - 0.1), 0.8, F + 3.0) }) // fuel tanks
    parts.push({ m: M.RUBBER, g: rbox(0.1, 0.38, 0.14, x * (W + 0.3), 2.3, F + 2.1, 0.03) })
  }
  parts.push({ m: M.METAL, g: rbox(1.15, 0.85, 0.06, 0, 0.85, F - 0.01, 0.05) }) // grille
  parts.push({ m: M.METAL, g: rbox(2.4, 0.3, 0.2, 0, 0.45, F + 0.05, 0.06) })
  parts.push({ m: M.STEEL, g: rbox(1.0, 0.25, 6.5, 0, 0.8, F + 3.4, 0.02) })
  // trailer
  const tF = F + 5.0
  parts.push({ m: M.PAINT, g: rbox(2.59, 2.95, R - tF, 0, 1.15, (tF + R) / 2, 0.04), tint: [1.25, 1.25, 1.25] })
  for (let z = tF + 0.6; z < R - 0.3; z += 0.62) for (const x of [-1, 1]) parts.push({ m: M.PAINT, g: rbox(0.02, 2.85, 0.06, x * 1.3, 1.2, z, 0.01), tint: [1.25, 1.25, 1.25] })
  parts.push({ m: M.STEEL, g: rbox(2.4, 0.2, R - tF - 1, 0, 0.95, (tF + R) / 2, 0.02) })
  parts.push({ m: M.STEEL, g: rbox(0.08, 0.9, 0.08, 0.6, 0.0, tF + 3.0, 0.02) }, { m: M.STEEL, g: rbox(0.08, 0.9, 0.08, -0.6, 0.0, tF + 3.0, 0.02) }) // landing gear
  parts.push({ m: M.RUBBER, g: rbox(2.6, 0.03, 0.04, 0, 2.55, R + 0.01, 0.01) })
  for (const z of [F + 1.0, F + 4.1, F + 5.45, R - 1.9, R - 3.15]) for (const x of [-1, 1]) parts.push(...roadWheel(0.5, z < tF ? (z === F + 1.0 ? 0.3 : 0.55) : 0.55, x * (W + 0.02), z))
  const lamps = [-1, 1].flatMap(x => [lampBox(0.28, 0.14, 0.08, x * 0.72, 1.3, F + 0.18, true, true), lampBox(0.18, 0.18, 0.05, x * 1.1, 1.0, R + 0.04, false, false)])
  return assemble(parts, lamps, { height: 4.1, length: L, width: 2.6 })
}

function bus(): Model {
  const L = 12.2, W = 1.27, F = -L / 2, R = L / 2
  const parts: Part[] = []
  parts.push({ m: M.PAINT, g: loft([
    { z: F, y0: 0.35, y1: 3.0, wb: W - 0.03, wt: W - 0.1, r: 0.18 },
    { z: F + 0.2, y0: 0.32, y1: 3.15, wb: W, wt: W - 0.06, r: 0.22 },
    { z: R - 0.15, y0: 0.32, y1: 3.15, wb: W, wt: W - 0.06, r: 0.22 },
    { z: R, y0: 0.35, y1: 3.05, wb: W - 0.03, wt: W - 0.1, r: 0.18 },
  ], 3) })
  parts.push({ m: M.LITGLASS, g: loft([
    { z: F - 0.01, y0: 0.9, y1: 2.85, wb: W - 0.08, wt: W - 0.14, r: 0.1 },
    { z: F + 0.15, y0: 0.9, y1: 2.9, wb: W - 0.02, wt: W - 0.09, r: 0.1 },
  ], 2) })
  for (const x of [-1, 1]) {
    parts.push({ m: M.LITGLASS, g: rbox(0.02, 1.15, L - 1.8, x * (W + 0.002), 1.55, 0.4, 0.04) })
    for (let z = F + 1.6; z < R - 0.6; z += 1.25) parts.push({ m: M.RUBBER, g: rbox(0.025, 1.15, 0.07, x * (W + 0.006), 1.55, z, 0.01) }) // mullions
    parts.push({ m: M.RUBBER, g: rbox(0.03, 0.15, L * 0.9, x * (W + 0.004), 0.32, 0, 0.02) })
  }
  parts.push({ m: M.STEEL, g: rbox(2 * W - 0.3, 0.35, L - 3, 0, 3.15, 0.5, 0.08) }) // roof pods
  for (const z of [F + 2.6, R - 3.0]) for (const x of [-1, 1]) parts.push(...roadWheel(0.5, 0.3, x * (W + 0.01), z))
  const lamps = [-1, 1].flatMap(x => [lampBox(0.3, 0.14, 0.08, x * (W - 0.32), 0.7, F + 0.02, true, true), lampBox(0.16, 0.3, 0.05, x * (W - 0.12), 1.0, R + 0.02, false, false)])
  return assemble(parts, lamps, { height: 3.5, length: L, width: 2 * W })
}

export function roadModel(id: string): Model {
  switch (id) {
    case 'sedan': return car({ L: 4.7, W: 0.925, ride: 0.28, hood: 0.8, belt: 0.96, deck: 0.98, roof: 1.45, hoodLen: 1.45, wsLen: 0.78, roofEnd: 0.95, ghEnd: 1.4, ghEndY: 1.0, wheelR: 0.33, axF: -1.45, axR: 1.38 })
    case 'hatch': return car({ L: 4.1, W: 0.89, ride: 0.28, hood: 0.82, belt: 0.97, deck: 1.0, roof: 1.48, hoodLen: 1.1, wsLen: 0.75, roofEnd: 1.55, ghEnd: 1.95, ghEndY: 1.25, wheelR: 0.31, axF: -1.25, axR: 1.35 })
    case 'suv': return car({ L: 4.9, W: 0.975, ride: 0.42, hood: 1.08, belt: 1.18, deck: 1.2, roof: 1.76, hoodLen: 1.3, wsLen: 0.72, roofEnd: 2.05, ghEnd: 2.32, ghEndY: 1.5, wheelR: 0.38, axF: -1.5, axR: 1.45 })
    case 'pickup': return car({ L: 5.8, W: 1.0, ride: 0.5, hood: 1.18, belt: 1.28, deck: 1.15, roof: 1.92, hoodLen: 1.75, wsLen: 0.7, roofEnd: -0.25, ghEnd: -0.05, ghEndY: 1.6, wheelR: 0.42, axF: -1.85, axR: 1.85, cargo: true })
    case 'van': return van()
    case 'boxtruck': return boxTruck()
    case 'semi': return semi()
    default: return bus()
  }
}

// --- rolling stock ---------------------------------------------------------------------
function carbody(L: number, y0: number, y1: number, wb: number, wt: number, r: number, endTaper = 0.15): BufferGeometry {
  const F = -L / 2, R = L / 2
  return loft([
    { z: F, y0, y1: y1 - endTaper * 0.8, wb: wb - endTaper, wt: wt - endTaper, r },
    { z: F + 0.3, y0, y1, wb, wt, r },
    { z: R - 0.3, y0, y1, wb, wt, r },
    { z: R, y0, y1: y1 - endTaper * 0.8, wb: wb - endTaper, wt: wt - endTaper, r },
  ], 4)
}

function couplers(L: number, y = 0.88): Part[] {
  return [-1, 1].map(s => ({ m: M.STEEL, g: rbox(0.3, 0.25, 0.7, 0, y, s * (L / 2 + 0.1), 0.04) }))
}

function railModel(id: string, L: number): Model {
  const F = -L / 2, R = L / 2
  const p: Part[] = []
  const lamps: BufferGeometry[] = []
  const headTail = (y: number, half: number, zF: number, zR: number): void => {
    for (const x of [-1, 1]) {
      lamps.push(lampBox(0.2, 0.2, 0.05, x * half, y, zF, true, true), lampBox(0.14, 0.14, 0.05, x * half, y - 0.25, zF, true, false))
      lamps.push(lampBox(0.2, 0.2, 0.05, x * half, y, zR, false, true), lampBox(0.14, 0.14, 0.05, x * half, y - 0.25, zR, false, false))
    }
  }
  let H = 4.5, Wd = 3.1
  switch (id) {
    case 'usLoco': {
      // six-axle road diesel: short nose, wide-nose cab, long hood, flared radiators
      H = 4.8
      p.push({ m: M.STEEL, g: rbox(3.15, 0.38, L - 0.3, 0, 1.3, 0, 0.03) }) // frame / walkway
      p.push({ m: M.PAINT, g: loft([
        { z: F + 0.15, y0: 1.68, y1: 3.15, wb: 1.35, wt: 1.2, r: 0.15 },
        { z: F + 1.7, y0: 1.68, y1: 3.4, wb: 1.4, wt: 1.25, r: 0.18 },
      ], 3) }) // nose
      p.push({ m: M.PAINT, g: loft([
        { z: F + 1.7, y0: 1.68, y1: 4.55, wb: 1.5, wt: 1.4, r: 0.15 },
        { z: F + 4.6, y0: 1.68, y1: 4.7, wb: 1.5, wt: 1.4, r: 0.18 },
      ], 3) }) // cab
      p.push({ m: M.GLASS, g: loft([{ z: F + 1.68, y0: 3.5, y1: 4.25, wb: 1.42, wt: 1.36, r: 0.05 }, { z: F + 1.74, y0: 3.5, y1: 4.25, wb: 1.42, wt: 1.36, r: 0.05 }], 2) })
      for (const x of [-1, 1]) p.push({ m: M.GLASS, g: rbox(0.02, 0.65, 1.2, x * 1.505, 3.55, F + 2.6, 0.04) })
      p.push({ m: M.PAINT, g: loft([
        { z: F + 4.6, y0: 1.68, y1: 4.3, wb: 1.2, wt: 1.1, r: 0.12 },
        { z: R - 5, y0: 1.68, y1: 4.35, wb: 1.2, wt: 1.1, r: 0.12 },
        { z: R - 4.4, y0: 1.68, y1: 4.5, wb: 1.55, wt: 1.45, r: 0.1 },
        { z: R - 0.4, y0: 1.68, y1: 4.5, wb: 1.55, wt: 1.45, r: 0.1 },
      ], 3) }) // long hood + radiator wings
      for (const dz of [-0.9, 0.9]) p.push({ m: M.STEEL, g: cyl(0.6, 0.12, 14, 'z', 0, 0, 0).rotateX(Math.PI / 2).translate(0, 4.52, R - 2.4 + dz) }) // radiator fans
      for (let z = F + 6; z < R - 5.5; z += 0.9) for (const x of [-1, 1]) p.push({ m: M.STEEL, g: rbox(0.02, 1.6, 0.4, x * 1.21, 2.3, z, 0.01) }) // louvres / doors
      for (const x of [-1, 1]) {
        p.push({ m: M.METAL, g: rbox(0.04, 0.04, L - 1, x * 1.55, 2.4, 0, 0.01) }) // handrail
        for (let z = F + 1; z < R; z += 2.4) p.push({ m: M.METAL, g: rbox(0.03, 0.75, 0.03, x * 1.55, 1.68, z, 0.01) })
      }
      p.push({ m: M.STEEL, g: rbox(2.6, 0.85, 6.5, 0, 0.55, 0, 0.25) }) // fuel tank
      p.push(...bogie(F + 4.2, 3, 0.53, 1.95), ...bogie(R - 4.2, 3, 0.53, 1.95), ...couplers(L, 0.9))
      lamps.push(lampBox(0.5, 0.25, 0.06, 0, 4.35, F + 1.66, true, true))
      for (const x of [-1, 1]) lamps.push(lampBox(0.22, 0.22, 0.06, x * 1.1, 1.85, F + 0.1, true, true), lampBox(0.2, 0.2, 0.05, x * 1.2, 2.2, R - 0.02, false, false))
      break
    }
    case 'cmLoco': {
      H = 4.7
      p.push({ m: M.STEEL, g: rbox(3.1, 0.4, L - 0.3, 0, 1.25, 0, 0.03) })
      p.push({ m: M.PAINT, g: loft([
        { z: F + 0.3, y0: 1.65, y1: 3.4, wb: 1.4, wt: 1.25, r: 0.25 },
        { z: F + 1.2, y0: 1.65, y1: 4.55, wb: 1.5, wt: 1.38, r: 0.25 },
        { z: F + 4.0, y0: 1.65, y1: 4.6, wb: 1.5, wt: 1.38, r: 0.2 },
        { z: F + 4.2, y0: 1.65, y1: 4.35, wb: 1.48, wt: 1.36, r: 0.2 },
        { z: R - 0.3, y0: 1.65, y1: 4.35, wb: 1.48, wt: 1.36, r: 0.2 },
      ], 3) })
      p.push({ m: M.GLASS, g: loft([{ z: F + 1.05, y0: 3.55, y1: 4.3, wb: 1.45, wt: 1.36, r: 0.05 }, { z: F + 1.22, y0: 3.55, y1: 4.35, wb: 1.47, wt: 1.38, r: 0.05 }], 2) })
      for (const x of [-1, 1]) {
        p.push({ m: M.GLASS, g: rbox(0.02, 0.6, 1.0, x * 1.505, 3.6, F + 2.0, 0.04) })
        p.push({ m: M.PAINT, g: rbox(0.03, 0.25, L - 6, x * 1.49, 2.25, 1.8, 0.01), tint: [0.4, 0.4, 0.4] }) // stripe
      }
      p.push({ m: M.STEEL, g: rbox(2.3, 0.75, 5, 0, 0.6, 0, 0.2) })
      p.push(...bogie(F + 3.8, 2, 0.5, 2.7), ...bogie(R - 3.8, 2, 0.5, 2.7), ...couplers(L, 0.9))
      lamps.push(lampBox(0.45, 0.22, 0.06, 0, 4.3, F + 0.95, true, true))
      for (const x of [-1, 1]) lamps.push(lampBox(0.22, 0.22, 0.06, x * 1.0, 1.95, F + 0.27, true, true), lampBox(0.2, 0.2, 0.05, x * 1.2, 2.4, R - 0.28, false, false))
      break
    }
    case 'boxcar': {
      H = 4.6
      p.push({ m: M.PAINT, g: carbody(L - 0.3, 1.15, 4.55, 1.6, 1.58, 0.08, 0.02) })
      for (let z = F + 0.8; z < R - 0.5; z += 0.95) for (const x of [-1, 1]) p.push({ m: M.PAINT, g: rbox(0.06, 3.3, 0.1, x * 1.62, 1.2, z, 0.02), tint: [0.85, 0.85, 0.85] })
      for (const x of [-1, 1]) {
        p.push({ m: M.PAINT, g: rbox(0.05, 3.2, 3.2, x * 1.66, 1.25, 0, 0.02), tint: [0.9, 0.9, 0.9] }) // plug door
        p.push({ m: M.STEEL, g: rbox(0.05, 0.08, 6.6, x * 1.68, 4.4, 0, 0.01) })
        p.push({ m: M.STEEL, g: rbox(0.08, 0.25, L - 0.6, x * 1.55, 0.95, 0, 0.02) }) // side sill
      }
      p.push(...bogie(F + 2.6, 2), ...bogie(R - 2.6, 2), ...couplers(L))
      break
    }
    case 'hopper': {
      H = 4.7
      p.push({ m: M.PAINT, g: carbody(L - 0.4, 1.75, 4.65, 1.58, 1.42, 0.6, 0.05) })
      for (const dz of [-5.2, -1.7, 1.7, 5.2]) p.push({ m: M.PAINT, g: loft([
        { z: dz - 1.65, y0: 0.75, y1: 1.8, wb: 1.5, wt: 1.55, r: 0.05 },
        { z: dz - 0.2, y0: 0.55, y1: 1.8, wb: 0.5, wt: 1.55, r: 0.05 },
        { z: dz + 0.2, y0: 0.55, y1: 1.8, wb: 0.5, wt: 1.55, r: 0.05 },
        { z: dz + 1.65, y0: 0.75, y1: 1.8, wb: 1.5, wt: 1.55, r: 0.05 },
      ], 2) })
      p.push({ m: M.STEEL, g: rbox(0.8, 0.12, L - 2.5, 0, 4.62, 0, 0.03) }) // trough hatch
      for (const x of [-1, 1]) p.push({ m: M.PAINT, g: rbox(0.08, 0.3, L - 0.5, x * 1.6, 1.6, 0, 0.02), tint: [0.8, 0.8, 0.8] })
      p.push(...bogie(F + 2.3, 2), ...bogie(R - 2.3, 2), ...couplers(L))
      break
    }
    case 'coal': {
      H = 3.95
      p.push({ m: M.PAINT, g: carbody(L - 0.3, 1.05, 3.95, 1.58, 1.6, 0.05, 0.02) })
      p.push({ m: M.RUBBER, g: loft([{ z: F + 0.3, y0: 3.7, y1: 3.92, wb: 1.5, wt: 1.2, r: 0.2 }, { z: 0, y0: 3.7, y1: 4.15, wb: 1.5, wt: 0.9, r: 0.4 }, { z: R - 0.3, y0: 3.7, y1: 3.92, wb: 1.5, wt: 1.2, r: 0.2 }], 3) }) // load
      for (let z = F + 0.8; z < R - 0.5; z += 1.25) for (const x of [-1, 1]) p.push({ m: M.PAINT, g: rbox(0.08, 2.7, 0.12, x * 1.62, 1.15, z, 0.02), tint: [0.85, 0.85, 0.85] })
      p.push(...bogie(F + 2.0, 2), ...bogie(R - 2.0, 2), ...couplers(L))
      break
    }
    case 'tank':
    case 'euTank': {
      const eu = id === 'euTank'
      const r = eu ? 1.35 : 1.5, yc = eu ? 2.55 : 2.6
      H = yc + r + 0.3
      p.push({ m: M.PAINT, g: cyl(r, L - 1.24, 28, 'z', 0, yc, 0) })
      for (const s of [-1, 1]) p.push({ m: M.PAINT, g: new SphereGeometry(r, 28, 10, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(s * Math.PI / 2).scale(1, 1, 0.42).translate(0, yc, s * (L / 2 - 0.62)) })
      p.push({ m: M.STEEL, g: cyl(0.45, 0.4, 12, 'x', 0, 0, 0).rotateZ(Math.PI / 2).translate(0, yc + r + 0.1, 0) }) // dome
      p.push({ m: M.STEEL, g: rbox(1.6, 0.05, 2.5, 0, yc + r - 0.05, 0, 0.01) }) // platform
      p.push({ m: M.STEEL, g: rbox(0.6, 0.5, L - 0.4, 0, 0.9, 0, 0.04) })
      for (const x of [-1, 1]) p.push({ m: M.STEEL, g: rbox(0.06, 0.06, L - 3, x * (r * 0.75), yc - r * 0.75, 0, 0.02) })
      p.push(...bogie(F + 2.1, 2), ...bogie(R - 2.1, 2), ...couplers(L))
      break
    }
    case 'stack': {
      H = 6.9
      p.push({ m: M.STEEL, g: rbox(0.5, 0.6, L - 0.3, 0, 0.75, 0, 0.04) })
      for (const x of [-1, 1]) p.push({ m: M.STEEL, g: rbox(0.25, 1.15, L - 1.5, x * 1.4, 0.55, 0, 0.03) })
      const box = (len: number, y: number, z: number, tint: [number, number, number]): void => {
        p.push({ m: M.PAINT, g: rbox(2.44, 2.85, len, 0, y, z, 0.02), tint })
        for (let k = -len / 2 + 0.5; k < len / 2 - 0.3; k += 0.65) for (const x of [-1, 1]) p.push({ m: M.PAINT, g: rbox(0.03, 2.65, 0.12, x * 1.23, y + 0.1, z + k, 0.01), tint: [tint[0] * 0.85, tint[1] * 0.85, tint[2] * 0.85] })
        for (const dy of [0, 2.75]) for (const x of [-1, 1]) p.push({ m: M.STEEL, g: rbox(0.06, 0.12, len, x * 1.21, y + dy, z, 0.01) })
      }
      box(12.19, 0.95, -2.0, [1, 1, 1])
      box(16.15, 3.82, -0.2, [0.55, 0.75, 1.25])
      p.push(...bogie(F + 1.8, 2), ...bogie(R - 1.8, 2), ...couplers(L))
      break
    }
    case 'autorack': {
      H = 5.95
      p.push({ m: M.PAINT, g: carbody(L - 0.3, 1.2, 5.9, 1.6, 1.55, 0.12, 0.02) })
      for (const x of [-1, 1]) for (const y of [2.2, 3.5, 4.8]) p.push({ m: M.RUBBER, g: rbox(0.03, 0.55, L - 1.5, x * 1.605, y, 0, 0.01) }) // perforated side screens
      p.push(...bogie(F + 2.5, 2), ...bogie(R - 2.5, 2), ...couplers(L))
      break
    }
    case 'bilevel': {
      H = 4.85
      p.push({ m: M.PAINT, g: carbody(L - 0.3, 1.0, 4.8, 1.6, 1.32, 0.55, 0.03) })
      for (const x of [-1, 1]) for (const [y, h] of [[1.55, 0.75], [3.2, 0.8]] as const) {
        p.push({ m: M.LITGLASS, g: rbox(0.03, h, L - 4.5, x * 1.6, y, 0, 0.06) })
        for (let z = F + 2.6; z < R - 2.2; z += 1.6) p.push({ m: M.RUBBER, g: rbox(0.04, h, 0.1, x * 1.61, y, z, 0.01) })
      }
      for (const x of [-1, 1]) p.push({ m: M.RUBBER, g: rbox(0.04, 2.6, 1.3, x * 1.6, 1.05, F + 1.4, 0.03) }) // vestibule door
      p.push({ m: M.RUBBER, g: rbox(2.6, 3.4, 0.3, 0, 1.1, R + 0.05, 0.1) }) // diaphragm
      p.push({ m: M.STEEL, g: rbox(2.4, 0.6, L - 6, 0, 0.55, 0, 0.1) })
      p.push(...bogie(F + 2.6, 2, 0.46, 2.6), ...bogie(R - 2.6, 2, 0.46, 2.6), ...couplers(L, 0.95))
      headTail(1.9, 1.1, F + 0.13, R - 0.13)
      break
    }
    case 'metro':
    case 'emu': {
      const emu = id === 'emu'
      const wb = emu ? 1.45 : 1.42, top = emu ? 4.0 : 3.72
      H = top + 0.3
      p.push({ m: M.PAINT, g: carbody(L - 0.3, 1.05, top, wb, wb - 0.3, emu ? 0.6 : 0.45, 0.06) })
      for (const x of [-1, 1]) {
        p.push({ m: M.LITGLASS, g: rbox(0.03, 0.95, L - 1.6, x * (wb - 0.005), 2.05, 0, 0.06) })
        const doors = emu ? [-L / 2 + 3, 0, L / 2 - 3] : [-L / 2 + 2.8, 0, L / 2 - 2.8]
        for (const dz of doors) {
          p.push({ m: M.RUBBER, g: rbox(0.03, 2.05, 0.04, x * (wb + 0.006), 1.1, dz - 0.66, 0.01) })
          p.push({ m: M.RUBBER, g: rbox(0.03, 2.05, 0.04, x * (wb + 0.006), 1.1, dz + 0.66, 0.01) })
          p.push({ m: M.RUBBER, g: rbox(0.03, 2.05, 0.015, x * (wb + 0.007), 1.1, dz, 0.005) })
        }
        for (let z = -L / 2 + 1.5; z < L / 2 - 1; z += 1.55) p.push({ m: M.PAINT, g: rbox(0.035, 0.95, 0.09, x * (wb + 0.004), 2.05, z, 0.01) })
      }
      p.push({ m: M.GLASS, g: rbox(2.0, 1.0, 0.05, 0, 2.15, F + 0.17, 0.08) }) // cab window
      p.push({ m: M.GLASS, g: rbox(0.8, 1.6, 0.05, 0, 1.5, R - 0.17, 0.08) }) // end door
      p.push({ m: M.STEEL, g: rbox(1.6, 0.4, 3.0, 0, top - 0.05, 0, 0.12) }) // HVAC
      if (emu) p.push({ m: M.STEEL, g: rbox(0.1, 0.9, 1.6, 0, top + 0.1, -L / 4, 0.02) }) // pantograph
      p.push({ m: M.STEEL, g: rbox(2.2, 0.55, L - 6.5, 0, 0.5, 0, 0.06) }) // underfloor equipment
      p.push(...bogie(F + 2.3, 2, 0.43, 2.2), ...bogie(R - 2.3, 2, 0.43, 2.2), ...couplers(L, 0.85))
      headTail(1.4, 0.95, F + 0.13, R - 0.13)
      Wd = 2 * wb
      break
    }
    case 'lrv':
    case 'tram': {
      H = 3.75
      p.push({ m: M.PAINT, g: loft([
        { z: F, y0: 0.35, y1: 2.9, wb: 1.0, wt: 0.85, r: 0.35 },
        { z: F + 0.9, y0: 0.3, y1: 3.4, wb: 1.32, wt: 1.15, r: 0.35 },
        { z: R - 0.9, y0: 0.3, y1: 3.4, wb: 1.32, wt: 1.15, r: 0.35 },
        { z: R, y0: 0.35, y1: 2.9, wb: 1.0, wt: 0.85, r: 0.35 },
      ], 4) })
      for (const x of [-1, 1]) {
        p.push({ m: M.LITGLASS, g: rbox(0.03, 1.4, L - 2.6, x * 1.315, 1.1, 0, 0.08) })
        for (let z = F + 2; z < R - 1.5; z += 2.6) p.push({ m: M.PAINT, g: rbox(0.04, 1.4, 0.15, x * 1.32, 1.1, z, 0.02) })
        for (const dz of [-L / 4, L / 4]) p.push({ m: M.RUBBER, g: rbox(0.03, 2.2, 0.03, x * 1.325, 0.4, dz, 0.01) })
      }
      for (const s of [-1, 1]) p.push({ m: M.GLASS, g: loft([
        { z: s * (L / 2) - s * 0.02, y0: 1.2, y1: 2.6, wb: 0.92, wt: 0.8, r: 0.25 },
        { z: s * (L / 2 - 0.9) + s * 0.1, y0: 1.15, y1: 3.0, wb: 1.3, wt: 1.1, r: 0.3 },
      ].sort((a, b) => a.z - b.z), 3) })
      p.push({ m: M.STEEL, g: rbox(1.6, 0.4, 4, 0, 3.35, -L * 0.2, 0.12) }, { m: M.STEEL, g: rbox(1.6, 0.4, 3, 0, 3.35, L * 0.25, 0.12) })
      p.push({ m: M.STEEL, g: rbox(0.08, 0.7, 1.4, 0, 3.75, -L * 0.2, 0.02) }) // pantograph
      for (const dz of [F + 2.6, 0, R - 2.6]) p.push({ m: M.STEEL, g: rbox(2.0, 0.45, 2.0, 0, 0.0, dz, 0.05) })
      headTail(0.95, 0.75, F + 0.05, R - 0.05)
      Wd = 2.65
      break
    }
    case 'euLoco': {
      H = 4.7
      p.push({ m: M.PAINT, g: loft([
        { z: F + 0.1, y0: 1.3, y1: 3.6, wb: 1.35, wt: 1.1, r: 0.35 },
        { z: F + 1.1, y0: 1.25, y1: 4.2, wb: 1.5, wt: 1.3, r: 0.35 },
        { z: R - 1.1, y0: 1.25, y1: 4.2, wb: 1.5, wt: 1.3, r: 0.35 },
        { z: R - 0.1, y0: 1.3, y1: 3.6, wb: 1.35, wt: 1.1, r: 0.35 },
      ], 4) })
      for (const s of [-1, 1]) p.push({ m: M.GLASS, g: loft([
        { z: s * (L / 2 - 0.12) - 0.001 * s, y0: 2.9, y1: 3.55, wb: 1.2, wt: 1.05, r: 0.1 },
        { z: s * (L / 2 - 1.0), y0: 2.95, y1: 4.0, wb: 1.42, wt: 1.25, r: 0.15 },
      ].sort((a, b) => a.z - b.z), 2) })
      for (const x of [-1, 1]) p.push({ m: M.STEEL, g: rbox(0.03, 0.7, L - 5, x * 1.5, 2.6, 0, 0.02) }) // grilles
      for (const dz of [-L / 2 + 3.5, L / 2 - 3.5]) p.push({ m: M.STEEL, g: rbox(0.1, 0.8, 1.8, 0, 4.25, dz, 0.02) })
      p.push({ m: M.STEEL, g: rbox(2.6, 0.5, L - 7, 0, 0.75, 0, 0.1) })
      p.push(...bogie(F + 3.5, 2, 0.6, 2.6), ...bogie(R - 3.5, 2, 0.6, 2.6), ...couplers(L, 1.05))
      headTail(1.6, 0.9, F + 0.12, R - 0.12)
      break
    }
    case 'euWagon':
    default: {
      H = 4.0
      p.push({ m: M.STEEL, g: rbox(2.8, 0.45, L - 0.4, 0, 1.05, 0, 0.04) })
      p.push({ m: M.PAINT, g: rbox(2.44, 2.6, 12.19, 0, 1.5, -3.4, 0.02) })
      for (let k = -5.6; k < 2.6; k += 0.65) for (const x of [-1, 1]) p.push({ m: M.PAINT, g: rbox(0.03, 2.4, 0.12, x * 1.23, 1.6, k, 0.01), tint: [0.85, 0.85, 0.85] })
      p.push({ m: M.PAINT, g: rbox(2.44, 2.6, 6.06, 0, 1.5, 6.4, 0.02), tint: [0.5, 0.85, 1.3] })
      p.push(...bogie(F + 2.2, 2), ...bogie(R - 2.2, 2), ...couplers(L, 1.0))
      break
    }
  }
  return assemble(p, lamps, { height: H, length: L, width: Wd })
}

export function rollingStockModel(id: string, len: number): Model { return railModel(id, len) }

/** Paint material flavour per rail car type */
export function railPaintKind(id: string): 'stainless' | 'rail' {
  return id === 'metro' || id === 'bilevel' ? 'stainless' : 'rail'
}
