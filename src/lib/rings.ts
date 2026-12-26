/** a point of an OpenStreetMap line */
export interface LonLat { lon: number; lat: number }

const same = (a: LonLat, b: LonLat): boolean => a.lon === b.lon && a.lat === b.lat

/**
 * The closed outlines that a relation's ways make up. A big building's wall is often mapped in pieces, listed in
 * any order and drawn in either direction, and several buildings can share one relation: pieces are joined where
 * their ends meet. What never closes is given as it is, so a gap in the map still leaves something to work with.
 */
export function joinRings(ways: LonLat[][]): LonLat[][] {
  const left = ways.filter(w => w.length > 1).map(w => [...w])
  const out: LonLat[][] = []
  while (left.length > 0) {
    const ring = left.shift()!
    while (!same(ring[0], ring[ring.length - 1])) {
      const end = ring[ring.length - 1]
      const i = left.findIndex(w => same(w[0], end) || same(w[w.length - 1], end))
      if (i < 0) break
      const [next] = left.splice(i, 1)
      if (!same(next[0], end)) next.reverse()
      ring.push(...next.slice(1))
    }
    if (ring.length > 2) out.push(ring)
  }
  return out
}
