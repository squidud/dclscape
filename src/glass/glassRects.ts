// TEST ONLY (dev server): turns the window model's soft blobs into straight-edged panes.
//
// Buildings' windows are rectangles, and a look (glassMarks.ts) is squared up with the wall, so each patch of
// glass is replaced by the few upright rectangles that best cover it: the ones with the largest sum of
// "how sure the model is" minus "how sure it isn't". Holes inside a pane fill up, ragged corners go square.
// Each patch also gets one flat facing, measured over the wall around it, so a pane mirrors like a pane and
// not like the bumpy photo mesh.

export const GW = 120, GH = 90 // the geometry map: a quarter of the picture each way
export const QW = 240, QH = 180 // the panes map: half the picture each way
export const REACH = 2.6 // metres a pane's centre can be away, in the panes map
const PXM = 8, DEEP = 57, TILT = 12 * Math.PI / 180
const CUT = 118 // of 255: this sure counts as glass
const BARE = 0.04, BARE_X = 36, BARE_Y = 24 // less glass than this within 9 m to the sides and 6 m up and down
const LEAF = 0.3, LEAF_R = 12 // more leaf green than this within 3 m: a tree, not a wall

/** the rectangle with the largest sum in v (w x h), [x0, y0, x1, y1) and the sum */
function best(v: Float32Array, w: number, h: number): [number, number, number, number, number] {
  const run = new Float32Array(w)
  let b: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  for (let y0 = 0; y0 < h; y0++) {
    run.fill(0)
    for (let y1 = y0; y1 < h; y1++) {
      let s = 0, from = 0
      for (let x = 0; x < w; x++) {
        run[x] += v[y1 * w + x]
        if (s <= 0) { s = 0; from = x }
        s += run[x]
        if (s > b[4]) b = [from, y0, x + 1, y1 + 1, s]
      }
    }
  }
  return b
}

/**
 * p: the model's answer (0-255), a: the look's picture (alpha: distance into the look, 0 where there is nothing); top row first.
 * glass: 0 or 255; geo (GW x GH, RGBA): r distance, g the pane's facing across the look (128 = square on, +-60 degrees), a 255 where there is a wall
 * panes (QW x QH, RG): how far right of and above here the middle of this pane is, (v - 128) / 127 x REACH metres; 0 where
 * the glass runs on that way (a band of windows, a glass wall), so the lights know which window they are in; both 255: next to
 * no glass was found on the wall around here (BARE), which on low walls says more about the photo than about the wall (trees stay 0)
 */
export function straighten(p: Uint8Array, a: Uint8Array, w = 480, h = 360): { glass: Uint8Array; geo: Uint8Array; panes: Uint8Array } {
  const n = w * h, m = new Uint8Array(n), lab = new Int32Array(n), glass = new Uint8Array(n)
  for (let i = 0; i < n; i++) m[i] = p[i] >= CUT && a[i * 4 + 3] > 0 ? 1 : 0
  // specks of doubt inside a pane fill up, and threads of glass between two panes are cut (3 x 3 opening)
  const inner = new Uint8Array(n), seen = new Uint8Array(n), pool: number[] = []
  for (let i0 = 0; i0 < n; i0++) {
    if (m[i0] === 1 || seen[i0] === 1) continue
    pool.length = 0; pool.push(i0); seen[i0] = 1
    let edge = false
    for (let k = 0; k < pool.length; k++) {
      const i = pool[k], x = i % w
      if (x === 0 || x === w - 1 || i < w || i >= n - w || a[i * 4 + 3] === 0) edge = true
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < n && m[j] === 0 && seen[j] === 0) { seen[j] = 1; pool.push(j) }
    }
    if (!edge && pool.length < 48) for (const i of pool) m[i] = 1
  }
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; inner[i] = m[i] & m[i - 1] & m[i + 1] & m[i - w] & m[i + w] & m[i - w - 1] & m[i - w + 1] & m[i + w - 1] & m[i + w + 1] }
  m.fill(0)
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) if (inner[y * w + x] === 1) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) m[(y + j) * w + x + k] = 1
  const z = (i: number): number => (a[i * 4 + 3] - 1) / 254 * DEEP

  // --- facing: the slope of the wall's distance across the look, per quarter cell, over ~9 m around it ---
  const geo = new Uint8Array(GW * GH * 4), gz = new Float32Array(GW * GH).fill(-1), slope = new Float32Array(GW * GH)
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    let s = 0, c = 0, near = 1e9
    for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) { const i = (y * 4 + j) * w + x * 4 + k; if (a[i * 4 + 3] > 0) near = Math.min(near, z(i)) }
    if (near < 1e9) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) { const i = (y * 4 + j) * w + x * 4 + k; if (a[i * 4 + 3] > 0) { const q = z(i); if (q < near + .8) { s += q; c++ } } }
    if (c > 0) gz[y * GW + x] = s / c
  }
  const R = 9
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    const i = y * GW + x
    if (gz[i] < 0) continue
    let k = 0
    for (let turn = 0; turn < 3; turn++) {
      let sx = 0, sz = 0, sxx = 0, sxz = 0, c = 0
      for (let dy = -4; dy <= 4; dy += 2) for (let dx = -R; dx <= R; dx++) {
        const X = x + dx, Y = y + dy
        if (X < 0 || Y < 0 || X >= GW || Y >= GH) continue
        const q = gz[Y * GW + X]
        if (q < 0 || Math.abs(q - gz[i] - k * dx) > (turn === 0 ? 2.5 : 1)) continue
        sx += dx; sz += q; sxx += dx * dx; sxz += dx * q; c++
      }
      const d = c * sxx - sx * sx
      if (c < 8 || d < 1) break
      k = (c * sxz - sx * sz) / d // metres deeper per cell (half a metre)
    }
    slope[i] = Math.max(-1.7, Math.min(1.7, k * PXM / 4))
  }

  // --- patches ---
  const stack = new Int32Array(n)
  let id = 0
  const paint = (x0: number, y0: number, x1: number, y1: number, s: number, bx: number): void => {
    for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) { const o = Math.round(s * (x - bx)); for (let y = Math.max(0, y0 - o); y < Math.min(h, y1 - o); y++) glass[y * w + x] = 255 }
  }
  const facing = new Float32Array(GW * GH), weight = new Float32Array(GW * GH)
  for (let s0 = 0; s0 < n; s0++) {
    if (m[s0] === 0 || lab[s0] !== 0) continue
    id++
    let top = 0, size = 0, x0 = w, x1 = 0, y0 = h, y1 = 0
    stack[top++] = s0; lab[s0] = id
    const own: number[] = []
    while (top > 0) {
      const i = stack[--top], x = i % w, y = (i - x) / w
      own.push(i); size++
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue
        const j = Y * w + X
        if (m[j] === 1 && lab[j] === 0) { lab[j] = id; stack[top++] = j }
      }
    }
    if (size < 14) continue // a fifth of a square metre
    // the wall's turn against the look slants its level lines (the look is taken from a little above)
    let ks = 0, kc = 0
    for (let k = 0; k < own.length; k += 5) { const i = own[k], x = i % w, y = (i - x) / w; ks += slope[(y >> 2) * GW + (x >> 2)]; kc++ }
    const turn = ks / kc, s = turn * Math.tan(TILT), bx = x0
    let h0 = 1e9, h1 = -1e9
    for (const i of own) { const x = i % w, y = (i - x) / w + Math.round(s * (x - bx)); if (y < h0) h0 = y; if (y > h1) h1 = y }
    const W = x1 - x0 + 1, H = h1 - h0 + 1
    // how much each pixel wants to be glass
    const want = new Float32Array(W * H)
    let mass = 0
    for (let x = 0; x < W; x++) {
      const o = Math.round(s * x)
      for (let y = 0; y < H; y++) {
        const Y = y + h0 - o
        if (Y < 0 || Y >= h) continue
        const i = Y * w + x + x0
        want[y * W + x] = a[i * 4 + 3] === 0 ? -.25 : m[i] === 1 ? Math.max(.12, (p[i] - CUT) / 137) : Math.min(-.1, (p[i] - CUT) / CUT * 2.5)
        if (lab[i] === id) mass += want[y * W + x]
      }
    }
    const step = Math.max(1, Math.ceil(Math.max(W, H) / 72)), cw = Math.ceil(W / step), ch = Math.ceil(H / step)
    for (let k = 0; k < 24; k++) {
      const c = new Float32Array(cw * ch)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) c[Math.floor(y / step) * cw + Math.floor(x / step)] += want[y * W + x]
      const [rx0, ry0, rx1, ry1, gain] = best(c, cw, ch)
      if (gain < Math.max(4, mass * .015)) break
      let L = rx0 * step, T = ry0 * step, B = Math.min(H, ry1 * step), E = Math.min(W, rx1 * step)
      if (step > 1) { // settle the edges to the pixel
        const col = (x: number): number => { let q = 0; for (let y = T; y < B; y++) q += want[y * W + x]; return q }
        const row = (y: number): number => { let q = 0; for (let x = L; x < E; x++) q += want[y * W + x]; return q }
        while (L < E - 1 && col(L) < 0) L++; while (E > L + 1 && col(E - 1) < 0) E--
        while (T < B - 1 && row(T) < 0) T++; while (B > T + 1 && row(B - 1) < 0) B--
        while (L > 0 && col(L - 1) > 0) L--; while (E < W && col(E) > 0) E++
        while (T > 0 && row(T - 1) > 0) T--; while (B < H && row(B) > 0) B++
      }
      if (E - L >= 3 && B - T >= 3) {
        // lines right across it that the model is sure of (floors, posts) stay out
        let from = T
        const cut: [number, number][] = []
        for (let y = T; y <= B; y++) {
          let q = 1
          if (y < B) { q = 0; for (let x = L; x < E; x++) q += want[y * W + x]; q /= E - L }
          if (y === B || (q < -.12 && B - T > 12)) { if (y - from >= 3) cut.push([from, y]); from = y + 1 }
        }
        for (const [y0, y1] of cut) {
          let left = L
          for (let x = L; x <= E; x++) {
            let q = 1
            if (x < E) { q = 0; for (let y = y0; y < y1; y++) q += want[y * W + x]; q /= y1 - y0 }
            if (x === E || (q < -.12 && E - L > 12)) { if (x - left >= 3) paint(left + x0, y0 + h0, x + x0, y1 + h0, s, bx); left = x + 1 }
          }
        }
      }
      for (let y = T; y < B; y++) for (let x = L; x < E; x++) want[y * W + x] = Math.min(0, want[y * W + x]) * .2
    }
    const f = Math.atan(turn / Math.cos(TILT))
    for (let y = Math.max(0, (y0 >> 2) - 1); y <= Math.min(GH - 1, (y1 >> 2) + 1); y++) for (let x = Math.max(0, (x0 >> 2) - 1); x <= Math.min(GW - 1, (x1 >> 2) + 1); x++) {
      const g = y * GW + x, i = Math.min(h - 1, y * 4 + 2) * w + Math.min(w - 1, x * 4 + 2), q = lab[i] === id ? 4 : 1
      if (q > weight[g]) { weight[g] = q; facing[g] = f }
    }
  }
  for (let i = 0; i < GW * GH; i++) {
    if (gz[i] < 0) continue
    const f = weight[i] > 0 ? facing[i] : Math.atan(slope[i] / Math.cos(TILT))
    geo[i * 4] = Math.round(gz[i] / DEEP * 255); geo[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(128 + f / (Math.PI / 3) * 127))); geo[i * 4 + 3] = 255
  }
  // --- which pane is where ---
  const panes = new Uint8Array(QW * QH * 2), of = new Int32Array(n), boxes: number[][] = [[0, 0, 0, 0]]
  for (let s0 = 0; s0 < n; s0++) {
    if (glass[s0] === 0 || of[s0] !== 0) continue
    const k = boxes.length, b = [w, h, 0, 0]
    let top = 0
    stack[top++] = s0; of[s0] = k
    while (top > 0) {
      const i = stack[--top], x = i % w, y = (i - x) / w
      if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y
      if (x > 0 && glass[i - 1] > 0 && of[i - 1] === 0) { of[i - 1] = k; stack[top++] = i - 1 }
      if (x < w - 1 && glass[i + 1] > 0 && of[i + 1] === 0) { of[i + 1] = k; stack[top++] = i + 1 }
      if (y > 0 && glass[i - w] > 0 && of[i - w] === 0) { of[i - w] = k; stack[top++] = i - w }
      if (y < h - 1 && glass[i + w] > 0 && of[i + w] === 0) { of[i + w] = k; stack[top++] = i + w }
    }
    boxes.push(b)
  }
  const code = (d: number): number => Math.max(1, Math.min(254, Math.round(128 + d / REACH * 127)))
  for (let y = 0; y < QH; y++) for (let x = 0; x < QW; x++) {
    // (a cell on a pane's edge, or right beside it, belongs to that pane)
    let k = 0
    for (let d = 0; d <= 1 && k === 0; d++) for (let Y = Math.max(0, y * 2 - d); Y <= Math.min(h - 1, y * 2 + 1 + d) && k === 0; Y++) for (let X = Math.max(0, x * 2 - d); X <= Math.min(w - 1, x * 2 + 1 + d) && k === 0; X++) k = of[Y * w + X]
    if (k === 0) continue
    const b = boxes[k], o = (y * QW + x) * 2
    if (b[2] - b[0] < 4.2 * PXM && b[0] > 0 && b[2] < w - 1) panes[o] = code(((b[0] + b[2]) / 2 - (x * 2 + .5)) / PXM)
    if (b[3] - b[1] < 4.2 * PXM && b[1] > 0 && b[3] < h - 1) panes[o + 1] = code(((y * 2 + .5) - (b[1] + b[3]) / 2) / PXM / Math.cos(TILT))
  }
  // Walls low down, seen by the map's planes from above, are often too smeared to show their windows (Chicago 2026-12-24:
  // 0.1-0.4% glass more than 50 m below the camera, 33% level with it). The lights fall back on drawn windows there.
  const W1 = QW + 1, sum = new Float64Array(W1 * (QH + 1)), wall = new Float64Array(W1 * (QH + 1)), leaf = new Float64Array(W1 * (QH + 1))
  for (let y = 0; y < QH; y++) for (let x = 0; x < QW; x++) {
    const i = (y * 2 * w + x * 2), k = (y + 1) * W1 + x + 1, on = a[i * 4 + 3] > 0 ? 1 : 0, G = a[i * 4 + 1]
    sum[k] = sum[k - 1] + sum[k - W1] - sum[k - W1 - 1] + on * (glass[i] + glass[i + 1] + glass[i + w] + glass[i + w + 1]) / 1020
    wall[k] = wall[k - 1] + wall[k - W1] - wall[k - W1 - 1] + on
    leaf[k] = leaf[k - 1] + leaf[k - W1] - leaf[k - W1 - 1] + (on === 1 && G > a[i * 4] * 1.03 + 1 && G > a[i * 4 + 2] ? 1 : 0)
  }
  for (let y = 0; y < QH; y++) for (let x = 0; x < QW; x++) {
    const sums = (t: Float64Array, X: number, Y: number): number => {
      const x0 = Math.max(0, x - X), x1 = Math.min(QW, x + X + 1), y0 = Math.max(0, y - Y) * W1, y1 = Math.min(QH, y + Y + 1) * W1
      return t[y1 + x1] - t[y1 + x0] - t[y0 + x1] + t[y0 + x0]
    }
    if (sums(sum, BARE_X, BARE_Y) < BARE * sums(wall, BARE_X, BARE_Y) && sums(leaf, LEAF_R, LEAF_R) <= LEAF * sums(wall, LEAF_R, LEAF_R)) { const o = (y * QW + x) * 2; panes[o] = panes[o + 1] = 255 }
  }
  return { glass, geo, panes }
}
