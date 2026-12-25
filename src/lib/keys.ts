/** Shortcuts are written the Windows way everywhere ("Ctrl+Shift+S", "Ctrl M", "Ctrl+click"); on a Mac they are
 *  shown with its own signs, in any text. (The shortcuts themselves take Ctrl and Cmd alike.) */
export const MAC = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent)

export const kbd = (text: string, mac = MAC): string => !mac ? text : text
  .replace(/\bCtrl[+ ](Alt[+ ])?(Shift[+ ])?(click|wheel|[A-Z,])/g, (_, alt: string | undefined, shift: string | undefined, key: string) =>
    `${alt != null ? '⌥' : ''}${shift != null ? '⇧' : ''}⌘${key.length > 1 ? '-' : ''}${key}`)
  .replace(/^Del$/, '⌫')
