import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitialUpdateSnapshot, type UpdateSnapshot } from '../../../../shared/updateTypes'
import type { Reminder } from '../../../../shared/reminderTypes'
import ProactiveControls from '../../components/common/ProactiveControls'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useReminderStore } from '../../state/reminderStore'
import { useScreenContextStore, type ScreenContext } from '../../state/screenContextStore'
import {
  DEFAULT_DAILY_BRIEFING,
  DEFAULT_PERMISSIONS,
  loadDailyBriefing,
  localDateKey,
  useSettingsStore,
} from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'
import { useUpdateStore } from '../../state/updateStore'
import { useWakeStore } from '../../state/wakeStore'
import {
  buildDailyBriefingSummary,
  isDailyBriefingQuery,
  LOW_DISK_FREE_GB,
  MAX_BRIEFING_CHARS,
  MAX_NOTIFICATION_CHARS,
  RECENT_SCREEN_CONTEXT_MS,
} from '../dailyBriefing'
import { runAction, runRemoteAction } from '../actions'
import { answerLocalCommand } from '../localCommands'
import { startProactive, stopProactive } from '../proactive'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'

const m = vi.hoisted(() => ({
  ask: vi.fn(),
  say: vi.fn(),
  snapshot: vi.fn(),
  reflect: vi.fn(),
  engage: vi.fn(),
}))

vi.mock('../assistantService', () => ({ askSenti: m.ask }))
vi.mock('../systemInfo', () => ({ getSystemSnapshot: m.snapshot, describeSystem: vi.fn() }))
vi.mock('../greetingService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../greetingService')>()),
  deviceLang: () => 'en-US',
  say: m.say,
}))
vi.mock('../reflection', () => ({ reflect: m.reflect }))
vi.mock('../../state/wakeStore', async () => {
  const { create } = await import('zustand')
  return {
    useWakeStore: create(() => ({
      state: 'listening',
      talking: false,
      hidden: false,
      detail: '',
      engage: m.engage,
    })),
  }
})

const local = (hour: number, minute: number, second = 0, day = 15) =>
  new Date(2026, 0, day, hour, minute, second)

const healthySnapshot = () => ({
  os: 'Windows 11',
  cpu: 'Ryzen 7',
  cores: 16,
  ramTotalGB: 32,
  ramUsedGB: 14,
  ramUsedPct: 44,
  uptimeHours: 6,
  disks: [{ drive: 'C:', totalGB: 512, freeGB: 180, usedPct: 65 }],
})

const upToDateSnapshot = (): UpdateSnapshot => ({
  ...createInitialUpdateSnapshot('0.2.0'),
  status: 'up-to-date',
})

const makeReminder = (overrides: Partial<Reminder> = {}): Reminder => ({
  id: 'rem-1',
  kind: 'reminder',
  text: 'call Priya',
  dueAt: local(15, 0).getTime(),
  createdAt: local(8, 0).getTime(),
  ...overrides,
})

const makeScreenObs = (overrides: Partial<ScreenContext> = {}): ScreenContext => ({
  ts: local(8, 50).getTime(),
  summary: 'Fixing failing auth tests in VS Code.',
  apps: ['VS Code'],
  activity: 'coding',
  label: 'Coding in VS Code',
  fresh: true,
  ...overrides,
})

const bridge = {
  activeWindow: vi.fn(),
  activityRecord: vi.fn(),
  hudShowProactive: vi.fn(),
  hudHide: vi.fn(),
  notifyProactive: vi.fn(),
  reminderList: vi.fn(),
  systemInfo: vi.fn(),
  updateGetState: vi.fn(),
}

const settings = useSettingsStore.getState
const logEntries = () => useProactiveLogStore.getState().entries

function expectNoBriefing() {
  expect(bridge.notifyProactive).not.toHaveBeenCalled()
  expect(bridge.hudShowProactive).not.toHaveBeenCalled()
  expect(m.say).not.toHaveBeenCalled()
  expect(useWakeStore.setState).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'speaking' }))
  expect(logEntries()).toEqual([])
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(local(8, 55))
  vi.clearAllMocks()

  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  vi.stubGlobal('window', {
    senti: bridge,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  })

  useProactiveLogStore.setState({ entries: [] })
  useReminderStore.setState({ pending: [], loaded: true })
  useUpdateStore.setState({ snapshot: upToDateSnapshot() })
  useScreenContextStore.getState().reset()
  useUiStore.setState({ settingsOpen: false })
  useSettingsStore.setState({
    permissions: { ...DEFAULT_PERMISSIONS, proactive: true, seeScreen: true, watchScreen: false },
    quietHours: { enabled: false, start: '22:00', end: '07:00' },
    proactivePolicySaveFailed: false,
    dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
  })

  // Keep foreground window idle ("explorer") so window-focus banter never muddies briefing assertions.
  bridge.activeWindow.mockResolvedValue({ title: '', process: 'explorer' })
  bridge.hudShowProactive.mockReturnValue(true)
  bridge.notifyProactive.mockReturnValue(true)
  bridge.reminderList.mockResolvedValue([])
  bridge.systemInfo.mockResolvedValue(healthySnapshot())
  bridge.updateGetState.mockResolvedValue(upToDateSnapshot())

  m.say.mockResolvedValue(undefined)
  m.reflect.mockResolvedValue([])
  m.snapshot.mockResolvedValue(null)
  useWakeStore.setState({ state: 'listening', talking: false, hidden: false, detail: '' })
  vi.spyOn(useWakeStore, 'setState')
})

afterEach(() => {
  stopProactive()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('daily briefing — off by default and gated on both toggles', () => {
  it('is disabled by default on a fresh settings store', () => {
    expect(DEFAULT_DAILY_BRIEFING).toEqual({
      enabled: false,
      time: '09:00',
      skippedDate: null,
      lastRunDate: null,
      lastDeliveredDate: null,
    })
    expect(settings().dailyBriefing.enabled).toBe(false)
  })

  it('never fires and reads nothing when the daily briefing toggle is off, even with proactive mode on', async () => {
    bridge.reminderList.mockResolvedValue([makeReminder()])
    bridge.systemInfo.mockResolvedValue({
      ...healthySnapshot(),
      disks: [{ drive: 'C:', totalGB: 512, freeGB: 5.2, usedPct: 99 }],
    })
    bridge.updateGetState.mockResolvedValue({
      ...upToDateSnapshot(),
      status: 'ready',
      stagedReady: true,
      stagedVersion: '0.3.0',
    })

    expect(settings().permissions.proactive).toBe(true)
    expect(settings().dailyBriefing.enabled).toBe(false)

    startProactive()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)

    expect(bridge.reminderList).not.toHaveBeenCalled()
    expect(bridge.systemInfo).not.toHaveBeenCalled()
    expect(bridge.updateGetState).not.toHaveBeenCalled()
    expectNoBriefing()
  })

  it('never fires and reads nothing when proactive mode is off, even with the daily briefing toggle on', async () => {
    bridge.reminderList.mockResolvedValue([makeReminder()])
    settings().setPermissions({ proactive: false })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)

    expect(bridge.reminderList).not.toHaveBeenCalled()
    expect(bridge.systemInfo).not.toHaveBeenCalled()
    expect(bridge.updateGetState).not.toHaveBeenCalled()
    expectNoBriefing()
  })

  it.each(['proactive', 'briefing'] as const)(
    'drops an in-flight briefing gather when %s is switched off before delivery',
    async (which) => {
      let resolveReminders!: (items: Reminder[]) => void
      bridge.reminderList.mockReturnValueOnce(
        new Promise<Reminder[]>((resolve) => {
          resolveReminders = resolve
        }),
      )
      settings().setDailyBriefing({ enabled: true, time: '09:00' })

      startProactive()
      await vi.advanceTimersByTimeAsync(5 * 60_000) // 09:00
      expect(bridge.reminderList).toHaveBeenCalledOnce()

      if (which === 'proactive') {
        settings().setPermissions({ proactive: false })
      } else {
        settings().setDailyBriefing({ enabled: false })
      }

      resolveReminders([makeReminder()])
      await vi.advanceTimersByTimeAsync(0)
      expectNoBriefing()
    },
  )
})

describe('daily briefing — silent skip when nothing is worth reporting', () => {
  it('skips silently without an empty or filler briefing when everything is clear', async () => {
    // Also seed a past reminder, a large drive at 91% with 180 GB free, and
    // idle/stale screen observations to prove none of them trigger filler.
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS, proactive: true, seeScreen: true, watchScreen: true },
    })
    bridge.reminderList.mockResolvedValue([
      makeReminder({ id: 'past', dueAt: local(8, 0).getTime() }),
    ])
    bridge.systemInfo.mockResolvedValue({
      ...healthySnapshot(),
      disks: [{ drive: 'C:', totalGB: 2000, freeGB: 180, usedPct: 91 }],
    })
    bridge.updateGetState.mockResolvedValue(upToDateSnapshot())
    useScreenContextStore.setState({
      watching: true,
      history: [
        makeScreenObs({ activity: 'idle', summary: 'Empty desktop wallpaper', label: 'Idle' }),
        makeScreenObs({
          ts: local(8, 55).getTime() - RECENT_SCREEN_CONTEXT_MS - 60_000,
          summary: 'Stale observation from yesterday',
        }),
      ],
      current: makeScreenObs({ activity: 'idle', summary: 'Idle', label: 'Idle' }),
    })

    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()

    await vi.advanceTimersByTimeAsync(5 * 60_000) // 09:00
    expect(bridge.reminderList).toHaveBeenCalledOnce()
    expect(bridge.systemInfo).toHaveBeenCalledOnce()
    expect(bridge.updateGetState).toHaveBeenCalledOnce()
    expectNoBriefing()

    // Evaluated once for today, not delivered, and must not keep re-polling every minute.
    const today = localDateKey(local(9, 0))
    expect(settings().dailyBriefing.lastRunDate).toBe(today)
    expect(settings().dailyBriefing.lastDeliveredDate).toBeNull()

    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
    expect(bridge.reminderList).toHaveBeenCalledOnce()
    expectNoBriefing()

    // Next morning at 09:00 when something becomes worth reporting, it runs normally.
    bridge.reminderList.mockResolvedValue([
      makeReminder({ id: 'next-day', text: 'submit report', dueAt: local(14, 0, 0, 16).getTime() }),
    ])
    await vi.advanceTimersByTimeAsync(21 * 60 * 60_000) // 09:00 on day 16
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
  })

  it('pure builder returns null when all sources have nothing notable', () => {
    expect(
      buildDailyBriefingSummary({
        now: local(9, 0).getTime(),
        reminders: [],
        disks: [{ drive: 'C:', totalGB: 512, freeGB: LOW_DISK_FREE_GB + 10, usedPct: 70 }],
        update: upToDateSnapshot(),
        screenContextEnabled: false,
        screenObservations: [makeScreenObs()],
      }),
    ).toBeNull()
  })
})

describe('daily briefing — quiet hours suppress it like any other proactive action', () => {
  it('does zero work during daytime quiet hours and resumes at the exact end on the same day', async () => {
    vi.setSystemTime(local(8, 55))
    bridge.reminderList.mockResolvedValue([makeReminder()])
    settings().setQuietHours({ enabled: true, start: '08:58', end: '09:30' })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    // Advance across 08:58 quiet start, 09:00 briefing time, right up to 09:29:59.999
    await vi.advanceTimersByTimeAsync(35 * 60_000 - 1)
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expect(bridge.systemInfo).not.toHaveBeenCalled()
    expect(bridge.updateGetState).not.toHaveBeenCalled()
    expectNoBriefing()

    // 1 ms later is 09:30:00 — quiet hours end and today's pending briefing runs once.
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    expect(logEntries()).toHaveLength(1)
  })

  it('suppresses an overnight quiet-hours briefing without firing a stale late-night briefing at 7 AM', async () => {
    vi.setSystemTime(local(22, 55))
    bridge.reminderList.mockResolvedValue([makeReminder({ dueAt: local(15, 0, 0, 16).getTime() })])
    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    settings().setDailyBriefing({ enabled: true, time: '23:00' })

    startProactive()
    // Through 23:00 and past 07:00 next morning (to 08:00 next morning): still before 23:00 on day 16.
    await vi.advanceTimersByTimeAsync(9 * 60 * 60_000 + 5 * 60_000)
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expectNoBriefing()
  })

  it('suppresses the briefing when its scheduled minute coincides with quiet-hours start', async () => {
    vi.setSystemTime(local(8, 55))
    bridge.reminderList.mockResolvedValue([makeReminder()])
    settings().setQuietHours({ enabled: true, start: '09:00', end: '10:00' })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    await vi.advanceTimersByTimeAsync(30 * 60_000) // 09:25, still quiet
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expectNoBriefing()
  })

  it('drops an in-flight briefing gather when quiet hours begin before it resolves', async () => {
    vi.setSystemTime(local(8, 59, 59))
    let finishGather!: (list: Reminder[]) => void
    bridge.reminderList.mockReturnValueOnce(
      new Promise<Reminder[]>((resolve) => {
        finishGather = resolve
      }),
    )
    settings().setQuietHours({ enabled: true, start: '09:00', end: '10:00' })
    settings().setDailyBriefing({ enabled: true, time: '08:59' })

    startProactive()
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.reminderList).toHaveBeenCalledOnce() // 08:59:59

    await vi.advanceTimersByTimeAsync(1_000) // 09:00:00 — quiet hours begin
    finishGather([makeReminder()])
    await vi.advanceTimersByTimeAsync(0)
    expectNoBriefing()
  })

  it('drops a pending briefing gather on resume after sleeping through the quiet interval', async () => {
    vi.setSystemTime(local(9, 0))
    let finishGather!: (list: Reminder[]) => void
    bridge.reminderList.mockReturnValueOnce(
      new Promise<Reminder[]>((resolve) => {
        finishGather = resolve
      }),
    )
    settings().setQuietHours({ enabled: true, start: '09:05', end: '10:00' })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.reminderList).toHaveBeenCalledOnce()

    // Jump wall clock across quiet hours without running timers (simulated OS sleep).
    vi.setSystemTime(local(10, 5))
    finishGather([makeReminder({ dueAt: local(16, 0).getTime() })])
    await vi.advanceTimersByTimeAsync(0)
    expectNoBriefing()
  })

  it('aborts active briefing speech at quiet-hours start and restores the previous wake state', async () => {
    vi.setSystemTime(local(8, 59, 59))
    bridge.reminderList.mockResolvedValue([makeReminder()])
    settings().setQuietHours({ enabled: true, start: '09:00', end: '10:00' })
    settings().setDailyBriefing({ enabled: true, time: '08:59' })

    const previous = { state: 'listening', detail: 'Waiting for wake word' } as const
    useWakeStore.setState(previous)

    let finishSpeech!: () => void
    m.say.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishSpeech = resolve
      }),
    )

    startProactive()
    await vi.advanceTimersByTimeAsync(0)
    expect(m.say).toHaveBeenCalledOnce()
    const signal: AbortSignal = m.say.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    expect(useWakeStore.getState()).toMatchObject({
      state: 'speaking',
      detail: expect.stringContaining('Daily briefing:'),
    })

    // 1s later quiet hours begin at 09:00:00.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(signal.aborted).toBe(true)
    expect(bridge.hudHide).toHaveBeenCalledOnce()
    expect(useWakeStore.getState()).toMatchObject(previous)

    finishSpeech()
    await vi.advanceTimersByTimeAsync(0)
    expect(useWakeStore.getState()).toMatchObject(previous)
  })

  it.each(['hud', 'toast'] as const)(
    'does not log or speak when native %s proactive policy check denies delivery',
    async (gate) => {
      vi.setSystemTime(local(9, 0))
      bridge.reminderList.mockResolvedValue([makeReminder()])
      if (gate === 'hud') bridge.hudShowProactive.mockReturnValue(false)
      else bridge.notifyProactive.mockReturnValue(false)

      settings().setDailyBriefing({ enabled: true, time: '09:00' })
      startProactive()
      await vi.advanceTimersByTimeAsync(0)

      expect(m.say).not.toHaveBeenCalled()
      expect(logEntries()).toEqual([])
      expect(settings().dailyBriefing.lastDeliveredDate).toBeNull()
    },
  )
})

describe('daily briefing — concise content & screen-context permission gate', () => {
  it('summarizes upcoming reminders, low disk space, pending updates, and permitted screen context concisely', async () => {
    vi.setSystemTime(local(8, 55))
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS, proactive: true, seeScreen: true, watchScreen: true },
    })
    bridge.reminderList.mockResolvedValue([
      makeReminder({ id: 'a', kind: 'timer', text: 'tea', dueAt: local(9, 10).getTime(), durationMs: 10 * 60_000 }),
      makeReminder({ id: 'b', kind: 'reminder', text: 'call Priya', dueAt: local(15, 0).getTime() }),
    ])
    bridge.systemInfo.mockResolvedValue({
      ...healthySnapshot(),
      disks: [{ drive: 'C:', totalGB: 512, freeGB: 8.4, usedPct: 98 }],
    })
    bridge.updateGetState.mockResolvedValue({
      ...upToDateSnapshot(),
      status: 'ready',
      stagedReady: true,
      stagedVersion: '0.3.0',
    })
    useScreenContextStore.setState({
      watching: true,
      history: [makeScreenObs({ ts: local(8, 58).getTime(), summary: 'Debugging payment webhook in VS Code.' })],
      current: null,
    })

    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()

    // Before 09:00 (even inside the normal 3-minute warmup window, does not fire early)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expectNoBriefing()

    // Exact 09:00
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()

    const [title, toastBody] = bridge.notifyProactive.mock.calls[0]
    const spokenText: string = m.say.mock.calls[0][0].text

    expect(title).toBe('Daily briefing')
    expect(toastBody).toContain('2 reminders and timers pending')
    expect(toastBody).toContain('tea timer in 10 minutes')
    expect(toastBody).toContain('Low disk space on C: (8.4 GB free)')
    expect(toastBody).toContain('update v0.3.0 is ready to install')
    expect(toastBody).toContain('Debugging payment webhook in VS Code')
    expect(spokenText).toMatch(/^Daily briefing: /)
    expect(toastBody.length).toBeLessThanOrEqual(MAX_NOTIFICATION_CHARS)
    expect(spokenText.length).toBeLessThanOrEqual(MAX_BRIEFING_CHARS)

    expect(logEntries()).toEqual([
      expect.objectContaining({
        text: spokenText,
        reason: 'Scheduled daily briefing (09:00).',
      }),
    ])
  })

  it.each([
    { seeScreen: true, watchScreen: false },
    { seeScreen: false, watchScreen: true },
    { seeScreen: false, watchScreen: false },
  ])(
    'never includes screen context when seeScreen=$seeScreen and watchScreen=$watchScreen',
    async (perms) => {
      vi.setSystemTime(local(9, 0))
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, proactive: true, ...perms },
      })
      useScreenContextStore.setState({
        watching: true,
        history: [makeScreenObs({ ts: local(8, 59).getTime(), summary: 'Secret spreadsheet in Excel' })],
        current: makeScreenObs({ ts: local(8, 59).getTime(), summary: 'Secret spreadsheet in Excel' }),
      })

      // Nothing else is pending, so omitting screen context causes a silent skip.
      settings().setDailyBriefing({ enabled: true, time: '09:00' })
      startProactive()
      await vi.advanceTimersByTimeAsync(0)

      expectNoBriefing()
    },
  )

  it('stays strictly under the character budget even with worst-case oversized inputs', () => {
    const now = local(9, 0).getTime()
    const summary = buildDailyBriefingSummary({
      now,
      briefingTime: '09:00',
      reminders: Array.from({ length: 12 }, (_, i) =>
        makeReminder({
          id: `r-${i}`,
          text: 'Review the quarterly infrastructure reliability migration checklist and sign-off notes '.repeat(3),
          dueAt: now + (i + 1) * 15 * 60_000,
        }),
      ),
      disks: [
        { drive: 'C:', totalGB: 1000, freeGB: 4.1, usedPct: 99 },
        { drive: 'D:', totalGB: 2000, freeGB: 9.7, usedPct: 99 },
        { drive: 'E:', totalGB: 500, freeGB: 1.2, usedPct: 99 },
      ],
      update: {
        status: 'available',
        availableVersion: '1.4.2',
        stagedReady: false,
        stagedVersion: null,
      },
      screenContextEnabled: true,
      screenObservations: [
        makeScreenObs({
          ts: now - 30_000,
          summary: 'A very long multi-paragraph vision description '.repeat(12),
        }),
      ],
    })

    expect(summary).not.toBeNull()
    expect(summary!.notification.length).toBeLessThanOrEqual(MAX_NOTIFICATION_CHARS)
    expect(summary!.spoken.length).toBeLessThanOrEqual(MAX_BRIEFING_CHARS)
    expect(summary!.topics).toEqual(['reminders', 'disk', 'update', 'screen'])
  })

  it('delivers toast + speech without popping up the orb when Sentinel was hidden to the tray', async () => {
    vi.setSystemTime(local(9, 0))
    useWakeStore.setState({ hidden: true, state: 'listening', detail: '' })
    bridge.reminderList.mockResolvedValue([makeReminder()])

    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()
    await vi.advanceTimersByTimeAsync(0)

    expect(bridge.hudShowProactive).not.toHaveBeenCalled()
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    expect(logEntries()).toHaveLength(1)
  })
})

describe('daily briefing — schedule edits, skip today, once-a-day & Settings UI', () => {
  it('lets the user skip today’s briefing and automatically resumes tomorrow', async () => {
    vi.setSystemTime(local(8, 50))
    bridge.reminderList.mockResolvedValue([makeReminder({ dueAt: local(15, 0, 0, 17).getTime() })])
    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    settings().skipDailyBriefingToday()

    expect(settings().dailyBriefing.skippedDate).toBe(localDateKey(local(8, 50)))

    startProactive()
    await vi.advanceTimersByTimeAsync(60 * 60_000) // past 09:00 today
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expectNoBriefing()

    // Tomorrow at 09:00 it fires as scheduled.
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000 + 10 * 60_000)
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
  })

  it('lets the user change the briefing time and never delivers twice on the same day', async () => {
    vi.setSystemTime(local(8, 50))
    bridge.reminderList.mockResolvedValue([makeReminder({ dueAt: local(17, 0).getTime() })])
    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()

    // Move today's briefing from 09:00 to 10:30 before 09:00 arrives.
    settings().setDailyBriefing({ time: '10:30' })
    await vi.advanceTimersByTimeAsync(20 * 60_000) // 09:10
    expectNoBriefing()

    await vi.advanceTimersByTimeAsync(80 * 60_000) // 10:30
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()

    // Changing the time again later the same day must not deliver a second briefing today.
    settings().setDailyBriefing({ time: '11:00' })
    await vi.advanceTimersByTimeAsync(60 * 60_000) // 11:30
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
  })

  it('defers while the user is mid-conversation or has Settings open, then delivers once idle', async () => {
    vi.setSystemTime(local(8, 59))
    bridge.reminderList.mockResolvedValue([makeReminder()])
    useWakeStore.setState({ talking: true, state: 'working' })
    useUiStore.setState({ settingsOpen: true })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    await vi.advanceTimersByTimeAsync(2 * 60_000) // 09:01, talking & Settings open
    expectNoBriefing()

    // Conversation ends, Settings still open -> still deferred.
    useWakeStore.setState({ talking: false, state: 'listening' })
    await vi.advanceTimersByTimeAsync(0)
    expectNoBriefing()

    // Settings closes -> delivers immediately.
    useUiStore.setState({ settingsOpen: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
  })

  it('renders the daily briefing controls, time picker, and skip-today state in Settings', () => {
    const renderControls = () => {
      const stores = [useSettingsStore, useProactiveLogStore]
      const saved = stores.map((store) => {
        const init = store.getInitialState() as unknown as Record<string, unknown>
        const backup = { ...init }
        const current = store.getState() as unknown as Record<string, unknown>
        for (const key of Object.keys(init)) delete init[key]
        Object.assign(init, current)
        return { init, backup }
      })
      try {
        return renderToStaticMarkup(createElement(ProactiveControls, { onMemoryUndone: vi.fn() }))
      } finally {
        for (const { init, backup } of saved) {
          for (const key of Object.keys(init)) delete init[key]
          Object.assign(init, backup)
        }
      }
    }

    const defaultHtml = renderControls()
    expect(defaultHtml).toContain('Daily briefing (local time)')
    expect(defaultHtml).toContain('Give me a daily briefing')
    expect(defaultHtml).toContain('aria-label="Daily briefing time"')
    expect(defaultHtml).toContain('value="09:00"')
    expect(defaultHtml).not.toContain('Skip today’s briefing')

    settings().setDailyBriefing({ enabled: true, time: '08:15' })
    const enabledHtml = renderControls()
    expect(enabledHtml).toContain('value="08:15"')
    expect(enabledHtml).toContain('Skip today’s briefing')

    settings().skipDailyBriefingToday()
    const skippedHtml = renderControls()
    expect(skippedHtml).toContain('Today’s briefing is skipped — resumes tomorrow at 08:15.')
    expect(skippedHtml).toContain('Include today’s briefing')

    settings().resumeDailyBriefingToday()
    const resumedHtml = renderControls()
    expect(resumedHtml).toContain('Skip today’s briefing')

    settings().setPermissions({ proactive: false })
    const pausedHtml = renderControls()
    expect(pausedHtml).toContain('Paused while “Let Sentinel talk to me first” is off.')
  })

  it('persists configuration across reload and fails closed on corrupted storage', () => {
    settings().setDailyBriefing({ enabled: true, time: '07:45' })
    settings().skipDailyBriefingToday(local(7, 0))

    expect(loadDailyBriefing()).toEqual({
      enabled: true,
      time: '07:45',
      skippedDate: '2026-01-15',
      lastRunDate: null,
      lastDeliveredDate: null,
    })

    for (const malformed of ['{bad-json', 'null', '["array"]', '{"enabled":"yes","time":"25:99","skippedDate":"nope"}']) {
      localStorage.setItem('senti:dailyBriefing', malformed)
      expect(loadDailyBriefing()).toEqual(DEFAULT_DAILY_BRIEFING)
    }
  })

  it('allows a newly chosen later time to evaluate if the earlier slot skipped silently', async () => {
    vi.setSystemTime(local(8, 55))
    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()

    // 09:00: nothing notable -> silent skip.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expectNoBriefing()
    expect(settings().dailyBriefing.lastRunDate).toBe('2026-01-15')
    expect(settings().dailyBriefing.lastDeliveredDate).toBeNull()

    // 09:30: reminder appears and user moves briefing time to 10:00.
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    bridge.reminderList.mockResolvedValue([makeReminder({ dueAt: local(16, 0).getTime() })])
    settings().setDailyBriefing({ time: '10:00' })

    await vi.advanceTimersByTimeAsync(30 * 60_000) // 10:00
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    expect(settings().dailyBriefing.lastDeliveredDate).toBe('2026-01-15')
  })

  it('suppresses the briefing for the entire day when quiet hours have matching start and end times', async () => {
    vi.setSystemTime(local(8, 55))
    bridge.reminderList.mockResolvedValue([makeReminder()])
    settings().setQuietHours({ enabled: true, start: '09:00', end: '09:00' })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })

    startProactive()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expectNoBriefing()
  })

  it.each(['skip-today', 'user-speaks', 'open-settings', 'disable-briefing', 'disable-proactive'] as const)(
    'immediately aborts active briefing speech on %s and restores HUD/wake state',
    async (trigger) => {
      vi.setSystemTime(local(9, 0))
      bridge.reminderList.mockResolvedValue([makeReminder()])
      const previous = { state: 'listening', detail: 'Ready' } as const
      useWakeStore.setState(previous)

      let finishSpeech!: () => void
      m.say.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSpeech = resolve
        }),
      )

      settings().setDailyBriefing({ enabled: true, time: '09:00' })
      startProactive()
      await vi.advanceTimersByTimeAsync(0)

      expect(m.say).toHaveBeenCalledOnce()
      const signal: AbortSignal = m.say.mock.calls[0][2]
      expect(signal.aborted).toBe(false)

      if (trigger === 'skip-today') settings().skipDailyBriefingToday()
      else if (trigger === 'user-speaks') useWakeStore.setState({ talking: true, state: 'heard' })
      else if (trigger === 'open-settings') useUiStore.setState({ settingsOpen: true })
      else if (trigger === 'disable-briefing') settings().setDailyBriefing({ enabled: false })
      else settings().setPermissions({ proactive: false })

      expect(signal.aborted).toBe(true)
      if (trigger !== 'user-speaks') {
        expect(bridge.hudHide).toHaveBeenCalledOnce()
        expect(useWakeStore.getState()).toMatchObject(previous)
      }

      finishSpeech()
      await vi.advanceTimersByTimeAsync(0)
    },
  )

  it('falls back to store state and statusVitals when full main-process IPC readers are absent', async () => {
    vi.setSystemTime(local(9, 0))
    const statusVitals = vi.fn().mockResolvedValue({
      ramUsedPct: 52,
      disk: { drive: 'D:', freeGB: 6.5 },
    })
    vi.stubGlobal('window', {
      senti: { statusVitals },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
    })

    useReminderStore.setState({
      loaded: true,
      pending: [makeReminder({ text: 'renew domain', dueAt: local(14, 0).getTime() })],
    })
    useUpdateStore.setState({
      snapshot: {
        ...upToDateSnapshot(),
        status: 'available',
        availableVersion: '0.4.0',
      },
    })

    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()
    await vi.advanceTimersByTimeAsync(0)

    expect(statusVitals).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    const spokenText: string = m.say.mock.calls[0][0].text
    expect(spokenText).toContain('renew domain')
    expect(spokenText).toContain('Low disk space on D: (6.5 GB free)')
    expect(spokenText).toContain('update v0.4.0 is available')
  })
})

describe("daily briefing — today's reminders, yesterday's recent-changes recap, day-ahead quiet-hours/focus state, and on-demand trigger", () => {
  it('pulls together pending reminders due today, yesterday recent-changes recap, and day-ahead quiet-hours state on the morning schedule', async () => {
    vi.setSystemTime(local(8, 55))
    const memoryList = vi.fn().mockResolvedValue([
      { id: 'mem-y1', text: 'Prefers dark mode everywhere', createdAt: local(14, 30, 0, 14).getTime() },
      { id: 'mem-today', text: 'Working on billing today', createdAt: local(8, 10, 0, 15).getTime() },
      { id: 'mem-old', text: 'Three days ago fact', createdAt: local(12, 0, 0, 12).getTime() },
    ])
    Object.assign(bridge, { memoryList })

    // Seed one reminder due today, one reminder due tomorrow (created 3 days ago),
    // and one reminder created yesterday (due tomorrow) to verify exact window scoping.
    bridge.reminderList.mockResolvedValue([
      makeReminder({
        id: 'due-today',
        text: 'call Priya',
        dueAt: local(15, 0, 0, 15).getTime(),
        createdAt: local(8, 20, 0, 15).getTime(),
      }),
      makeReminder({
        id: 'created-yesterday-due-tomorrow',
        text: 'file Q4 taxes',
        dueAt: local(11, 0, 0, 16).getTime(),
        createdAt: local(17, 0, 0, 14).getTime(),
      }),
      makeReminder({
        id: 'created-earlier-due-later',
        text: 'dentist next week',
        dueAt: local(10, 0, 0, 20).getTime(),
        createdAt: local(10, 0, 0, 10).getTime(),
      }),
    ])

    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    settings().setDailyBriefing({ enabled: true, time: '09:00' })
    startProactive()

    await vi.advanceTimersByTimeAsync(5 * 60_000) // 09:00

    // Reuses the single reminderList fetch rather than querying stores twice.
    expect(bridge.reminderList).toHaveBeenCalledOnce()
    expect(memoryList).toHaveBeenCalledOnce()
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()

    const [title, toastBody] = bridge.notifyProactive.mock.calls[0]
    const spokenArg = m.say.mock.calls[0][0]
    expect(title).toBe('Daily briefing')
    expect(spokenArg.localOnly).toBe(true)

    // 1. Only today's pending reminder appears in the reminders due today line
    expect(toastBody).toContain('Reminder at 3:00 PM: call Priya.')
    expect(toastBody).not.toContain('dentist next week')

    // 2. Yesterday's one-line recent-changes recap includes yesterday's memory & reminder, not today's or older ones
    expect(toastBody).toContain('Yesterday, I noted 1 new memory ("Prefers dark mode everywhere")')
    expect(toastBody).toContain('we set 1 reminder')
    expect(toastBody).not.toContain('Working on billing today')
    expect(toastBody).not.toContain('Three days ago fact')
    expect(toastBody).not.toContain('Ask for the full list')

    // 3. Quiet-hours schedule for the day ahead
    expect(toastBody).toContain('Quiet hours scheduled 22:00–07:00.')

    expect(toastBody.length).toBeLessThanOrEqual(MAX_NOTIFICATION_CHARS)
    expect(spokenArg.text.length).toBeLessThanOrEqual(MAX_BRIEFING_CHARS)
    delete (bridge as Record<string, unknown>).memoryList
  })

  it('excludes reminders due tomorrow from the today reminders section when nothing changed yesterday', () => {
    const now = local(9, 0, 0, 15).getTime()
    const summary = buildDailyBriefingSummary({
      now,
      locale: 'en-US',
      reminders: [
        makeReminder({
          id: 'tomorrow-only',
          text: 'pack suitcase',
          dueAt: local(10, 0, 0, 16).getTime(),
          createdAt: local(10, 0, 0, 12).getTime(),
        }),
      ],
      recentChanges: { memories: [], macros: [], reminders: [] },
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
      focusMode: { reason: null, app: null, since: 0 },
    })

    expect(summary).toBeNull()
  })

  it("delivers an on-demand briefing via 'give me my briefing' even when scheduled briefings are off, during focus mode or quiet hours", async () => {
    vi.setSystemTime(local(22, 30, 0, 15))
    useActionLogStore.setState({ entries: [] })
    useActionConfirmStore.getState().resetConfirmations()

    const memoryList = vi.fn().mockResolvedValue([
      { id: 'mem-y', text: 'Uses pnpm for monorepos', createdAt: local(18, 0, 0, 14).getTime() },
    ])
    Object.assign(bridge, { memoryList })
    bridge.reminderList.mockResolvedValue([
      makeReminder({
        id: 'tonight',
        text: 'push release tag',
        dueAt: local(23, 15, 0, 15).getTime(),
        createdAt: local(16, 0, 0, 15).getTime(),
      }),
    ])

    // Scheduled briefing off, inside active quiet hours AND active deep-work focus mode.
    useSettingsStore.setState({
      confirmActions: false,
      dailyBriefing: { ...DEFAULT_DAILY_BRIEFING, enabled: false },
      quietHours: { enabled: true, start: '22:00', end: '07:00' },
      focusMode: { reason: 'deep-work', app: 'code', since: local(22, 0, 0, 15).getTime() },
    })

    const reply = await answerLocalCommand('give me my briefing')
    expect(reply).not.toBeNull()
    expect(reply?.private).toBe(true)
    expect(reply?.audio).toBeNull()
    expect(reply?.text).toMatch(/^Daily briefing: /)
    expect(reply?.text).toContain('push release tag')
    expect(reply?.text).toContain('Yesterday, I noted 1 new memory ("Uses pnpm for monorepos").')
    expect(reply?.text).toContain('Focus mode active (Deep work (code)); quiet hours active until 07:00.')
    expect(reply?.text.length).toBeLessThanOrEqual(MAX_BRIEFING_CHARS)

    // On-demand requests pass proactive=false to systemInfo and keep personal facts out of action logs.
    expect(bridge.systemInfo).toHaveBeenCalledWith(false)
    const auditJson = JSON.stringify(useActionLogStore.getState().entries)
    expect(auditJson).toContain('daily_briefing')
    expect(auditJson).not.toContain('push release tag')
    expect(auditJson).not.toContain('Uses pnpm')
    delete (bridge as Record<string, unknown>).memoryList
  })

  it('returns an honest concise summary on demand when today is clear, yesterday had no changes, and quiet hours/focus are off', async () => {
    vi.setSystemTime(local(9, 0, 0, 15))
    useSettingsStore.setState({
      confirmActions: false,
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
      focusMode: { reason: null, app: null, since: 0 },
    })
    bridge.reminderList.mockResolvedValue([])

    const reply = await answerLocalCommand('Give me my briefing, please!')
    expect(reply?.private).toBe(true)
    expect(reply?.text).toBe(
      'Daily briefing: No pending reminders due today. Nothing new added yesterday. Quiet hours off and focus mode inactive.',
    )
  })

  it('honors confirmActions before reading stores and blocks remote daily_briefing execution', async () => {
    useActionLogStore.setState({ entries: [] })
    useActionConfirmStore.getState().resetConfirmations()

    const remote = await runRemoteAction({ name: 'daily_briefing', args: {} })
    expect(remote.status).toBe('rejected')
    expect(bridge.reminderList).not.toHaveBeenCalled()

    useSettingsStore.setState({ confirmActions: true })
    const pending = runAction({ name: 'daily_briefing', args: {} }, 'voice')
    await Promise.resolve()
    expect(useActionConfirmStore.getState().pending).toMatchObject({
      action: 'daily_briefing',
      target: 'Today',
    })
    expect(bridge.reminderList).not.toHaveBeenCalled()

    useActionConfirmStore.getState().denyCurrent(useActionConfirmStore.getState().pending!.id)
    expect(await pending).toBe('Cancelled — I did not run that action.')
    expect(bridge.reminderList).not.toHaveBeenCalled()
    useActionConfirmStore.getState().resetConfirmations()
  })

  it('matches natural on-demand briefing queries and rejects unrelated briefing utterances', () => {
    for (const valid of [
      'give me my briefing',
      'Give me my daily briefing.',
      'Hey Sentinel, give me my morning briefing',
      "what's my briefing",
      'what is my daily briefing today',
      'read me my briefing',
      'brief me',
      'brief me on today',
    ]) {
      expect(isDailyBriefingQuery(valid), valid).toBe(true)
    }
    for (const invalid of [
      "skip today's briefing",
      'turn off daily briefing',
      'change my briefing time to 8am',
      'open the briefing document',
      'the briefing went well',
      'how do I turn on the daily briefing',
    ]) {
      expect(isDailyBriefingQuery(invalid), invalid).toBe(false)
    }
  })
})
