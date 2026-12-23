// Listening to less. The clock (ui.time) changes on every frame of playback and the camera's live values
// (state/runtime.ts) ten times a second: a panel that listens to all of it redraws all of it each time,
// which took about 15% of a playback frame.
import { useSyncExternalStore, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'

import { useStore } from '../state/store'
import { runtime } from '../state/runtime'

type UI = ReturnType<typeof useStore.getState>['ui']

/** The interface state without the clock: redraws when anything but the playhead changes. */
export function useUi(): Omit<UI, 'time'> {
  return useStore(useShallow(s => { const { time: _, ...rest } = s.ui; return rest }))
}

const subscribe = (l: () => void): (() => void) => { runtime.listeners.add(l); return () => { runtime.listeners.delete(l) } }

/** A live camera value, as a number, string or flag: redraws only when it changes. */
export function useLive<T extends string | number | boolean | null>(get: () => T): T {
  return useSyncExternalStore(subscribe, get)
}

/** Text with a live value in it. */
export function Live({ children }: { children: () => string }): ReactNode { return useLive(children) }
