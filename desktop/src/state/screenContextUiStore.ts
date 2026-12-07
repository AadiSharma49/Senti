import { create } from 'zustand'
import type { ScreenContext } from './screenContextStore'

/**
 * Exact structured fields shared with the assistant for screen-aware prompts.
 * Built once and rendered directly in the UI so the user sees the exact data
 * being sent — never a hidden or raw screenshot payload.
 */
export interface SharedScreenContext {
  summary: string
  apps: string[]
  activity: ScreenContext['activity']
  label: string
  capturedAt: string
}

export interface SharedScreenRecord {
  question: string
  reply: string
  context: ScreenContext
  payload: SharedScreenContext
  sharedAt: number
}

export interface ScreenContextUiStore {
  refreshing: boolean
  asking: boolean
  lastError: string | null
  lastShared: SharedScreenRecord | null

  setRefreshing: (refreshing: boolean) => void
  setAsking: (asking: boolean) => void
  setError: (error: string | null) => void
  setLastShared: (record: SharedScreenRecord | null) => void
  clearUi: () => void
}

/**
 * Companion UI state for screen context operations (refreshing, errors, and
 * audit record of what was last shared). Kept separate from
 * `useScreenContextStore` so the core observation store keeps its exact
 * `{ history, current, watching, justUpdated }` shape.
 */
export const useScreenContextUiStore = create<ScreenContextUiStore>((set) => ({
  refreshing: false,
  asking: false,
  lastError: null,
  lastShared: null,

  setRefreshing: (refreshing) => set({ refreshing }),
  setAsking: (asking) => set({ asking }),
  setError: (lastError) => set({ lastError }),
  setLastShared: (lastShared) => set({ lastShared }),
  clearUi: () => set({ refreshing: false, lastError: null, lastShared: null }),
}))
