import { ArrowDown, ArrowUp, CopyPlus, FolderOpen, Trash2 } from 'lucide-react'
import { openContextMenu } from './ContextMenu'
import { confirmDelete } from './confirm'
import { useState, type FC } from 'react'
import { addShot, currentProduction, deleteShot, moveShot, selectShot } from '../state/production'
import { getState, useStore } from '../state/store'
import { RenderQueue } from './RenderQueue'
import { kbd } from '../lib/keys'
import { CloseButton } from './controls'
import { useWindowKeys } from './keyboard'

interface Props {
  onClose: () => void
  onNew: () => void
  onOpen: () => void
  onSave: () => void
  onSaveAs: () => void
  filePath: string | null
  onPortable?: () => void
  onRecent: (recent: string) => void
  recent: { key: string; label: string }[]
}

export const ProjectsDialog: FC<Props> = ({ onClose, onNew, onOpen, onSave, onSaveAs, filePath, onPortable, onRecent, recent }) => {
  useStore(s => s.production)
  useStore(s => s.project)
  const rendererLocked = useStore(s => s.ui.exporting || s.ui.recording)
  const [queueRunning, setQueueRunning] = useState(false)
  const locked = rendererLocked || queueRunning
  const [removing, setRemoving] = useState<string | null>(null)
  const win = useWindowKeys(queueRunning ? undefined : onClose)
  const production = currentProduction()
  return (
    <div className="modal-bg">
      <div className="modal export" ref={win} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Project and shots">
        <header><h2>Project & Shots</h2><div className="spacer" /><CloseButton disabled={queueRunning} onClose={onClose} /></header>
        <div className="export-body">
          <div className="btn-row">
            <button disabled={locked} onClick={onNew} title={kbd('Ctrl+N')}>New project</button>
            <button disabled={locked} onClick={onOpen} title={kbd('Ctrl+O')}>Open…</button>
            <button disabled={locked} onClick={onSave} title={kbd('Ctrl+S')}>Save</button>
            <button disabled={locked} onClick={onSaveAs} title={kbd('Ctrl+Shift+S')}>Save As…</button>
            <button disabled={locked || onPortable == null} onClick={onPortable}>Package Project…</button>
          </div>
          <p className="muted project-file">{filePath != null ? <>Saved to <code>{filePath}</code> · {kbd('Ctrl+S')} saves over it</> : kbd('Not saved to a file yet · Ctrl+S asks where to save it')}</p>
          <label className="project-name">Project name
            <input value={production.name} disabled={locked} onChange={e => useStore.setState({ production: { ...currentProduction(), name: e.target.value } })} />
          </label>
          {recent.length > 0 && <label className="project-name">Recent projects
            <select value="" disabled={locked} onChange={e => onRecent(e.target.value)}>
              <option value="">Open a recent project</option>
              {recent.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>}
          <div className="btn-row">
            <button disabled={locked} onClick={() => addShot(false)}>New shot</button>
            <button disabled={locked} onClick={() => addShot(true)}>Duplicate active shot</button>
          </div>
          <div className="shot-list">
            {production.shots.map((shot, i) => <div className="shot-row" key={shot.id} onContextMenu={e => openContextMenu(e, [
              { label: 'Open', icon: FolderOpen, disabled: locked || shot.id === production.active, onSelect: () => selectShot(shot.id) },
              { label: 'Duplicate', icon: CopyPlus, disabled: locked, onSelect: () => { selectShot(shot.id); addShot(true) } },
              'sep',
              { label: 'Move up', icon: ArrowUp, disabled: locked || i === 0, onSelect: () => moveShot(shot.id, -1) },
              { label: 'Move down', icon: ArrowDown, disabled: locked || i === production.shots.length - 1, onSelect: () => moveShot(shot.id, 1) },
              'sep',
              { label: 'Delete', icon: Trash2, danger: true, disabled: locked || production.shots.length === 1, onSelect: () => confirmDelete(`Delete shot “${shot.project.name}”?`, () => deleteShot(shot.id)) },
            ], shot.project.name)}>
              <button disabled={locked} className={shot.id === production.active ? 'on' : ''} onClick={() => selectShot(shot.id)}>Open</button>
              <input aria-label={`Shot ${i + 1} name`} value={shot.project.name} disabled={locked} onChange={e => {
                const name = e.target.value
                if (shot.id === production.active) getState().set(() => ({ name }), false)
                else useStore.setState({ production: { ...production, shots: production.shots.map(s => s.id === shot.id ? { ...s, project: { ...s.project, name } } : s) } })
              }} />
              <span className="muted">{shot.project.duration.toFixed(1)} s · {shot.project.locationName}</span>
              <button aria-label="Move shot up" disabled={locked || i === 0} onClick={() => moveShot(shot.id, -1)}><ArrowUp size={13} /></button>
              <button aria-label="Move shot down" disabled={locked || i === production.shots.length - 1} onClick={() => moveShot(shot.id, 1)}><ArrowDown size={13} /></button>
              <button className="danger" disabled={locked || production.shots.length === 1} onClick={() => {
                if (removing === shot.id) { deleteShot(shot.id); setRemoving(null) }
                else setRemoving(shot.id)
              }}>{removing === shot.id ? 'Confirm delete' : 'Delete'}</button>
            </div>)}
          </div>
          <RenderQueue shots={production.shots} locked={rendererLocked} onRunning={setQueueRunning} />
        </div>
      </div>
    </div>
  )
}
