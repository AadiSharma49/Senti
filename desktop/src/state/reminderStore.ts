import { create } from 'zustand'
import type { Reminder } from '../../../shared/reminderTypes'
import { logAttempt } from '../services/actionConsent'

/**
 * The pending reminders and timers, mirrored from the main process — which
 * owns the list, the file and the clock. This store never schedules anything:
 * it asks main, and is told when the list changes (one was added by voice,
 * cancelled from the tray, or fired).
 */
interface ReminderStore {
  pending: Reminder[]
  /** False until main has answered once, so "none" is not shown for "not loaded". */
  loaded: boolean
  /** Start mirroring main. Returns the unsubscribe. */
  init: () => () => void
  refresh: () => Promise<void>
  /** Cancel one before it fires. False when it could not be cancelled (already fired, no bridge). */
  cancel: (id: string) => Promise<boolean>
}

const sorted = (list: unknown): Reminder[] =>
  Array.isArray(list) ? [...(list as Reminder[])].sort((a, b) => a.dueAt - b.dueAt) : []

export const useReminderStore = create<ReminderStore>((set, get) => ({
  pending: [],
  loaded: false,

  init: () => {
    const off = window.senti?.onRemindersChanged?.((pending) => set({ pending: sorted(pending), loaded: true }))
    void get().refresh()
    return () => off?.()
  },

  refresh: async () => {
    try {
      const pending = await window.senti?.reminderList?.()
      if (pending) set({ pending: sorted(pending), loaded: true })
    } catch {
      // Keep what is shown; the next change event corrects it.
    }
  },

  cancel: async (id) => {
    try {
      const ok = (await window.senti?.reminderCancel?.(id)) === true
      // Main also announces the change; this covers a bridge without events.
      if (ok) set({ pending: get().pending.filter((r) => r.id !== id) })
      else await get().refresh()
      logAttempt('cancel_reminder', 'Reminders', 'local', ok ? 'executed' : 'failed',
        ok ? 'Cancelled a pending reminder.' : 'No reminder was cancelled.')
      return ok
    } catch {
      logAttempt('cancel_reminder', 'Reminders', 'local', 'failed', 'No reminder was cancelled.')
      return false
    }
  },
}))
