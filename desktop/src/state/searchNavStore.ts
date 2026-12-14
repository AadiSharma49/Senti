import { create } from 'zustand'

/**
 * Where a search result sent the user. The section that owns the target
 * (conversations, memories, privacy log) watches this and scrolls to,
 * highlights and focuses that item.
 */

export type SearchTargetKind = 'conversation' | 'memory' | 'privacy'

export interface SearchTarget {
  kind: SearchTargetKind
  /** The id in the source data — a turn, memory, or privacy log entry. */
  id: string
  /** Distinguishes two jumps to the same item in a row. */
  nonce: number
}

interface SearchNavState {
  target: SearchTarget | null
  jump: (kind: SearchTargetKind, id: string) => void
}

let nonce = 0

export const useSearchNavStore = create<SearchNavState>((set) => ({
  target: null,
  jump: (kind, id) => set({ target: { kind, id, nonce: ++nonce } }),
}))
