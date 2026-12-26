/** Shortcuts are written the Windows way everywhere ("Ctrl+Shift+S", "Ctrl M", "Ctrl+click"); on a Mac they are
 *  shown with its own signs, in any text. (The shortcuts themselves take Ctrl and Cmd alike.) */
export const MAC = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent)

export const kbd = (text: string, mac = MAC): string => !mac ? text : text
  .replace(/\bCtrl[+ ](Alt[+ ])?(Shift[+ ])?(click|wheel|[A-Z,])/g, (_, alt: string | undefined, shift: string | undefined, key: string) =>
    `${alt != null ? '⌥' : ''}${shift != null ? '⇧' : ''}⌘${key.length > 1 ? '-' : ''}${key}`)
  .replace(/^Del$/, '⌫')

const PLAIN: Record<string, string> = { Comma: ',', Period: '.', BracketLeft: '[', BracketRight: ']' }
/** The key of a shortcut, in small letters. Where a key types another alphabet (Cyrillic, Greek, Hebrew, Hangul…) or a
 *  sign (Option on a Mac), it is what an English keyboard has there: comparing `e.key` left those with no shortcuts and no
 *  flying. Digits are the number row's whatever it types with or without Shift. */
export const keyOf = (e: { key: string; code: string }): string => {
  const key = e.key.toLowerCase()
  const digit = /^Digit(\d)$/.exec(e.code)
  if (digit != null) return digit[1]
  if (key.length === 1 ? key <= '\x7f' : !/^(dead|process|unidentified)$/.test(key)) return key
  return /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? PLAIN[e.code] ?? key
}
