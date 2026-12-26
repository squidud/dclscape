import { runtime } from './runtime'
import { defaultProject, getState, mapSource, useStore, type Production, type Project, type ShotEntry } from './store'
import { sound } from './sound'

const newId = (): string => crypto.randomUUID()

export function currentProduction(): Production {
  const state = getState()
  const production = state.production
  const active = production?.active ?? 'initial'
  const entry: ShotEntry = { id: active, time: state.ui.time, project: state.project }
  if (production == null) return { id: 'initial', name: state.project.name, active, shots: [entry] }
  return { ...production, shots: production.shots.map(shot => shot.id === active ? entry : shot) }
}

export function openProduction(production: Production, savedSignature: string | null, filePath: string | null = null): void {
  activate(production, savedSignature)
  useStore.setState({ filePath })
}

function activate(production: Production, savedSignature = getState().savedSignature): void {
  const state = getState()
  if (state.ui.exporting || state.ui.recording) return
  const shot = production.shots.find(s => s.id === production.active)
  if (shot == null) throw new Error('The selected shot is missing')
  const project = sound(shot.project, defaultProject())
  const source = mapSource({ ...project.source, googleKey: state.project.source.googleKey, ionToken: state.project.source.ionToken })
  useStore.setState({
    production, savedSignature, project: { ...project, source },
    past: [], future: [],
    ui: { ...state.ui, time: Math.min(shot.time, project.duration), playing: false, selectedKeys: [], selectedParam: null, focusPick: false, placeLife: null, placeLifeId: null, lifeFocus: null },
  })
  runtime.forceApply = true
}

export function newProduction(): void {
  const { type, googleKey, ionToken, ionAsset, url } = getState().project.source
  const shot = { id: newId(), time: 0, project: { ...defaultProject(), source: { type, googleKey, ionToken, ionAsset, url } } }
  activate({ id: newId(), name: 'Untitled Project', active: shot.id, shots: [shot] }, null)
  // an empty project has nothing to lose: only what is done to it from here on is an unsaved change
  useStore.setState({ filePath: null, savedSignature: signature(currentProduction()) })
}

/** The very first start: a new project, not an unsaved one. */
export function firstProduction(): void {
  const { production, project } = getState()
  if (production == null && JSON.stringify(project) === JSON.stringify(defaultProject())) newProduction()
}

export function selectShot(id: string): void {
  const production = currentProduction()
  if (production.active !== id) activate({ ...production, active: id })
}

export function addShot(duplicate: boolean): void {
  const production = currentProduction()
  const current = getState().project
  const project = duplicate ? { ...current, name: current.name + ' copy' } : {
    ...defaultProject(), source: { ...current.source }, subject: { ...current.subject }, locationName: current.locationName,
    values: { ...current.values }, name: `Shot ${production.shots.length + 1}`,
  }
  const entry = { id: newId(), time: duplicate ? getState().ui.time : 0, project }
  activate({ ...production, active: entry.id, shots: [...production.shots, entry] })
}

export function moveShot(id: string, direction: -1 | 1): void {
  const production = currentProduction()
  const shots = [...production.shots]
  const index = shots.findIndex(s => s.id === id)
  const destination = index + direction
  if (index < 0 || destination < 0 || destination >= shots.length) return
  const [shot] = shots.splice(index, 1)
  shots.splice(destination, 0, shot)
  useStore.setState({ production: { ...production, shots } })
}

export function deleteShot(id: string): void {
  const production = currentProduction()
  if (production.shots.length <= 1) return
  const shots = production.shots.filter(shot => shot.id !== id)
  if (production.active === id) activate({ ...production, active: shots[0].id, shots })
  else useStore.setState({ production: { ...production, shots } })
}

export function serializeProduction(production: Production): string {
  return JSON.stringify({
    app: 'DCLScape', version: 2, production: {
      ...production, shots: production.shots.map(shot => {
        const source = { ...shot.project.source, googleKey: '', ionToken: '' }
        const project = { ...shot.project, source }
        // up to 0.7.10 the folder of the last export came along: it says where someone keeps their files
        if (project.exportSettings != null && 'directory' in project.exportSettings) project.exportSettings = { ...project.exportSettings, directory: undefined } as typeof project.exportSettings
        return { ...shot, project }
      }),
    },
  })
}

export function signature(production: Production): string {
  const text = serializeProduction({ ...production, active: '', shots: production.shots.map(shot => ({ ...shot, time: 0 })) })
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  return `${text.length}:${hash}`
}

/** `bad` is called for each damaged part, which gets its default instead */
export function parseProduction(text: string, bad?: () => void): Production {
  const data = JSON.parse(text) as { app?: string; version?: number; production?: Production; project?: Project }
  if (data.app !== 'DCLScape') throw new Error('Choose a DCLScape project file')
  if (data.version === 1 && data.project != null) {
    const shot = { id: newId(), time: 0, project: sound(data.project, defaultProject(), bad) }
    return { id: newId(), name: shot.project.name, active: shot.id, shots: [shot] }
  }
  const production = data.production
  if (data.version !== 2 || typeof production?.id !== 'string' || typeof production.name !== 'string' ||
      !Array.isArray(production.shots) || production.shots.some(s => typeof s?.id !== 'string' || typeof s.project?.name !== 'string' || !s.project.source || !Number.isFinite(s.time)) ||
      new Set(production.shots.map(s => s.id)).size !== production.shots.length ||
      !production.shots.some(s => s.id === production.active)) throw new Error('This DCLScape project is incomplete or uses an unsupported version')
  return { ...production, shots: production.shots.map(s => ({ ...s, project: sound(s.project, defaultProject(), bad) })) }
}
