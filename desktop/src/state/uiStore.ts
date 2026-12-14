import { create } from 'zustand'

export interface UiState {
  settingsOpen: boolean
  openSettings: () => void
  closeSettings: () => void
  toggleSettings: () => void
  /**
   * Bumped whenever preferences are replaced from outside the Control Center
   * (a backup restore), so the panel re-reads what it holds in local state.
   */
  settingsEpoch: number
  bumpSettingsEpoch: () => void
}

export const useUiStore = create<UiState>((set) => ({
  settingsOpen: false,
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
  toggleSettings: () => set((s) => ({ settingsOpen: !s.settingsOpen })),
  settingsEpoch: 0,
  bumpSettingsEpoch: () => set((s) => ({ settingsEpoch: s.settingsEpoch + 1 })),
}))
