/**
 * Shared types and constants for Senti's unified Notification Center.
 *
 * Aggregates four existing notification channels — reminders due, update
 * notices, daily-briefing summaries, and proactive nudges — into a single
 * model with consistent quiet-hours / focus-mode suppression, individual
 * snooze and dismiss controls, and read/unread tracking.
 */

import type { ReminderKind } from './reminderTypes'

export type NotificationType =
  | 'reminder'
  | 'update'
  | 'daily-briefing'
  | 'proactive-nudge'

export const NOTIFICATION_TYPES: readonly NotificationType[] = [
  'reminder',
  'update',
  'daily-briefing',
  'proactive-nudge',
] as const

export const NOTIFICATION_TYPE_LABELS: Record<NotificationType, string> = {
  reminder: 'Reminder',
  update: 'Update',
  'daily-briefing': 'Daily briefing',
  'proactive-nudge': 'Proactive nudge',
}

/** Default individual snooze duration (15 minutes). */
export const DEFAULT_SNOOZE_MS = 15 * 60_000

export const SNOOZE_PRESETS: ReadonlyArray<{ label: string; ariaLabel: string; durationMs: number }> = [
  { label: '15m', ariaLabel: '15 minutes', durationMs: 15 * 60_000 },
  { label: '1h', ariaLabel: '1 hour', durationMs: 60 * 60_000 },
  { label: '4h', ariaLabel: '4 hours', durationMs: 4 * 60 * 60_000 },
]

/** Maximum retained entries in the notification center store. */
export const NOTIFICATION_LIMIT = 100

export interface NotificationMeta {
  /** Secondary context line (e.g. version range, briefing schedule, nudge trigger). */
  subtitle?: string
  /** Stage marker for in-place upgrades on the same sourceKey (e.g. 'available' -> 'ready'). */
  stage?: string
  /** Original reminder id and kind when `type === 'reminder'`. */
  reminderId?: string
  reminderKind?: ReminderKind
  /** Target release version and install readiness when `type === 'update'`. */
  updateVersion?: string
  updateReady?: boolean
  /** Linked proactive log entry id when `type === 'daily-briefing' | 'proactive-nudge'`. */
  proactiveEntryId?: string
}

export interface NotificationItem {
  id: string
  /** Stable deduplication key derived from the originating event source. */
  sourceKey: string
  type: NotificationType
  title: string
  body: string
  /** Epoch milliseconds when created or most recently resurfaced from snooze. */
  createdAt: number
  /** False when unread, true once marked read by the user. */
  read: boolean
  /** Epoch milliseconds until which this notification is snoozed, or null. */
  snoozedUntil: number | null
  /** True once individually dismissed by the user. */
  dismissed: boolean
  meta?: NotificationMeta
}
