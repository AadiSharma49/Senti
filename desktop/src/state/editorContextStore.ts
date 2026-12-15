import { create } from 'zustand'
import type { EditorMode, EditorScope, EditorSource } from '../../../shared/editorTypes'
import type { EditorReference, EditorUseOutcome } from '../services/editorContext'
import type { DesktopActionLogEntry } from './actionLogStore'

/**
 * An in-memory preview of each editor read, linked to the action log entry.
 * This holds part of the user's code and request, so it is never persisted.
 * The action log keeps only the file name, counts and outcomes on disk.
 */

export interface EditorUseEntry extends Pick<DesktopActionLogEntry, 'id' | 'ts' | 'status'> {
  mode: EditorMode
  /** What in the request pointed at the editor. */
  reference: EditorReference
  /** The request itself, so the read can never be anonymous. */
  request: string
  /** Which editor was focused. '' when no editor was found. */
  editor: string
  /** Workspace-relative path or window-title file name; '' when unknown. */
  path: string
  /** How the text was obtained; null when nothing was read. */
  source: EditorSource | null
  scope: EditorScope | null
  outcome: EditorUseOutcome
  /** Characters in the selection or file before the cap. */
  chars: number
  /** Whether text was cut to the cap while preparing the context. */
  truncated: boolean
  /** A short, single-line preview of the prepared text. */
  preview: string
}

export const EDITOR_HISTORY_LIMIT = 10

interface EditorContextStore {
  history: EditorUseEntry[]
  push: (entry: EditorUseEntry) => void
  clear: () => void
}

export const useEditorContextStore = create<EditorContextStore>((set, get) => ({
  history: [],

  push: (entry) => set({ history: [...get().history, entry].slice(-EDITOR_HISTORY_LIMIT) }),

  clear: () => set({ history: [] }),
}))
