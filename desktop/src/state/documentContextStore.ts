import { create } from 'zustand'
import type { DocumentKind } from '../../../shared/documentTypes'
import type { DesktopActionLogEntry } from './actionLogStore'

/**
 * An in-memory preview of each document read, linked to the action log entry.
 *
 * This holds part of the user's own file and the request that asked for it, so
 * it is never persisted — the same rule as the clipboard and editor previews.
 * The durable action log keeps the file name, counts and outcome only.
 */

export type DocumentUseOutcome = 'prepared' | 'failed' | 'declined'

export interface DocumentUseEntry extends Pick<DesktopActionLogEntry, 'id' | 'ts' | 'status'> {
  /** The request itself, so a read can never be anonymous. */
  request: string
  /** File name only — never the full path. */
  name: string
  kind: DocumentKind | null
  outcome: DocumentUseOutcome
  /** How the file was chosen: asked for by name, or dropped onto the window. */
  via: 'voice' | 'drop' | 'picker'
  /** Characters in the whole document, before chunking. */
  chars: number
  /** Which part of how many was prepared. */
  chunk: number
  chunks: number
  /** Whether the request carried less than the whole document. */
  truncated: boolean
  /** A short, single-line preview of the prepared text. */
  preview: string
}

export const DOCUMENT_HISTORY_LIMIT = 10

interface DocumentContextStore {
  history: DocumentUseEntry[]
  push: (entry: DocumentUseEntry) => void
  clear: () => void
}

export const useDocumentContextStore = create<DocumentContextStore>((set, get) => ({
  history: [],

  push: (entry) => set({ history: [...get().history, entry].slice(-DOCUMENT_HISTORY_LIMIT) }),

  clear: () => set({ history: [] }),
}))
