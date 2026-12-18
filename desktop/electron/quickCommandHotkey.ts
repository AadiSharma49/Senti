/**
 * The one global shortcut that opens the quick-command palette.
 *
 * Kept apart from `main.ts` for the usual reason: registering a shortcut is
 * a small state machine with two ways to go wrong — forgetting that it is
 * already registered, and leaving it registered after the user switched it
 * off — and both are easier to see in twenty lines than in a 3,000-line file.
 *
 * Registration can fail: another program may already own the key
 * combination, and Electron then returns false. That is reported, never
 * thrown, and never retried in a loop.
 */

export interface QuickCommandHotkeyDeps {
  accelerator: string
  /** Returns false when the combination is taken by another program. */
  register: (accelerator: string, onPressed: () => void) => boolean
  unregister: (accelerator: string) => void
  onPressed: () => void
}

export interface QuickCommandHotkey {
  /** Register (or release) the shortcut. True when the result matches the request. */
  enable: (on: boolean) => boolean
  isEnabled: () => boolean
}

export function createQuickCommandHotkey(deps: QuickCommandHotkeyDeps): QuickCommandHotkey {
  let active = false
  return {
    enable: (on) => {
      try {
        if (!on) {
          if (active) deps.unregister(deps.accelerator)
          active = false
          return true
        }
        if (active) return true
        active = deps.register(deps.accelerator, () => deps.onPressed())
        return active
      } catch {
        active = false
        return false
      }
    },
    isEnabled: () => active,
  }
}
