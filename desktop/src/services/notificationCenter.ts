import { reminderAlert, type DueReminder } from '../../../shared/reminderTypes'
import type { ProactiveLogEntry } from '../../../shared/proactiveTypes'
import { PROACTIVE_LOG_LIMIT } from '../../../shared/proactiveTypes'
import type { UpdateSnapshot } from '../../../shared/updateTypes'
import { useNotificationStore } from '../state/notificationStore'
import { useProactiveLogStore } from '../state/proactiveLogStore'
import { useUpdateStore } from '../state/updateStore'
import { isReminderAlertsActive, onDueReminder } from './reminderAlerts'

/**
 * Unified Notification Center event-source coordinator.
 *
 * Connects directly to Senti's four existing notification sources without
 * duplicating any scheduling, update checking, briefing synthesis, or window
 * dwell logic:
 *   1. Due reminders from `reminderAlerts.ts` (`onReminderDue` / `reminderTakeDue`)
 *   2. Update-available / update-ready snapshots from `useUpdateStore`
 *   3. Scheduled & on-demand daily-briefing entries from `useProactiveLogStore`
 *   4. Proactive nudges from `useProactiveLogStore`
 *
 * Also manages the single timer that wakes individually snoozed notifications
 * when their snooze window elapses (still subject to quiet-hours and focus-mode
 * suppression in `useNotificationStore`).
 */

const MAX_TIMEOUT_MS = 2_147_483_647

export interface ClassifiedProactiveEntry {
  type: 'daily-briefing' | 'proactive-nudge'
  title: string
  body: string
  subtitle?: string
}

export function classifyProactiveEntry(entry: ProactiveLogEntry): ClassifiedProactiveEntry | null {
  if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) return null
  const text = typeof entry.text === 'string' ? entry.text.trim() : ''
  const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
  if (!text) return null

  // Startup voice greetings and background memory-learning audit rows are not notifications.
  if (reason === 'Sentinel started') return null
  if (entry.memoryId || /^Learned from recent activity\b/i.test(reason)) return null

  if (/^(?:Scheduled|On-demand)\s+daily\s+briefing\b/i.test(reason) || /^Daily briefing:\s*/i.test(text)) {
    const cleanedBody = text.replace(/^Daily briefing:\s*/i, '').trim() || text
    return {
      type: 'daily-briefing',
      title: 'Daily briefing',
      body: cleanedBody,
      ...(reason ? { subtitle: reason } : {}),
    }
  }

  return {
    type: 'proactive-nudge',
    title: 'Proactive nudge',
    body: text,
    ...(reason ? { subtitle: reason } : {}),
  }
}

export function ingestDueReminder(due: DueReminder): void {
  if (!due || !due.reminder || typeof due.reminder.id !== 'string') return
  const { title, body } = reminderAlert(due)
  const createdAt = typeof due.firedAt === 'number' && Number.isFinite(due.firedAt) ? due.firedAt : Date.now()
  useNotificationStore.getState().upsert({
    sourceKey: `reminder:${due.reminder.id}:${due.reminder.dueAt}`,
    type: 'reminder',
    title,
    body,
    createdAt,
    meta: {
      reminderId: due.reminder.id,
      reminderKind: due.reminder.kind,
    },
  })
}

export function ingestUpdateSnapshot(snapshot: UpdateSnapshot, nowMs = Date.now()): void {
  if (!snapshot || typeof snapshot !== 'object') return
  const store = useNotificationStore.getState()

  const stagedVersion =
    typeof snapshot.stagedVersion === 'string' && snapshot.stagedVersion.trim()
      ? snapshot.stagedVersion.trim()
      : null
  const availableVersion =
    typeof snapshot.availableVersion === 'string' && snapshot.availableVersion.trim()
      ? snapshot.availableVersion.trim()
      : null

  // 1. Staged & verified installer ready to apply.
  if (stagedVersion && (snapshot.status === 'ready' || snapshot.stagedReady)) {
    const sourceKey = `update:${stagedVersion}`
    const existing = store.items.find((item) => item.sourceKey === sourceKey)
    const externallyDeferred =
      !snapshot.promptVisible &&
      snapshot.deferredVersion === stagedVersion &&
      snapshot.deferredUntil !== null &&
      snapshot.deferredUntil > nowMs

    if (externallyDeferred) {
      if (existing && !existing.dismissed && existing.snoozedUntil === null) {
        store.dismissBySourceKey(sourceKey)
      }
    } else {
      store.upsert({
        sourceKey,
        type: 'update',
        title: `Sentinel v${stagedVersion} is ready to install`,
        body: `Downloaded and verified (v${snapshot.currentVersion} → v${stagedVersion}). Restart to install, or snooze until later.`,
        createdAt: nowMs,
        meta: {
          stage: 'ready',
          updateVersion: stagedVersion,
          updateReady: true,
          subtitle: `v${snapshot.currentVersion} → v${stagedVersion}`,
        },
      })
    }
  }

  // 2. Update discovered or downloading (distinct from an already-staged version).
  if (
    (snapshot.status === 'available' || snapshot.status === 'downloading') &&
    availableVersion &&
    availableVersion !== stagedVersion
  ) {
    const sourceKey = `update:${availableVersion}`
    const externallyDeferred =
      snapshot.deferredVersion === availableVersion &&
      snapshot.deferredUntil !== null &&
      snapshot.deferredUntil > nowMs

    if (!externallyDeferred) {
      const pct = snapshot.progress?.percent
      const body =
        snapshot.status === 'downloading'
          ? typeof pct === 'number' && Number.isFinite(pct)
            ? `Downloading v${availableVersion} (${Math.round(pct)}%) in the background.`
            : `Downloading v${availableVersion} in the background.`
          : `A new release (v${snapshot.currentVersion} → v${availableVersion}) is available.`

      store.upsert({
        sourceKey,
        type: 'update',
        title: `Sentinel v${availableVersion} available`,
        body,
        createdAt: nowMs,
        meta: {
          stage: 'available',
          updateVersion: availableVersion,
          updateReady: false,
          subtitle: `v${snapshot.currentVersion} → v${availableVersion}`,
        },
      })
    }
  }

  // 3. Clean up notice once the installed version matches or no update remains pending.
  if ((snapshot.status === 'up-to-date' || snapshot.status === 'idle') && !stagedVersion && !availableVersion) {
    const currentKey = `update:${snapshot.currentVersion}`
    store.dismissBySourceKey(currentKey)
  }
}

export function syncProactiveEntries(
  entries: readonly ProactiveLogEntry[],
  previousEntries?: readonly ProactiveLogEntry[],
): void {
  const store = useNotificationStore.getState()

  if (previousEntries && entries.length < PROACTIVE_LOG_LIMIT) {
    const currentIds = new Set(entries.map((entry) => entry.id))
    for (const prev of previousEntries) {
      if (!currentIds.has(prev.id)) {
        store.dismissBySourceKey(`proactive:${prev.id}`)
      }
    }
  }

  // Ingest oldest-first so newest entries remain at the top of the store.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    const classified = classifyProactiveEntry(entry)
    if (!classified) continue
    store.upsert({
      sourceKey: `proactive:${entry.id}`,
      type: classified.type,
      title: classified.title,
      body: classified.body,
      createdAt: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now(),
      meta: {
        ...(classified.subtitle ? { subtitle: classified.subtitle } : {}),
        proactiveEntryId: entry.id,
      },
    })
  }
}

let activeStop: (() => void) | null = null
let snoozeTimer: ReturnType<typeof setTimeout> | null = null

function clearSnoozeTimer(): void {
  if (snoozeTimer !== null) {
    clearTimeout(snoozeTimer)
    snoozeTimer = null
  }
}

function scheduleNextSnoozeWake(): void {
  clearSnoozeTimer()
  const { items, wakeExpiredSnoozes } = useNotificationStore.getState()
  let earliest: number | null = null
  for (const item of items) {
    if (!item.dismissed && item.snoozedUntil !== null) {
      if (earliest === null || item.snoozedUntil < earliest) {
        earliest = item.snoozedUntil
      }
    }
  }
  if (earliest === null) return

  const now = Date.now()
  if (earliest <= now) {
    wakeExpiredSnoozes(now)
    return
  }

  const waitMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, earliest - now))
  snoozeTimer = setTimeout(() => {
    snoozeTimer = null
    useNotificationStore.getState().wakeExpiredSnoozes(Date.now())
    scheduleNextSnoozeWake()
  }, waitMs)
}

export function startNotificationCenter(): () => void {
  if (activeStop) return activeStop

  const offDue = onDueReminder(ingestDueReminder)

  // Fallback bridge listener only when `startReminderAlerts()` is not running
  // (e.g. in standalone notification center tests). When `startReminderAlerts()`
  // is active, it drains `reminderTakeDue` once and forwards via `onDueReminder`.
  const collectFallbackDue = async () => {
    if (isReminderAlertsActive()) return
    const take = globalThis.window?.senti?.reminderTakeDue
    if (typeof take !== 'function') return
    try {
      const due = await take()
      if (!Array.isArray(due)) return
      for (const item of due) ingestDueReminder(item)
    } catch {
      // ignore transient bridge errors
    }
  }
  const offBridgeDue = !isReminderAlertsActive()
    ? (globalThis.window?.senti?.onReminderDue?.(() => {
        if (!isReminderAlertsActive()) void collectFallbackDue()
      }) ?? null)
    : null

  ingestUpdateSnapshot(useUpdateStore.getState().snapshot)
  const offUpdate = useUpdateStore.subscribe((state, prev) => {
    if (state.snapshot !== prev.snapshot) {
      ingestUpdateSnapshot(state.snapshot)
    }
  })

  syncProactiveEntries(useProactiveLogStore.getState().entries)
  const offProactive = useProactiveLogStore.subscribe((state, prev) => {
    if (state.entries !== prev.entries) {
      syncProactiveEntries(state.entries, prev.entries)
    }
  })

  const offStore = useNotificationStore.subscribe((state, prev) => {
    if (state.items !== prev.items) {
      scheduleNextSnoozeWake()
    }
  })
  scheduleNextSnoozeWake()

  const stop = () => {
    if (activeStop !== stop) return
    activeStop = null
    clearSnoozeTimer()
    offDue()
    offBridgeDue?.()
    offUpdate()
    offProactive()
    offStore()
  }
  activeStop = stop
  return stop
}

export function stopNotificationCenter(): void {
  activeStop?.()
}
