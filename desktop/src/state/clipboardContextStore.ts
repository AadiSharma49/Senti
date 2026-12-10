import { create } from 'zustand'
import type { ClipboardReference } from '../services/clipboardContext'

/**
 * The visible record of clipboard reads — the counterpart to the screen
 * context history, and the same promise: you can always see what Sentinel used
 * about you, and you can clear it.
 *
 * Held in memory only and never persisted, because this holds the user's own
 * copied content: an entry disappears on restart, and Clear empties it now.
 * The action log keeps the counts and outcomes (never the content) on disk.
 */

export type ClipboardUseOutcome = 'used' | 'empty' | 'image' | 'file' | 'other' | 'unavailable'

export interface ClipboardUseEntry {
  ts: number
  /** What in the request pointed at the clipboard. */
  reference: ClipboardReference
  /** The request itself, so the read can never be anonymous. */
  request: string
  outcome: ClipboardUseOutcome
  /** Characters on the clipboard before the cap. */
  chars: number
  /** Whether text was cut to the cap before being sent. */
  truncated: boolean
  /** Exactly what was sent, single-lined and capped for reading. */
  preview: string
}

export const CLIPBOARD_HISTORY_LIMIT = 10

interface ClipboardContextStore {
  history: ClipboardUseEntry[]
  push: (entry: ClipboardUseEntry) => void
  clear: () => void
}

export const useClipboardContextStore = create<ClipboardContextStore>((set, get) => ({
  history: [],

  push: (entry) => set({ history: [...get().history, entry].slice(-CLIPBOARD_HISTORY_LIMIT) }),

  clear: () => set({ history: [] }),
}))