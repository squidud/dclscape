// What went wrong lately, for a bug report. Kept in this window only, until it is closed; nothing is sent by itself.

const KEEP = 5, STORE = 'dcl-problems'
/** the small program that keeps the reports (tools/reports) */
const REPORTS = 'https://matthewreichard.space/dclscape/report'

/** Takes out what a report must not hold: keys, the names of files and folders, and addresses of map data. */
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

/** the report as it is sent */
export function reportText(what: string, facts: string[], errors: string[]): string {
  return [what.trim(), `Details\n${facts.map(f => `- ${f}`).join('\n')}`, errors.length > 0 ? `Recent errors\n${errors.join('\n')}` : ''].filter(x => x !== '').join('\n\n')
}

/** Sends a report. Returns what went wrong, for the user, or null. */
export async function sendReport(text: string, contact: string): Promise<string | null> {
  try {
    const r = await fetch(REPORTS, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, contact }), credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(20000) })
    if (r.ok) return null
    return r.status === 429 ? 'That was a lot of reports in a short time. Try again in an hour.' : `The report was not taken (${r.status}). Try again later.`
  } catch { return 'Could not send it. Check the internet and try again.' }
}
