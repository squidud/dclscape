// The credit for the map data in a picture or video. Providers change along a flight (one photo source ends, another
// begins), so a shot names every one it has met, in the order they turned up: the line grows, it never flickers.

const names = (line: string): string[] => line.split(/[;·]/).map(s => s.trim()).filter(s => s !== '')

export class Credits {
  private readonly seen = new Set<string>()

  /** true when something new came along */
  add(...lines: string[]): boolean {
    const before = this.seen.size
    for (const l of lines) for (const n of names(l)) this.seen.add(n)
    return this.seen.size > before
  }

  /** "Map data: Google; Airbus · © OpenStreetMap contributors", or empty */
  get line(): string {
    const osm = (n: string): boolean => n.startsWith('©')
    const all = [...this.seen]
    const parts = [all.filter(n => !osm(n)).join('; '), ...all.filter(osm)].filter(s => s !== '')
    return parts.length === 0 ? '' : `Map data: ${parts.join(' · ')}`
  }
}

/** every provider met since the app was opened, for copying into end credits */
export const sessionCredits = new Credits()

/** The line in as few rows as fit the width, broken between names. */
export function creditRows(line: string, width: number, measure: (s: string) => number): string[] {
  const rows: string[] = []
  for (const word of line.split(/(?<=;) | (?=· )/)) {
    const last = rows[rows.length - 1]
    const joined = `${last} ${word}`
    if (last != null && measure(joined) <= width) rows[rows.length - 1] = joined
    else rows.push(word.replace(/^· /, ''))
  }
  return rows.map(r => r.replace(/;$/, ''))
}
