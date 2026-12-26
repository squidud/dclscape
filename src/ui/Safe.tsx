// An error while drawing one part of the window stays in that part: it says so
// and offers a way on, and the rest keeps working. Without this, one error
// anywhere leaves a black window.

import { Component, type ReactNode } from 'react'
import { endBoot } from '../lib/boot'
import { newProject, saveProject } from '../state/projectFile'
import { autosaveNow } from '../state/autosave'
import { getState } from '../state/store'
import { noteProblem } from '../lib/problems'
import { ReportHost, reportBug } from './ReportDialog'

interface Props {
  /** the part, as the start of a sentence; none: the whole window */
  name?: string
  /** a window over the others: closing it is the way on */
  onClose?: () => void
  children: ReactNode
}

export class Safe extends Component<Props, { error: string | null }> {
  state: { error: string | null } = { error: null }

  static getDerivedStateFromError(e: unknown): { error: string } {
    return { error: e instanceof Error ? e.stack ?? e.message : String(e) }
  }

  componentDidCatch(e: unknown): void {
    noteProblem(e)
    if (this.props.name != null) return
    endBoot()
    // (a render or recording ended with the window: it would keep the project locked)
    getState().setUI({ exporting: false, recording: false, playing: false })
    void autosaveNow().catch(() => {})
  }

  again = (): void => this.setState({ error: null })

  render(): ReactNode {
    const { name, onClose, children } = this.props, { error } = this.state
    if (error == null) return children
    const details = <details><summary>Details</summary><pre>{error}</pre></details>
    if (name == null) return (
      <main className="failed whole" role="alert">
        <h1>DCLScape stopped working</h1>
        <p>Your project is kept. If this comes back after reopening, save the project and start a new one.</p>
        <div className="btn-row">
          <button className="primary" autoFocus onClick={() => location.reload()}>Reopen</button>
          <button onClick={() => void saveProject(true)}>Save project as…</button>
          <button onClick={() => void newProject().then(this.again)}>New project</button>
          <button onClick={reportBug}>Report this</button>
        </div>
        {details}
        <ReportHost />
      </main>
    )
    const box = (
      <div className="failed" role="alert">
        <p>{name} stopped working. Everything else still does, and your project is kept.</p>
        <div className="btn-row">{onClose != null ? <button autoFocus onClick={onClose}>Close</button> : <button onClick={this.again}>Try again</button>}<button onClick={reportBug}>Report this</button></div>
        {details}
      </div>
    )
    return onClose == null ? box : <div className="modal-bg"><div className="modal confirm" role="alertdialog" aria-modal="true" aria-label={`${name} stopped working`}>{box}</div></div>
  }
}
