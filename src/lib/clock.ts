// A time of day in hours (17.75) as people read and write it (17:45).

export function clock(hours: number): string {
  const m = Math.round(hours * 60)
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** "17:45", "5:45 pm", "5pm", "17.75", "1745" as hours; null if it is no time of day */
export function parseClock(text: string): number | null {
  const m = /^\s*(\d{1,2})(?:\s*[:h]\s*(\d{1,2})|(\d{2})|([.,]\d+))?\s*(?:([ap])\.?\s*m\.?)?\s*$/i.exec(text)
  if (m == null) return null
  let h = +m[1]
  const min = +(m[2] ?? m[3] ?? 0), half = m[5]?.toLowerCase()
  if (min > 59 || h > 24 || (half != null && (h < 1 || h > 12))) return null
  if (half != null) h = h % 12 + (half === 'p' ? 12 : 0)
  const v = h + min / 60 + (m[4] != null ? +m[4].replace(',', '.') : 0)
  return v <= 24 ? v : null
}
