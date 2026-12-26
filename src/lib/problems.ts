// What went wrong lately, for a bug report. Kept in this window only, until it is closed; nothing is sent by itself.

const KEEP = 5, STORE = 'dcl-problems', ISSUES = 'https://github.com/squidud/dclscape/issues/new'
/** the desktop app opens links under 2000 characters (links.rs) */
export const MOST_URL = 1990

/** Takes out what a public report must not hold: keys, the names of files and folders, and addresses of map data. */
export function scrub(text: string): string {
  return text
    .replace(/(?:https?|tauri):\/\/(?:tauri\.)?localhost(?::\d+)?\/([^\s?)]*)(?:\?[^\s):]*)?/g, '$1') // the app's own code: worth knowing
    .replace(/(?:https?|wss?|blob|file):\/*([^\s/]*)[^\s)]*/g, '[$1]')
    .replace(/AIza[\w-]{10,}|eyJ[\w.-]{10,}/g, '[key]')
    .replace(/(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\)[^\n"'<>|:;]*|(?<![\w.])\/(?:Users|home|Volumes|private|var|tmp|mnt|media)\/[^\n"':;]*/g, '[file]')
}

const load = (): string[] => { try { return JSON.parse(sessionStorage.getItem(STORE) ?? '[]') as string[] } catch { return [] } }

/** remembers an error for the next bug report */
export function noteProblem(what: unknown): void {
  const e = what as { name?: string; message?: string; stack?: string } | null | undefined
  if (e?.name === 'AbortError') return
  const { message, stack } = e ?? {}
  const text = message == null ? String(what) : stack == null ? message : stack.includes(message) ? stack : `${message}\n${stack}`
  if (text.trim() === '' || text.startsWith('ResizeObserver loop')) return
  const line = scrub(text).split('\n').slice(0, 5).map(l => l.trim().slice(0, 200)).join('\n  ')
  try { sessionStorage.setItem(STORE, JSON.stringify([...load().filter(x => x !== line), line].slice(-KEEP))) } catch { /* a report without it */ }
}
export const problems = load

export function watchProblems(): void {
  addEventListener('error', e => noteProblem((e as ErrorEvent).error ?? (e as ErrorEvent).message))
  addEventListener('unhandledrejection', e => noteProblem((e as PromiseRejectionEvent).reason))
}

/** the report as it is posted */
export function reportText(what: string, facts: string[], errors: string[]): string {
  return [what.trim(), `**Details**\n${facts.map(f => `- ${f}`).join('\n')}`, errors.length > 0 ? `**Recent errors**\n\`\`\`\n${errors.join('\n')}\n\`\`\`` : ''].filter(x => x !== '').join('\n\n')
}

/**
 * GitHub's page for a new report, filled in. A link holds only so much: older errors go first, then all of them.
 * `whole`: everything is in it (otherwise the text has to be pasted there).
 */
export function reportLink(what: string, facts: string[], errors: string[]): { url: string; whole: boolean } {
  const first = what.trim().split('\n')[0].trim(), short = [...first]
  const title = first === '' ? '' : short.length > 70 ? `${short.slice(0, 69).join('').trimEnd()}…` : first
  const link = (body: string): string => `${ISSUES}?${new URLSearchParams({ labels: 'bug', title, body })}`
  for (let from = 0; from <= errors.length; from++) {
    const url = link(reportText(what, facts, errors.slice(from)))
    if (url.length <= MOST_URL) return { url, whole: from === 0 }
  }
  return { url: link('(Paste the report here: it is on your clipboard.)'), whole: false }
}
