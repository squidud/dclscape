// The sea as filled area, from OpenStreetMap coastlines.
//
// OSM maps rivers, lakes and docks as water areas, but the sea only as coastline
// ways: lines with the land on their left and the water on their right. Without
// this, open sea and bays (New York's Upper Bay, Sydney Harbour) were not water
// unless their photographed colour passed the blue test, and the water effect
// stopped along the edge of the nearest mapped river.
//
// Coastline ways are chained end to start, clipped to a square around the map
// centre, and closed along the square's edge clockwise (keeping the water on
// the right). Rings wholly inside are islands (or, wound the other way, sea
// enclosed by land); they are added as is: the map's even-odd fill cuts islands
// out of the sea around them.

export interface CoastWay { nodes: number[]; pts: [number, number][] }

/** Edges (x0, y0, x1, y1 in metres, map-centred) of the sea within the square of half size `B`, for the even-odd water fill; empty when it can't be told. */
export function seaEdges(ways: CoastWay[], B: number): number[] {
  // --- chain ways end to start (coastlines are all wound the same way) ---
  const byFirst = new Map<number, number>()
  ways.forEach((w, i) => { if (w.nodes.length >= 2) byFirst.set(w.nodes[0], i) })
  const used = new Uint8Array(ways.length)
  const chains: { pts: [number, number][]; closed: boolean }[] = []
  // start from ways nothing leads into, then whatever is left (rings)
  const into = new Set<number>()
  for (const w of ways) if (w.nodes.length >= 2) { const j = byFirst.get(w.nodes[w.nodes.length - 1]); if (j != null) into.add(j) }
  const order = [...ways.keys()].sort((a, b) => Number(into.has(a)) - Number(into.has(b)))
  for (const i0 of order) {
    if (used[i0] || ways[i0].nodes.length < 2) continue
    used[i0] = 1
    const first = ways[i0].nodes[0]
    const pts = [...ways[i0].pts]
    let last = ways[i0].nodes[ways[i0].nodes.length - 1]
    let closed = last === first
    while (!closed) {
      const j = byFirst.get(last)
      if (j == null || used[j]) break
      used[j] = 1
      pts.push(...ways[j].pts.slice(1))
      last = ways[j].nodes[ways[j].nodes.length - 1]
      closed = last === first
    }
    chains.push({ pts, closed })
  }

  const inside = (p: [number, number]): boolean => Math.abs(p[0]) < B && Math.abs(p[1]) < B
  // position along the square's edge, clockwise from the top-left corner
  const perim = (p: [number, number]): number => {
    const [x, y] = p
    const e = 1e-6 * B
    if (Math.abs(y - B) < e) return x + B
    if (Math.abs(x - B) < e) return 2 * B + (B - y)
    if (Math.abs(y + B) < e) return 4 * B + (B - x)
    return 6 * B + (y + B)
  }
  const corner = (t: number): [number, number] => {
    const k = Math.round(t / (2 * B)) % 4
    return ([[-B, B], [B, B], [B, -B], [-B, -B]] as [number, number][])[k]
  }
  // where segment a-b crosses the square's edge, entering (a outside) or leaving (b outside)
  const cross = (a: [number, number], b: [number, number]): [number, number] | null => {
    let t0 = 0, t1 = 1
    const dx = b[0] - a[0], dy = b[1] - a[1]
    for (const [p, q] of [[-dx, a[0] + B], [dx, B - a[0]], [-dy, a[1] + B], [dy, B - a[1]]]) {
      if (p === 0) { if (q < 0) return null; continue }
      const r = q / p
      if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r } else { if (r < t0) return null; if (r < t1) t1 = r }
    }
    const t = inside(a) ? t1 : t0
    return [a[0] + dx * t, a[1] + dy * t]
  }

  const out: number[] = []
  const line = (p: [number, number][]): void => { for (let i = 0; i + 1 < p.length; i++) out.push(p[i][0], p[i][1], p[i + 1][0], p[i + 1][1]) }
  // pieces of coastline inside the square, entering and leaving through its edge
  const pieces: { pts: [number, number][]; tIn: number; tOut: number }[] = []
  let rings = 0, islandArea = 0
  for (const c of chains) {
    const p = c.pts
    if (c.closed && p.every(inside)) {
      line(p)
      rings++
      for (let i = 0; i + 1 < p.length; i++) islandArea += p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1]
      continue
    }
    let cur: [number, number][] | null = inside(p[0]) ? null : []
    // a chain that starts or ends inside the square is broken data: its loose end would flood the fill
    if (inside(p[0]) || inside(p[p.length - 1])) { if (!c.closed) continue }
    // a closed chain crossing the edge: start the walk outside it
    let start = 0
    if (c.closed) { start = p.findIndex(q => !inside(q)); if (start < 0) continue; cur = [] }
    const n = c.closed ? p.length - 1 : p.length
    const at = (k: number): [number, number] => p[(start + k) % (c.closed ? p.length - 1 : p.length)]
    for (let k = 0; k + 1 < n + (c.closed ? 1 : 0); k++) {
      const a = at(k), b = at(k + 1)
      const ia = inside(a), ib = inside(b)
      if (!ia && ib) { const q = cross(a, b); if (q) cur = [q, b] }
      else if (ia && ib) cur?.push(b)
      else if (ia && !ib) { const q = cross(a, b); if (q && cur != null) { cur.push(q); pieces.push({ pts: cur, tIn: perim(cur[0]), tOut: perim(q) }) } cur = null }
      else {
        // both outside: the segment may still cut a corner of the square
        const q0 = cross(a, b), q1 = cross(b, a)
        if (q0 && q1 && (q0[0] !== q1[0] || q0[1] !== q1[1])) pieces.push({ pts: [q0, q1], tIn: perim(q0), tOut: perim(q1) })
      }
    }
  }
  if (pieces.length === 0) {
    // no coastline crosses the square: all sea with islands in it, or all land
    // (islands wind anticlockwise, land on the left: their signed area is positive)
    if (rings === 0) return []
    if (islandArea > 0) line([[-B, B], [B, B], [B, -B], [-B, -B], [-B, B]])
    return out
  }
  // close the sea: from each piece's exit, clockwise along the edge to the next entry
  const P = 8 * B
  const done = new Uint8Array(pieces.length)
  for (let s = 0; s < pieces.length; s++) {
    if (done[s]) continue
    let i = s
    for (let guard = 0; guard <= pieces.length; guard++) {
      done[i] = 1
      line(pieces[i].pts)
      const t0 = pieces[i].tOut
      let best = -1, bestD = Infinity
      pieces.forEach((q, j) => { const d = ((q.tIn - t0) % P + P) % P; if (d < bestD) { bestD = d; best = j } })
      // the edge path from the exit to that entry, through any corners on the way
      const path: [number, number][] = [pieces[i].pts[pieces[i].pts.length - 1]]
      for (let t = Math.floor(t0 / (2 * B)) * 2 * B + 2 * B; t < t0 + bestD; t += 2 * B) path.push(corner(t))
      path.push(pieces[best].pts[0])
      line(path)
      if (done[best]) break
      i = best
    }
  }
  return out
}
