import { create } from 'zustand'
import {
  DEFAULT_SNOOZE_MS,
  NOTIFICATION_LIMIT,
  NOTIFICATION_TYPES,
  type NotificationItem,
  type NotificationMeta,
  type NotificationType,
} from '../../../shared/notificationTypes'
import { describeFocus, isQuietHours, useSettingsStore, type SettingsState } from './settingsStore'
import { useUpdateStore } from './updateStore'

export const NOTIFICATIONS_STORAGE_KEY = 'senti:notifications'

export type NotificationSuppressionScope = Pick<SettingsState, 'quietHours' | 'focusMode'>

export interface NotificationSuppressionReason {
  kind: 'quiet' | 'focus'
  label: string
  detail: string
}

/**
 * Single suppression policy shared across all four notification channels
 * (reminders due, update notices, daily briefings, and proactive nudges).
 *
 * Notifications are suppressed whenever local quiet hours are active, while
 * desktop focus mode is active (fullscreen app, video call, presentation, or
 * deep work), or while the initial foreground focus probe is still pending.
 */
export function isNotificationSuppressed(
  settings: NotificationSuppressionScope = useSettingsStore.getState(),
  now = new Date(),
): boolean {
  return (
    isQuietHours(settings.quietHours, now) ||
    Boolean(settings.focusMode.pending) ||
    settings.focusMode.reason !== null
  )
}

/** Human-readable explanation of why notifications are currently suppressed. */
export function notificationSuppressionReasons(
  settings: NotificationSuppressionScope = useSettingsStore.getState(),
  now = new Date(),
): NotificationSuppressionReason[] {
  const reasons: NotificationSuppressionReason[] = []
  if (isQuietHours(settings.quietHours, now)) {
    reasons.push({
      kind: 'quiet',
      label: 'Quiet hours',
      detail:
        settings.quietHours.start === settings.quietHours.end
          ? 'Scheduled for the whole day.'
          : `${settings.quietHours.start}–${settings.quietHours.end}`,
    })
  }
  if (settings.focusMode.reason !== null) {
    reasons.push({
      kind: 'focus',
      label: 'Focus mode',
      detail: describeFocus(settings.focusMode),
    })
  } else if (settings.focusMode.pending) {
    reasons.push({
      kind: 'focus',
      label: 'Focus mode',
      detail: 'Checking the foreground window…',
    })
  }
  return reasons
}

/**
 * Active notifications allowed to surface right now.
 * Returns an empty list whenever quiet hours or focus mode suppresses output.
 */
export function selectVisibleNotifications(
  items: readonly NotificationItem[],
  settings: NotificationSuppressionScope = useSettingsStore.getState(),
  nowMs = Date.now(),
): NotificationItem[] {
  if (isNotificationSuppressed(settings, new Date(nowMs))) return []
  return items
    .filter((item) => !item.dismissed && (item.snoozedUntil === null || item.snoozedUntil <= nowMs))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Unread count among currently surfaced notifications (0 while suppressed). */
export function selectUnreadCount(
  items: readonly NotificationItem[],
  settings: NotificationSuppressionScope = useSettingsStore.getState(),
  nowMs = Date.now(),
): number {
  const visible = selectVisibleNotifications(items, settings, nowMs)
  let unread = 0
  for (const item of visible) {
    if (!item.read) unread++
  }
  return unread
}

/** Notifications currently held back by quiet hours or focus mode. */
export function selectHeldNotifications(
  items: readonly NotificationItem[],
  settings: NotificationSuppressionScope = useSettingsStore.getState(),
  nowMs = Date.now(),
): NotificationItem[] {
  if (!isNotificationSuppressed(settings, new Date(nowMs))) return []
  return items
    .filter((item) => !item.dismissed && (item.snoozedUntil === null || item.snoozedUntil <= nowMs))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Non-dismissed notifications currently snoozed until a future timestamp. */
export function selectSnoozedNotifications(
  items: readonly NotificationItem[],
  nowMs = Date.now(),
): NotificationItem[] {
  return items
    .filter((item) => !item.dismissed && item.snoozedUntil !== null && item.snoozedUntil > nowMs)
    .sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0))
}

export interface UpsertNotificationInput {
  sourceKey: string
  type: NotificationType
  title: string
  body: string
  createdAt?: number
  meta?: NotificationMeta
}

export interface NotificationStoreState {
  items: NotificationItem[]
  panelOpen: boolean
  upsert: (input: UpsertNotificationInput) => NotificationItem | null
  markRead: (id: string) => void
  markUnread: (id: string) => void
  toggleRead: (id: string) => void
  markAllRead: (nowMs?: number) => void
  snooze: (id: string, durationMs?: number, nowMs?: number) => void
  unsnooze: (id: string, nowMs?: number) => void
  wakeExpiredSnoozes: (nowMs?: number) => number
  dismiss: (id: string) => void
  dismissBySourceKey: (sourceKey: string) => void
  dismissAllVisible: (nowMs?: number) => void
  setPanelOpen: (open: boolean) => void
  togglePanel: () => void
  reset: () => void
}

let fallbackIdSeq = 0

function makeNotificationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `notif-${Date.now()}-${++fallbackIdSeq}`
}

function isValidType(value: unknown): value is NotificationType {
  return typeof value === 'string' && (NOTIFICATION_TYPES as readonly string[]).includes(value)
}

function sanitizeMeta(raw: unknown): NotificationMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const meta: NotificationMeta = {}
  if (typeof obj.subtitle === 'string' && obj.subtitle.trim()) meta.subtitle = obj.subtitle.trim().slice(0, 240)
  if (typeof obj.stage === 'string' && obj.stage.trim()) meta.stage = obj.stage.trim().slice(0, 40)
  if (typeof obj.reminderId === 'string' && obj.reminderId.trim()) meta.reminderId = obj.reminderId.trim().slice(0, 120)
  if (obj.reminderKind === 'reminder' || obj.reminderKind === 'timer' || obj.reminderKind === 'alarm') {
    meta.reminderKind = obj.reminderKind
  }
  if (typeof obj.updateVersion === 'string' && obj.updateVersion.trim()) {
    meta.updateVersion = obj.updateVersion.trim().slice(0, 64)
  }
  if (typeof obj.updateReady === 'boolean') meta.updateReady = obj.updateReady
  if (typeof obj.proactiveEntryId === 'string' && obj.proactiveEntryId.trim()) {
    meta.proactiveEntryId = obj.proactiveEntryId.trim().slice(0, 120)
  }
  return Object.keys(meta).length > 0 ? meta : undefined
}

function sanitizeStoredItems(raw: unknown): NotificationItem[] {
  if (!Array.isArray(raw)) return []
  const seenKeys = new Set<string>()
  const valid: NotificationItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    const sourceKey = typeof obj.sourceKey === 'string' ? obj.sourceKey.trim() : ''
    const title = typeof obj.title === 'string' ? obj.title.trim() : ''
    const body = typeof obj.body === 'string' ? obj.body.trim() : ''
    if (!id || !sourceKey || !title || !body || !isValidType(obj.type)) continue
    if (seenKeys.has(sourceKey)) continue
    const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : 0
    const snoozedUntil =
      typeof obj.snoozedUntil === 'number' && Number.isFinite(obj.snoozedUntil) && obj.snoozedUntil > 0
        ? obj.snoozedUntil
        : null
    seenKeys.add(sourceKey)
    valid.push({
      id,
      sourceKey,
      type: obj.type,
      title: title.slice(0, 160),
      body: body.slice(0, 600),
      createdAt,
      read: obj.read === true,
      snoozedUntil,
      dismissed: obj.dismissed === true,
      meta: sanitizeMeta(obj.meta),
    })
    if (valid.length >= NOTIFICATION_LIMIT) break
  }
  return valid
}

function loadStoredItems(): NotificationItem[] {
  try {
    const raw = globalThis.localStorage?.getItem?.(NOTIFICATIONS_STORAGE_KEY)
    if (!raw) return []
    return sanitizeStoredItems(JSON.parse(raw))
  } catch {
    return []
  }
}

function persistItems(items: NotificationItem[]): void {
  try {
    globalThis.localStorage?.setItem?.(NOTIFICATIONS_STORAGE_KEY, JSON.stringify(items))
  } catch {
    // localStorage may be unavailable in isolated unit tests
  }
}

function syncUpdateDeferral(item: NotificationItem, durationMs?: number): void {
  if (item.type !== 'update') return
  const version = item.meta?.updateVersion
  const { snapshot, deferUpdate } = useUpdateStore.getState()
  const activeVersion = snapshot.stagedVersion ?? snapshot.availableVersion
  if (snapshot.promptVisible && (!version || activeVersion === version)) {
    void deferUpdate(durationMs)
  }
}

export const useNotificationStore = create<NotificationStoreState>((set, get) => {
  const commit = (items: NotificationItem[]) => {
    const capped = items.slice(0, NOTIFICATION_LIMIT)
    persistItems(capped)
    set({ items: capped })
  }

  return {
    items: loadStoredItems(),
    panelOpen: false,

    upsert: (input) => {
      const sourceKey = typeof input.sourceKey === 'string' ? input.sourceKey.trim() : ''
      const title = typeof input.title === 'string' ? input.title.trim().slice(0, 160) : ''
      const body = typeof input.body === 'string' ? input.body.trim().slice(0, 600) : ''
      if (!sourceKey || !title || !body || !isValidType(input.type)) return null

      const at =
        typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
          ? input.createdAt
          : Date.now()
      const meta = sanitizeMeta(input.meta)
      const current = get().items
      const idx = current.findIndex((item) => item.sourceKey === sourceKey)

      if (idx >= 0) {
        const existing = current[idx]
        if (existing.dismissed) return null

        const stageUpgraded = Boolean(meta?.stage && meta.stage !== existing.meta?.stage)
        const updated: NotificationItem = {
          ...existing,
          title,
          body,
          meta: meta ?? existing.meta,
          ...(stageUpgraded
            ? {
                createdAt: at,
                read: false,
                snoozedUntil: null,
              }
            : {}),
        }

        if (
          updated.title === existing.title &&
          updated.body === existing.body &&
          updated.read === existing.read &&
          updated.snoozedUntil === existing.snoozedUntil &&
          updated.createdAt === existing.createdAt &&
          JSON.stringify(updated.meta) === JSON.stringify(existing.meta)
        ) {
          return existing
        }

        const next = [...current]
        next[idx] = updated
        commit(next)
        return updated
      }

      const created: NotificationItem = {
        id: makeNotificationId(),
        sourceKey,
        type: input.type,
        title,
        body,
        createdAt: at,
        read: false,
        snoozedUntil: null,
        dismissed: false,
        meta,
      }
      commit([created, ...current])
      return created
    },

    markRead: (id) => {
      const current = get().items
      if (!current.some((item) => item.id === id && !item.read)) return
      commit(current.map((item) => (item.id === id ? { ...item, read: true } : item)))
    },

    markUnread: (id) => {
      const current = get().items
      if (!current.some((item) => item.id === id && item.read)) return
      commit(current.map((item) => (item.id === id ? { ...item, read: false } : item)))
    },

    toggleRead: (id) => {
      const current = get().items
      if (!current.some((item) => item.id === id)) return
      commit(current.map((item) => (item.id === id ? { ...item, read: !item.read } : item)))
    },

    markAllRead: (nowMs = Date.now()) => {
      const settings = useSettingsStore.getState()
      const visibleIds = new Set(selectVisibleNotifications(get().items, settings, nowMs).map((i) => i.id))
      if (visibleIds.size === 0) return
      const current = get().items
      if (!current.some((item) => visibleIds.has(item.id) && !item.read)) return
      commit(current.map((item) => (visibleIds.has(item.id) ? { ...item, read: true } : item)))
    },

    snooze: (id, durationMs = DEFAULT_SNOOZE_MS, nowMs = Date.now()) => {
      const ms =
        typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
          ? Math.floor(durationMs)
          : DEFAULT_SNOOZE_MS
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      const current = get().items
      const target = current.find((item) => item.id === id && !item.dismissed)
      if (!target) return
      const until = now + ms
      commit(current.map((item) => (item.id === id ? { ...item, snoozedUntil: until } : item)))
      syncUpdateDeferral(target, ms)
    },

    unsnooze: (id, nowMs = Date.now()) => {
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      const current = get().items
      if (!current.some((item) => item.id === id && !item.dismissed && item.snoozedUntil !== null)) return
      commit(
        current.map((item) =>
          item.id === id ? { ...item, snoozedUntil: null, read: false, createdAt: now } : item,
        ),
      )
    },

    wakeExpiredSnoozes: (nowMs = Date.now()) => {
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      const current = get().items
      let woken = 0
      const next = current.map((item) => {
        if (!item.dismissed && item.snoozedUntil !== null && item.snoozedUntil <= now) {
          woken++
          return { ...item, snoozedUntil: null, read: false, createdAt: now }
        }
        return item
      })
      if (woken > 0) commit(next)
      return woken
    },

    dismiss: (id) => {
      const current = get().items
      const target = current.find((item) => item.id === id && !item.dismissed)
      if (!target) return
      commit(
        current.map((item) =>
          item.id === id ? { ...item, dismissed: true, snoozedUntil: null } : item,
        ),
      )
      syncUpdateDeferral(target)
    },

    dismissBySourceKey: (sourceKey) => {
      const current = get().items
      if (!current.some((item) => item.sourceKey === sourceKey && !item.dismissed)) return
      commit(
        current.map((item) =>
          item.sourceKey === sourceKey ? { ...item, dismissed: true, snoozedUntil: null } : item,
        ),
      )
    },

    dismissAllVisible: (nowMs = Date.now()) => {
      const settings = useSettingsStore.getState()
      const visible = selectVisibleNotifications(get().items, settings, nowMs)
      if (visible.length === 0) return
      const visibleIds = new Set(visible.map((i) => i.id))
      commit(
        get().items.map((item) =>
          visibleIds.has(item.id) ? { ...item, dismissed: true, snoozedUntil: null } : item,
        ),
      )
      for (const item of visible) syncUpdateDeferral(item)
    },

    setPanelOpen: (open) => set({ panelOpen: open }),
    togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),

    reset: () => {
      try {
        globalThis.localStorage?.removeItem?.(NOTIFICATIONS_STORAGE_KEY)
      } catch {
        // ignore in headless tests
      }
      set({ items: [], panelOpen: false })
    },
  }
})
