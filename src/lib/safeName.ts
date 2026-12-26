/** names Windows keeps for devices, whatever comes after the dot */
const TAKEN = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** A name as a file name: letters and digits of any language stay, everything else becomes "_". */
export function safeName(name: string, empty: string): string {
  const s = [...name.normalize('NFC').trim().replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '_')].slice(0, 80).join('')
  return s === '' ? empty : TAKEN.test(s) ? `_${s}` : s
}
