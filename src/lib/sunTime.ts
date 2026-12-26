// When the sun stands at a given height, for a place and a date.

const RAD = Math.PI / 180

/** the sun's declination (radians) and how far a sundial runs ahead of the clock (hours); Spencer 1971 */
function season(dayOfYear: number): { decl: number; ahead: number } {
  const g = 2 * Math.PI * (dayOfYear - 1) / 365
  return {
    decl: 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g),
    ahead: 229.18 / 60 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g)),
  }
}

/**
 * The hour (as the Time of Day control counts it, noon 12) at which the sun is `elevation` degrees up, in the
 * morning or the evening. Far north and south it may never get there: then the closest it comes, noon (it gets no
 * `higher`) or midnight (no `lower`).
 */
export function sunHour(elevation: number, half: 'morning' | 'evening', lat: number, dayOfYear: number): { hour: number; never: 'higher' | 'lower' | null } {
  const { decl, ahead } = season(dayOfYear)
  const phi = Math.min(89.9, Math.max(-89.9, lat)) * RAD
  const c = (Math.sin(elevation * RAD) - Math.sin(phi) * Math.sin(decl)) / (Math.cos(phi) * Math.cos(decl))
  const h = Math.acos(Math.min(1, Math.max(-1, c))) / RAD / 15
  const hour = 12 + (half === 'evening' ? h : -h) - ahead
  return { hour: Math.min(24, Math.max(0, hour)), never: c > 1 ? 'higher' : c < -1 ? 'lower' : null }
}
