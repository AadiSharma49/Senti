import { create } from 'zustand'
import type { ClipboardReference } from '../services/clipboardContext'
import type { DesktopActionLogEntry } from './actionLogStore'

/**
 * An in-memory preview of each clipboard read, linked to the action log entry.
 * This holds part of the user's copied content and request, so it is never
 * persisted. The action log keeps only counts and outcomes on disk.
 */

export type ClipboardUseOutcome = 'prepared' | 'empty' | 'image' | 'file' | 'other' | 'unavailable'

export interface ClipboardUseEntry extends Pick<DesktopActionLogEntry, 'id' | 'ts' | 'status'> {
  /** What in the request pointed at the clipboard. */
  reference: ClipboardReference
  /** The request itself, so the read can never be anonymous. */
  request: string
  outcome: ClipboardUseOutcome
  /** Characters on the clipboard before the cap. */
  chars: number
  /** Whether text was cut to the cap while preparing the context. */
  truncated: boolean
  /** A short, single-line preview of the prepared text. */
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