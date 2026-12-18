import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_FOCUS, type FocusReason } from '../../shared/focusTypes'
import { NOTIFICATION_TYPES, type NotificationType } from '../../shared/notificationTypes'
import type { DueReminder } from '../../shared/reminderTypes'
import { createInitialUpdateSnapshot } from '../../shared/updateTypes'
import {
  classifyProactiveEntry,
  ingestDueReminder,
  ingestUpdateSnapshot,
  startNotificationCenter,
  stopNotificationCenter,
} from '../src/services/notificationCenter'
import { startReminderAlerts, stopReminderAlerts } from '../src/services/reminderAlerts'
import { startProactive, stopProactive } from '../src/services/proactive'
import {
  isNotificationSuppressed,
  notificationSuppressionReasons,
  selectHeldNotifications,
  selectSnoozedNotifications,
  selectUnreadCount,
  selectVisibleNotifications,
  useNotificationStore,
} from '../src/state/notificationStore'
import { useProactiveLogStore } from '../src/state/proactiveLogStore'
import { DEFAULT_DAILY_BRIEFING, DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useUpdateStore } from '../src/state/updateStore'
import { useWakeStore } from '../src/state/wakeStore'

const proactiveMocks = vi.hoisted(() => ({
  askSenti: vi.fn().mockResolvedValue({ text: 'Want me to look up a hint for this level?', audio: null, action: null }),
  getSystemSnapshot: vi.fn().mockResolvedValue(null),
  reflect: vi.fn().mockResolvedValue([]),
}))

vi.mock('../src/services/assistantService', () => ({ askSenti: proactiveMocks.askSenti }))
vi.mock('../src/services/systemInfo', () => ({
  getSystemSnapshot: proactiveMocks.getSystemSnapshot,
  describeSystem: vi.fn(),
}))
vi.mock('../src/services/reflection', () => ({ reflect: proactiveMocks.reflect }))
vi.mock('../src/services/greetingService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/greetingService')>()),
  deviceLang: () => 'en-US',
  say: vi.fn().mockResolvedValue(undefined),
}))

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const local = (hour: number, minute: number, second = 0) =>
  new Date(2026, 0, 15, hour, minute, second)

describe('Unified Notification Center — event sources, suppression consistency, snooze & dismiss', () => {
  let duePing: (() => void) | null = null
  let dueBatch: DueReminder[] = []
  const storage = new Map<string, string>()

  const bridge = {
    onReminderDue: vi.fn((cb: () => void) => {
      duePing = cb
      return () => {
        if (duePing === cb) duePing = null
      }
    }),
    reminderTakeDue: vi.fn(async () => {
      const taken = [...dueBatch]
      dueBatch = []
      return taken
    }),
    updateDefer: vi.fn(async (durationMs?: number) => {
      const cur = useUpdateStore.getState().snapshot
      const version = cur.stagedVersion ?? cur.availableVersion
      return {
        ...cur,
        promptVisible: false,
        deferredVersion: version,
        deferredUntil: Date.now() + (durationMs ?? 24 * HOUR),
      }
    }),
    hudShow: vi.fn(),
    hudShowProactive: vi.fn(() => true),
    notifyProactive: vi.fn(() => true),
    activeWindow: vi.fn(async () => ({ title: 'Practice puzzle', process: 'game' })),
    activityRecord: vi.fn(),
    reminderList: vi.fn(async () => [
      {
        id: 'briefing-rem',
        kind: 'reminder' as const,
        text: 'ship release notes',
        dueAt: local(16, 0).getTime(),
        createdAt: local(8, 0).getTime(),
      },
    ]),
    hudHide: vi.fn(),
  }

  /** Emit one event through the real existing event source for the requested notification type. */
  async function emitFromSource(type: NotificationType, suffix = '1'): Promise<void> {
    const now = Date.now()
    if (type === 'reminder') {
      dueBatch.push({
        reminder: {
          id: `rem-${suffix}`,
          kind: 'reminder',
          text: `call Priya ${suffix}`,
          dueAt: now,
          createdAt: now - 10 * MINUTE,
        },
        firedAt: now,
        lateMs: 0,
        speak: false,
      })
      duePing?.()
      await Promise.resolve()
      await Promise.resolve()
      return
    }

    if (type === 'update') {
      useUpdateStore.getState().setSnapshot({
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'ready',
        availableVersion: `0.3.${suffix}`,
        stagedVersion: `0.3.${suffix}`,
        stagedReady: true,
        promptVisible: true,
      })
      return
    }

    if (type === 'daily-briefing') {
      useProactiveLogStore
        .getState()
        .record(
          `Daily briefing: 1 reminder due at 3:00 PM (${suffix}).`,
          'Scheduled daily briefing (09:00).',
        )
      return
    }

    useProactiveLogStore
      .getState()
      .record(
        `Looks like you have been debugging puzzle ${suffix} for a while — want a hand?`,
        'Time spent in or returning to the same window suggested you might be stuck.',
      )
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(local(10, 0))
    vi.clearAllMocks()
    duePing = null
    dueBatch = []
    storage.clear()

    const mockLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    }
    vi.stubGlobal('localStorage', mockLocalStorage)
    vi.stubGlobal('window', {
      senti: bridge,
      localStorage: mockLocalStorage,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    })

    useSettingsStore.setState({
      setupCompleted: true,
      permissionsReviewed: true,
      permissions: { ...DEFAULT_PERMISSIONS, proactive: true },
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
      dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
      focusMode: NO_FOCUS,
    })
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: false })
    useUpdateStore.getState().setSnapshot(createInitialUpdateSnapshot('0.2.0'))
    useProactiveLogStore.setState({ entries: [] })
    useNotificationStore.getState().reset()
  })

  afterEach(() => {
    stopProactive()
    stopNotificationCenter()
    stopReminderAlerts()
    useNotificationStore.getState().reset()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('aggregating existing event sources without duplicating logic', () => {
    it('aggregates reminders due, update notices, daily briefings, and proactive nudges into one unread list', async () => {
      startReminderAlerts()
      startNotificationCenter()

      await emitFromSource('reminder', 'alpha')
      vi.advanceTimersByTime(1_000)
      await emitFromSource('update', '1')
      vi.advanceTimersByTime(1_000)
      await emitFromSource('daily-briefing', 'morning')
      vi.advanceTimersByTime(1_000)
      await emitFromSource('proactive-nudge', 'ide')

      const visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible).toHaveLength(4)
      expect(visible.map((item) => item.type)).toEqual([
        'proactive-nudge',
        'daily-briefing',
        'update',
        'reminder',
      ])
      expect(visible.every((item) => item.read === false)).toBe(true)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(4)

      const byType = Object.fromEntries(visible.map((item) => [item.type, item]))
      expect(byType.reminder).toMatchObject({
        title: 'Reminder',
        body: 'Call Priya alpha.',
      })
      expect(byType.update).toMatchObject({
        title: 'Sentinel v0.3.1 is ready to install',
        meta: { updateVersion: '0.3.1', updateReady: true },
      })
      expect(byType['daily-briefing']).toMatchObject({
        title: 'Daily briefing',
        body: '1 reminder due at 3:00 PM (morning).',
      })
      expect(byType['proactive-nudge']).toMatchObject({
        title: 'Proactive nudge',
        body: 'Looks like you have been debugging puzzle ide for a while — want a hand?',
      })

      // `startReminderAlerts` drained `reminderTakeDue` once and forwarded; no duplicate bridge drain.
      expect(bridge.reminderTakeDue).toHaveBeenCalledTimes(1)
    })

    it('captures live scheduled daily briefings and window-dwell proactive nudges directly from startProactive()', async () => {
      useSettingsStore.getState().setDailyBriefing({ enabled: true, time: '10:00' })
      startNotificationCenter()
      startProactive()

      // Scheduled 10:00 daily briefing runs immediately via `proactive.ts`.
      await vi.advanceTimersByTimeAsync(0)
      let visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible).toHaveLength(1)
      expect(visible[0]).toMatchObject({
        type: 'daily-briefing',
        title: 'Daily briefing',
      })
      expect(visible[0].body).toContain('ship release notes')

      // Advance past proactive cooldown, switch to a new window, and tick so `proactive.ts` emits a nudge.
      await vi.advanceTimersByTimeAsync(14 * MINUTE)
      bridge.activeWindow.mockResolvedValue({ title: 'Tax spreadsheet', process: 'excel' })
      await vi.advanceTimersByTimeAsync(30_000)
      visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible.map((i) => i.type)).toEqual(['proactive-nudge', 'daily-briefing'])
      expect(visible[0].body).toBe('Want me to look up a hint for this level?')
    })

    it('upgrades an update notice in place from available/downloading to ready without creating duplicates', () => {
      startNotificationCenter()

      useUpdateStore.getState().setSnapshot({
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'available',
        availableVersion: '0.4.0',
      })
      let visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible).toHaveLength(1)
      expect(visible[0]).toMatchObject({
        type: 'update',
        title: 'Sentinel v0.4.0 available',
        read: false,
        meta: { updateVersion: '0.4.0', updateReady: false },
      })

      // Mark read while downloading; progress ticks must not reset `read` or duplicate the row.
      useNotificationStore.getState().markRead(visible[0].id)
      useUpdateStore.getState().setSnapshot({
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'downloading',
        availableVersion: '0.4.0',
        progress: { bytesReceived: 50, totalBytes: 100, percent: 50 },
      })
      visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible).toHaveLength(1)
      expect(visible[0].read).toBe(true)
      expect(visible[0].body).toContain('Downloading v0.4.0 (50%)')

      // Once downloaded & verified, upgrades stage to ready and marks unread so user sees it is installable.
      useUpdateStore.getState().setSnapshot({
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'ready',
        availableVersion: '0.4.0',
        stagedVersion: '0.4.0',
        stagedReady: true,
        promptVisible: true,
      })
      visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible).toHaveLength(1)
      expect(visible[0]).toMatchObject({
        title: 'Sentinel v0.4.0 is ready to install',
        read: false,
        meta: { updateVersion: '0.4.0', updateReady: true },
      })
    })

    it('ignores startup greetings and learned-memory audit rows, and dismisses forgotten proactive entries', () => {
      expect(
        classifyProactiveEntry({
          id: 'g1',
          at: Date.now(),
          text: 'Good morning!',
          reason: 'Sentinel started',
        }),
      ).toBeNull()
      expect(
        classifyProactiveEntry({
          id: 'm1',
          at: Date.now(),
          text: 'Prefers dark mode',
          reason: 'Learned from recent activity',
          memoryId: 'mem-1',
        }),
      ).toBeNull()

      startNotificationCenter()
      useProactiveLogStore.getState().record('Good morning!', 'Sentinel started')
      useProactiveLogStore.getState().record('Prefers Rust', 'Learned from recent activity', 'mem-2')
      useProactiveLogStore.getState().record('Daily briefing: Low disk space on C: (8 GB free).', 'Scheduled daily briefing (09:00).')
      useProactiveLogStore.getState().record('Need help with that build error?', 'You switched to a new window.')

      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toHaveLength(2)

      // Removing an entry from the proactive log removes its notification too.
      const briefingEntry = useProactiveLogStore
        .getState()
        .entries.find((e) => e.reason.startsWith('Scheduled daily briefing'))!
      useProactiveLogStore.getState().dismiss(briefingEntry.id)
      const remaining = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(remaining).toHaveLength(1)
      expect(remaining[0].type).toBe('proactive-nudge')
    })

    it('formats missed reminders, timers, and alarms via shared reminderAlert rules', () => {
      const now = Date.now()
      ingestDueReminder({
        reminder: {
          id: 'timer-1',
          kind: 'timer',
          text: 'pasta',
          dueAt: now,
          createdAt: now - 10 * MINUTE,
          durationMs: 10 * MINUTE,
        },
        firedAt: now,
        lateMs: 0,
        speak: false,
      })
      ingestDueReminder({
        reminder: {
          id: 'missed-1',
          kind: 'reminder',
          text: 'submit tax form',
          dueAt: now - 2 * HOUR,
          createdAt: now - 4 * HOUR,
        },
        firedAt: now + 1,
        lateMs: 2 * HOUR,
        speak: false,
      })

      const visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible.map((i) => i.title)).toEqual(['Missed reminder', 'Timer done'])
      expect(visible[0].body).toContain('Submit tax form')
      expect(visible[1].body).toBe('Your pasta timer is done.')
    })
  })

  describe('quiet-hours and focus-mode suppression consistency across all notification types', () => {
    const focusCases: ReadonlyArray<{ label: string; reason: FocusReason | null; app: string | null; pending?: boolean }> = [
      { label: 'fullscreen app', reason: 'fullscreen', app: 'portal2' },
      { label: 'video call', reason: 'call', app: 'zoom' },
      { label: 'presentation', reason: 'presentation', app: 'powerpnt' },
      { label: 'deep work', reason: 'deep-work', app: 'code' },
      { label: 'pending initial focus probe', reason: null, app: null, pending: true },
    ]

    it.each([
      { name: 'daytime window', now: local(12, 30), end: local(13, 0), startStr: '12:00', endStr: '13:00' },
      { name: 'overnight window', now: local(23, 15), end: new Date(2026, 0, 16, 7, 0, 0), startStr: '22:00', endStr: '07:00' },
      { name: 'all-day schedule', now: local(15, 0), end: null, startStr: '09:00', endStr: '09:00' },
    ])('suppresses every notification type identically during $name quiet hours and surfaces when quiet hours end', async ({ now, end, startStr, endStr }) => {
      vi.setSystemTime(now)
      useSettingsStore.getState().setQuietHours({ enabled: true, start: startStr, end: endStr })
      startReminderAlerts()
      startNotificationCenter()

      for (const type of NOTIFICATION_TYPES) {
        await emitFromSource(type, 'qh')
      }

      const state = useNotificationStore.getState()
      expect(isNotificationSuppressed()).toBe(true)
      expect(notificationSuppressionReasons().map((r) => r.kind)).toContain('quiet')
      // Zero notifications of ANY type may surface while quiet hours are active.
      expect(selectVisibleNotifications(state.items)).toEqual([])
      expect(selectUnreadCount(state.items)).toBe(0)
      // Every single type is held safely rather than dropped.
      const held = selectHeldNotifications(state.items)
      expect(held).toHaveLength(4)
      expect(new Set(held.map((i) => i.type))).toEqual(new Set(NOTIFICATION_TYPES))

      if (end) {
        vi.setSystemTime(end)
        expect(isNotificationSuppressed()).toBe(false)
        const surfaced = selectVisibleNotifications(useNotificationStore.getState().items)
        expect(surfaced).toHaveLength(4)
        expect(new Set(surfaced.map((i) => i.type))).toEqual(new Set(NOTIFICATION_TYPES))
        expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(4)
      }
    })

    it.each(focusCases)('suppresses every notification type identically during focus mode ($label) and surfaces when cleared', async ({ reason, app, pending }) => {
      useSettingsStore.setState({
        focusMode: { reason, app, since: reason ? Date.now() : 0, ...(pending ? { pending: true } : {}) },
      })
      startReminderAlerts()
      startNotificationCenter()

      for (const type of NOTIFICATION_TYPES) {
        await emitFromSource(type, 'focus')
      }

      const items = useNotificationStore.getState().items
      expect(isNotificationSuppressed()).toBe(true)
      expect(notificationSuppressionReasons().map((r) => r.kind)).toContain('focus')
      expect(selectVisibleNotifications(items)).toEqual([])
      expect(selectUnreadCount(items)).toBe(0)
      expect(new Set(selectHeldNotifications(items).map((i) => i.type))).toEqual(
        new Set(NOTIFICATION_TYPES),
      )

      // Once focus mode settles/clears, all four types surface immediately as unread.
      useSettingsStore.getState().setFocusMode(NO_FOCUS)
      expect(isNotificationSuppressed()).toBe(false)
      const surfaced = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(surfaced).toHaveLength(4)
      expect(new Set(surfaced.map((i) => i.type))).toEqual(new Set(NOTIFICATION_TYPES))
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(4)
    })

    it('suppresses already-visible notifications of all four types when quiet hours or focus mode begins, and layers both gates', async () => {
      startReminderAlerts()
      startNotificationCenter()

      for (const type of NOTIFICATION_TYPES) {
        await emitFromSource(type, 'layered')
      }
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toHaveLength(4)

      // Enter both quiet hours AND a Zoom call.
      useSettingsStore.getState().setQuietHours({ enabled: true, start: '10:00', end: '11:00' })
      useSettingsStore.setState({ focusMode: { reason: 'call', app: 'zoom', since: Date.now() } })
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])
      expect(notificationSuppressionReasons().map((r) => r.kind)).toEqual(['quiet', 'focus'])

      // Quiet hours end at 11:00, but the Zoom call is still running -> all 4 stay suppressed.
      vi.setSystemTime(local(11, 5))
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])

      // Re-enter quiet hours, end Zoom call -> quiet hours alone still holds all 4.
      useSettingsStore.getState().setQuietHours({ enabled: true, start: '11:00', end: '12:00' })
      useSettingsStore.getState().setFocusMode(NO_FOCUS)
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])

      // Once quiet hours also end at 12:00, all 4 surface again.
      vi.setSystemTime(local(12, 0))
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toHaveLength(4)
    })
  })

  describe('individual snooze, dismiss, and read/unread behavior', () => {
    it('snoozes a single notification without affecting others, then resurfaces it unread when the snooze expires', async () => {
      startReminderAlerts()
      startNotificationCenter()

      for (const type of NOTIFICATION_TYPES) {
        await emitFromSource(type, 'snz')
        vi.advanceTimersByTime(100)
      }

      const initial = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(initial).toHaveLength(4)
      const reminderItem = initial.find((i) => i.type === 'reminder')!

      // Mark read first, then snooze for 15 minutes.
      useNotificationStore.getState().markRead(reminderItem.id)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(3)

      useNotificationStore.getState().snooze(reminderItem.id, 15 * MINUTE)

      // Only the snoozed reminder disappears from visible; the other 3 types remain visible.
      const duringSnooze = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(duringSnooze).toHaveLength(3)
      expect(duringSnooze.map((i) => i.type)).not.toContain('reminder')
      expect(selectSnoozedNotifications(useNotificationStore.getState().items)).toMatchObject([
        { id: reminderItem.id, type: 'reminder' },
      ])

      // 1 ms before expiry: still snoozed.
      await vi.advanceTimersByTimeAsync(15 * MINUTE - 1)
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toHaveLength(3)

      // At expiry: wakes automatically at the top of the list and is marked unread again.
      await vi.advanceTimersByTimeAsync(1)
      const afterWake = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(afterWake).toHaveLength(4)
      expect(afterWake[0]).toMatchObject({
        id: reminderItem.id,
        type: 'reminder',
        read: false,
        snoozedUntil: null,
      })
      expect(selectSnoozedNotifications(useNotificationStore.getState().items)).toEqual([])
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(4)
    })

    it.each(NOTIFICATION_TYPES)(
      'holds a snoozed %s notification whose timer expires during quiet hours or focus mode until suppression ends',
      async (type) => {
        startReminderAlerts()
        startNotificationCenter()

        await emitFromSource(type, 'wake-suppressed')
        const [item] = selectVisibleNotifications(useNotificationStore.getState().items)
        expect(item.type).toBe(type)

        useNotificationStore.getState().markRead(item.id)
        useNotificationStore.getState().snooze(item.id, 10 * MINUTE)
        expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])

        // Enter focus mode before the 10-minute snooze elapses.
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        useSettingsStore.setState({ focusMode: { reason: 'presentation', app: 'powerpnt', since: Date.now() } })

        // Snooze expires during the presentation -> must NOT surface while suppressed!
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        expect(selectSnoozedNotifications(useNotificationStore.getState().items)).toEqual([])
        expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])
        expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0)
        expect(selectHeldNotifications(useNotificationStore.getState().items)).toMatchObject([
          { id: item.id, type, read: false },
        ])

        // Presentation ends, but quiet hours are active -> still suppressed!
        useSettingsStore.getState().setQuietHours({ enabled: true, start: '10:00', end: '11:00' })
        useSettingsStore.getState().setFocusMode(NO_FOCUS)
        expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])

        // Quiet hours end -> immediately surfaces as unread.
        vi.setSystemTime(local(11, 0))
        const surfaced = selectVisibleNotifications(useNotificationStore.getState().items)
        expect(surfaced).toMatchObject([{ id: item.id, type, read: false }])
      },
    )

    it('dismisses individual notifications permanently without affecting siblings or snoozed items, and syncs update deferral', async () => {
      startReminderAlerts()
      startNotificationCenter()

      for (const type of NOTIFICATION_TYPES) {
        await emitFromSource(type, 'dis')
      }

      const all = selectVisibleNotifications(useNotificationStore.getState().items)
      const updateItem = all.find((i) => i.type === 'update')!
      const nudgeItem = all.find((i) => i.type === 'proactive-nudge')!
      const briefingItem = all.find((i) => i.type === 'daily-briefing')!

      // Snooze the daily briefing, then dismiss the update individually.
      useNotificationStore.getState().snooze(briefingItem.id, 30 * MINUTE)
      useNotificationStore.getState().dismiss(updateItem.id)

      expect(bridge.updateDefer).toHaveBeenCalledOnce()
      let visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible.map((i) => i.type).sort()).toEqual(['proactive-nudge', 'reminder'])

      // Re-pushing the same update version snapshot does not resurrect a dismissed update notice.
      ingestUpdateSnapshot(useUpdateStore.getState().snapshot)
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toHaveLength(2)

      // Dismissing a snoozed item cancels its wakeup so it never resurfaces later.
      useNotificationStore.getState().dismiss(briefingItem.id)
      await vi.advanceTimersByTimeAsync(60 * MINUTE)
      visible = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(visible.map((i) => i.id)).not.toContain(briefingItem.id)

      // `dismissAllVisible` clears active items while leaving any newly snoozed item untouched.
      const reminderItem = visible.find((i) => i.type === 'reminder')!
      useNotificationStore.getState().snooze(reminderItem.id, 20 * MINUTE)
      useNotificationStore.getState().dismissAllVisible()
      expect(selectVisibleNotifications(useNotificationStore.getState().items)).toEqual([])
      expect(selectSnoozedNotifications(useNotificationStore.getState().items)).toMatchObject([
        { id: reminderItem.id },
      ])
      expect(
        useNotificationStore.getState().items.find((i) => i.id === nudgeItem.id)?.dismissed,
      ).toBe(true)
    })

    it('tracks individual and bulk read/unread state accurately without marking held items read while suppressed', async () => {
      startReminderAlerts()
      startNotificationCenter()

      await emitFromSource('reminder', 'r1')
      await emitFromSource('daily-briefing', 'b1')
      await emitFromSource('proactive-nudge', 'p1')

      const [first, second, third] = selectVisibleNotifications(useNotificationStore.getState().items)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(3)

      useNotificationStore.getState().markRead(first.id)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(2)

      useNotificationStore.getState().toggleRead(first.id)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(3)

      useNotificationStore.getState().toggleRead(second.id)
      expect(
        useNotificationStore.getState().items.find((i) => i.id === second.id)?.read,
      ).toBe(true)

      // While suppressed, `markAllRead` will not silently mark held notifications as read.
      useSettingsStore.setState({ focusMode: { reason: 'call', app: 'zoom', since: Date.now() } })
      useNotificationStore.getState().markAllRead()
      useSettingsStore.getState().setFocusMode(NO_FOCUS)
      expect(
        useNotificationStore.getState().items.find((i) => i.id === third.id)?.read,
      ).toBe(false)

      // Outside suppression, `markAllRead` marks every visible notification read.
      useNotificationStore.getState().markAllRead()
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0)
      expect(
        selectVisibleNotifications(useNotificationStore.getState().items).every((i) => i.read),
      ).toBe(true)

      useNotificationStore.getState().markUnread(third.id)
      expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(1)
    })
  })
})
