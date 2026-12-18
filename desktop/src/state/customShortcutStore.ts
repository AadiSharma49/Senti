import { create } from 'zustand'
import {
  loadCustomShortcutsFromStorage,
  persistCustomShortcutsToStorage,
  type CustomShortcut,
} from '../services/shortcutMatcher'

/**
 * Leaf Zustand store holding the user's custom voice/text trigger shortcuts.
 *
 * Kept intentionally free of imports from `localCommands` or `actions` so
 * voice wake-parsing, the local fast-path, the quick-command palette, and
 * Settings all share one synchronous source of truth with zero import cycles.
 */

export interface CustomShortcutStoreState {
  shortcuts: CustomShortcut[]
  setShortcuts: (shortcuts: CustomShortcut[]) => void
  remove: (id: string) => boolean
  refresh: () => void
  reset: () => void
}

export const useCustomShortcutStore = create<CustomShortcutStoreState>((set, get) => ({
  shortcuts: loadCustomShortcutsFromStorage(),

  setShortcuts: (shortcuts) => {
    persistCustomShortcutsToStorage(shortcuts)
    set({ shortcuts })
  },

  remove: (id) => {
    const current = get().shortcuts
    const next = current.filter((item) => item.id !== id)
    if (next.length === current.length) return false
    persistCustomShortcutsToStorage(next)
    set({ shortcuts: next })
    return true
  },

  refresh: () => {
    set({ shortcuts: loadCustomShortcutsFromStorage() })
  },

  reset: () => {
    persistCustomShortcutsToStorage([])
    set({ shortcuts: [] })
  },
}))
