// App preferences: per machine, not part of any project. Kept in localStorage
// (mirrored to state.json in the desktop app), never in a project file.
// API keys are not stored here: they stay on the project's source, which
// Save strips (production.ts).

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type Units = 'metric' | 'imperial'

export interface AppSettings {
  /** whole-interface zoom, 0.8..1.5 */
  uiScale: number
  /** new projects and new shots start with these */
  defaultFps: number
  defaultDuration: number
  defaultResolutionId: string
  /** minutes between autosaves to the project file; 0 = off */
  autosaveMinutes: number
  /** viewport render scale on start */
  previewScale: number
  units: Units
  /** native engine renders: memory limit (GB, 0 = automatic: 60% of the computer's) and GPU memory (GB, 0 = automatic) */
  renderRamGb: number
  renderGpuGb: number
  /** ask before removing placed items, shots and whole tracks */
  confirmDelete: boolean
  /** desktop: look for a new version on start */
  checkUpdates: boolean
  /** say so when a place has no 3D buildings on the map */
  coverageAlert: boolean
  /** the window model finds the glass for building reflections (src/glass/glassMarks.ts) */
  glassModel: boolean
  /** show what it found in red */
  glassModelShow: boolean
  /** light the windows it found at night */
  glassLights: boolean
}

export const DEFAULT_SETTINGS: AppSettings = {
  uiScale: 1,
  defaultFps: 24,
  defaultDuration: 10,
  defaultResolutionId: 'uhd',
  autosaveMinutes: 0,
  previewScale: 1,
  units: 'metric',
  renderRamGb: 0,
  renderGpuGb: 0,
  confirmDelete: true,
  checkUpdates: true,
  coverageAlert: true,
  glassModel: true,
  glassModelShow: false,
  glassLights: true,
}

interface SettingsStore extends AppSettings {
  setSettings: (patch: Partial<AppSettings>) => void
  resetSettings: () => void
}

const sandbox = import.meta.env.DEV && typeof location !== 'undefined' && new URLSearchParams(location.search).has('sandbox')

export const useSettings = create<SettingsStore>()(
  persist(
    set => ({
      ...DEFAULT_SETTINGS,
      setSettings: patch => set(patch),
      resetSettings: () => set(DEFAULT_SETTINGS),
    }),
    {
      name: sandbox ? 'dclscape-settings-sandbox' : 'dclscape-settings',
      version: 1,
      partialize: s => Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(k => [k, s[k as keyof AppSettings]])) as unknown as AppSettings,
      merge: (persisted, current) => ({ ...current, ...DEFAULT_SETTINGS, ...(persisted as Partial<AppSettings> | undefined) }),
    },
  ),
)

export const getSettings = (): AppSettings => useSettings.getState()

// ---- units --------------------------------------------------------------------

const FT = 3.28084

/** A height or short length, e.g. "120 m" / "394 ft". */
export function fmtHeight(m: number, digits = 0): string {
  return getSettings().units === 'imperial' ? `${(m * FT).toFixed(digits)} ft` : `${m.toFixed(digits)} m`
}

/** A distance that switches to km / mi when long. */
export function fmtDistance(m: number): string {
  if (getSettings().units === 'imperial') {
    const ft = m * FT
    return ft >= 5280 ? `${(ft / 5280).toFixed(ft >= 52800 ? 0 : 1)} mi` : `${Math.round(ft)} ft`
  }
  return m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m)} m`
}

/** A lens distance as small as a close focus or as far as infinity. */
export function fmtDist(m: number): string {
  if (!isFinite(m)) return '∞'
  const imperial = getSettings().units === 'imperial', near = imperial ? m * FT : m
  return near < 10 ? `${near.toFixed(1)} ${imperial ? 'ft' : 'm'}` : fmtDistance(m)
}

/** A focus distance: two decimals in km / mi when far, one decimal in m / ft when near. */
export function fmtFocus(m: number): string {
  if (getSettings().units === 'imperial') {
    const ft = m * FT
    return ft >= 5280 ? `${(ft / 5280).toFixed(2)} mi` : `${ft.toFixed(ft < 100 ? 1 : 0)} ft`
  }
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(1)} m`
}

/** A top speed: "15 m/s" or "34 mph". */
export function fmtTopSpeed(ms: number): string {
  return getSettings().units === 'imperial' ? `${Math.round(ms * 2.23694)} mph` : `${ms} m/s`
}

/** A speed in m/s, shown as "12.0 m/s · 43 km/h" or "39 ft/s · 27 mph". */
export function fmtSpeed(ms: number): string {
  return getSettings().units === 'imperial'
    ? `${(ms * FT).toFixed(1)} ft/s · ${(ms * 2.23694).toFixed(0)} mph`
    : `${ms.toFixed(1)} m/s · ${(ms * 3.6).toFixed(0)} km/h`
}

// ---- UI scale -------------------------------------------------------------------

/**
 * Desktop: zoom the webview, like a browser's zoom (the canvas renders at the
 * new pixel ratio). Browser (dev): CSS zoom on the root.
 */
export async function applyUiScale(scale: number): Promise<void> {
  const s = Math.min(1.5, Math.max(0.8, scale))
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    try {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview')
      await getCurrentWebview().setZoom(s)
      document.documentElement.style.removeProperty('zoom')
      return
    } catch { /* no permission in an older build: fall back to CSS zoom */ }
  }
  if (s === 1) document.documentElement.style.removeProperty('zoom')
  else document.documentElement.style.setProperty('zoom', String(s))
}
