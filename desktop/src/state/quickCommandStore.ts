import { create } from 'zustand'
import type { QuickCommandConfig } from '../services/quickCommands'

/**
 * Whether the quick-command palette is open, and the one line it says after
 * an action. Nothing else: this is a leaf, so the local voice path can open
 * the palette without pulling in the action layer. Opening the window and
 * running commands happen in the palette and in `services/quickCommands`.
 */

interface QuickCommandState {
  open: boolean
  /** A short result line shown after the palette closes ("Microphone muted."). */
  notice: string | null
  /** Bumped with every notice so the same line twice is still announced. */
  noticeSeq: number
  config: QuickCommandConfig
  /** Whether the main process currently owns the hotkey; null until it has answered. */
  hotkeyActive: boolean | null
  setOpen: (open: boolean) => void
  showNotice: (text: string) => void
  clearNotice: () => void
  setConfig: (config: QuickCommandConfig) => void
  setHotkeyActive: (active: boolean) => void
}

export const useQuickCommandStore = create<QuickCommandState>((set) => ({
  open: false,
  notice: null,
  noticeSeq: 0,
  config: { enabled: [], hotkey: true },
  hotkeyActive: null,
  setOpen: (open) => set({ open }),
  showNotice: (text) => set((s) => ({ notice: text, noticeSeq: s.noticeSeq + 1 })),
  clearNotice: () => set({ notice: null }),
  setConfig: (config) => set({ config }),
  setHotkeyActive: (active) => set({ hotkeyActive: active }),
}))
