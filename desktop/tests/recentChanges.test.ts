import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Reminder } from '../../shared/reminderTypes'
import { runAction, runRemoteAction } from '../src/services/actions'
import { answerLocalCommand, matchLocalCommand } from '../src/services/localCommands'
import {
  filterRecentChanges,
  parseRecentChangesQuery,
  RECENT_WEEK_MS,
  resetRecentChangesFollowUp,
  summarizeRecentChanges,
  summarizeYesterdayRecentChanges,
  type RecentMacro,
} from '../src/services/recentChanges'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { useReminderStore } from '../src/state/reminderStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'
import type { SentinelMemory } from '../src/vite-env'

const { apiMock, transcribeMock, sayMock, reportActivityMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  transcribeMock: vi.fn(),
  sayMock: vi.fn(),
  reportActivityMock: vi.fn(),
}))

vi.mock('../src/services/api', () => ({ api: apiMock }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: reportActivityMock }))
vi.mock('../src/services/speechRecognition', () => ({
  loadSpeechRecognition: async () => {},
  transcribeRaw: transcribeMock,
}))
vi.mock('../src/services/greetingService', () => ({
  say: sayMock,
  deviceLang: () => 'en-US',
}))
vi.mock('../src/services/audioCapture', () => ({
  audioCapture: {
    start: async () => {},
    stop: () => {},
    subscribe: () => () => {},
    onDeviceLost: () => {},
    getStatus: () => ({ fallbackFrom: null }),
  },
  AudioCapture: { savedMic: () => null, inventory: async () => [] },
}))

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
// Monday, 14 December 2026, 15:30:00 local time
const NOW = new Date(2026, 11, 14, 15, 30, 0, 0).getTime()
const START_OF_TODAY = new Date(2026, 11, 14, 0, 0, 0, 0).getTime()

function makeMemory(id: string, text: string, createdAt: number, source?: 'manual' | 'learned'): SentinelMemory {
  return { id, text, createdAt, ...(source ? { source } : {}) }
}

function makeMacro(id: string, name: string, createdAt: number, description?: string): RecentMacro {
  return { id, name, createdAt, ...(description ? { description } : {}) }
}

function makeReminder(
  id: string,
  text: string,
  createdAt: number,
  dueAt = NOW + 2 * HOUR,
  kind: Reminder['kind'] = 'reminder',
  durationMs?: number,
): Reminder {
  return { id, kind, text, dueAt, createdAt, ...(durationMs ? { durationMs } : {}) }
}

describe('filterRecentChanges — time-window filtering', () => {
  it('includes today entries and excludes yesterday and older entries for the "today" window', () => {
    const memories: SentinelMemory[] = [
      makeMemory('m-today-morning', 'Prefers dark mode everywhere.', START_OF_TODAY + 9 * HOUR),
      makeMemory('m-midnight', 'Uses D drive for projects', START_OF_TODAY),
      makeMemory('m-yesterday-late', 'Drinks black coffee', START_OF_TODAY - 1),
      makeMemory('m-last-month', 'Old laptop had 8 GB RAM', NOW - 30 * DAY),
    ]
    const macros: RecentMacro[] = [
      makeMacro('c-today', 'Morning workspace', NOW - 2 * HOUR),
      makeMacro('c-yesterday', 'Evening shutdown', START_OF_TODAY - 3 * HOUR),
    ]
    const reminders: Reminder[] = [
      makeReminder('r-today', 'Call Priya', NOW - 30 * 60_000, NOW + 3 * HOUR),
      makeReminder('r-three-days', 'Submit report', NOW - 3 * DAY, NOW + DAY),
    ]

    const filtered = filterRecentChanges({ memories, macros, reminders }, 'today', NOW)

    expect(filtered.window).toBe('today')
    expect(filtered.memories.map((m) => m.id)).toEqual(['m-today-morning', 'm-midnight'])
    expect(filtered.macros.map((c) => c.id)).toEqual(['c-today'])
    expect(filtered.reminders.map((r) => r.id)).toEqual(['r-today'])
  })

  it('includes entries within the past 7 days and excludes entries older than 7 days for "week"', () => {
    const memories: SentinelMemory[] = [
      makeMemory('m-today', 'Prefers concise spoken answers', NOW - HOUR),
      makeMemory('m-five-days', 'Main monitor is 1440p', NOW - 5 * DAY),
      makeMemory('m-boundary-in', 'Exactly seven days ago', NOW - RECENT_WEEK_MS),
      makeMemory('m-boundary-out', 'Seven days and one ms ago', NOW - RECENT_WEEK_MS - 1),
      makeMemory('m-two-weeks', 'Two weeks old fact', NOW - 14 * DAY),
    ]
    const macros: RecentMacro[] = [
      makeMacro('c-three-days', 'Focus coding layout', NOW - 3 * DAY),
      makeMacro('c-ten-days', 'Old gaming layout', NOW - 10 * DAY),
    ]
    const reminders: Reminder[] = [
      makeReminder('r-two-days', 'Dentist appointment', NOW - 2 * DAY, NOW + 2 * DAY),
      makeReminder('r-nine-days', 'Renew domain', NOW - 9 * DAY, NOW + 5 * DAY),
    ]

    const filtered = filterRecentChanges({ memories, macros, reminders }, 'week', NOW)

    expect(filtered.window).toBe('week')
    expect(filtered.memories.map((m) => m.id)).toEqual(['m-today', 'm-five-days', 'm-boundary-in'])
    expect(filtered.macros.map((c) => c.id)).toEqual(['c-three-days'])
    expect(filtered.reminders.map((r) => r.id)).toEqual(['r-two-days'])
  })

  it('ignores malformed records and far-future timestamps without mutating the source arrays', () => {
    const memories = [
      makeMemory('m-valid', 'Call me Aditya', NOW - HOUR),
      makeMemory('m-future', 'Corrupt clock jump', NOW + DAY),
      { id: 'm-nan', text: 'Bad timestamp', createdAt: Number.NaN } as SentinelMemory,
      { id: 'm-empty', text: '   ', createdAt: NOW - 1000 } as SentinelMemory,
    ]
    const snapshot = [...memories]

    const filtered = filterRecentChanges({ memories }, 'week', NOW)
    expect(filtered.memories.map((m) => m.id)).toEqual(['m-valid'])
    expect(memories).toEqual(snapshot)
  })

  it('includes only yesterday local-calendar entries for the "yesterday" window and builds a single-line recap', () => {
    const START_OF_YESTERDAY = new Date(2026, 11, 13, 0, 0, 0, 0).getTime()
    const memories: SentinelMemory[] = [
      makeMemory('m-today', 'Created today', START_OF_TODAY + HOUR),
      makeMemory('m-y-late', 'Drinks black coffee', START_OF_TODAY - 1),
      makeMemory('m-y-start', 'Prefers dark mode', START_OF_YESTERDAY),
      makeMemory('m-two-days', 'Created two days ago', START_OF_YESTERDAY - 1),
    ]
    const reminders: Reminder[] = [
      makeReminder('r-y', 'Submit report', START_OF_YESTERDAY + 10 * HOUR, NOW + 2 * HOUR),
      makeReminder('r-today', 'Call Sam', START_OF_TODAY + 2 * HOUR, NOW + 4 * HOUR),
    ]

    const filtered = filterRecentChanges({ memories, reminders }, 'yesterday', NOW)
    expect(filtered.window).toBe('yesterday')
    expect(filtered.memories.map((m) => m.id)).toEqual(['m-y-late', 'm-y-start'])
    expect(filtered.reminders.map((r) => r.id)).toEqual(['r-y'])

    const recap = summarizeYesterdayRecentChanges({ memories, reminders }, { now: NOW, locale: 'en-US' })
    expect(recap.window).toBe('yesterday')
    expect(recap.text).toContain('Yesterday,')
    expect(recap.text).toContain('2 new memories')
    expect(recap.text).toContain('1 reminder')
    expect(recap.text).not.toContain('\n')
    expect(recap.text).not.toContain('Ask for the full list')
    expect(recap.text).not.toContain('Created today')
    expect(recap.text).not.toContain('Created two days ago')
  })
})

describe('summarizeRecentChanges — accuracy when categories are empty (never fabricates)', () => {
  it('omits macros completely when macros has nothing new to report', () => {
    const summary = summarizeRecentChanges(
      {
        memories: [makeMemory('m-1', 'Prefers dark mode everywhere.', NOW - 2 * HOUR)],
        macros: [makeMacro('c-old', 'Stale macro from last month', NOW - 25 * DAY)],
        reminders: [makeReminder('r-1', 'call Priya', NOW - HOUR, new Date(2026, 11, 15, 15, 0, 0).getTime())],
      },
      { window: 'week', now: NOW, locale: 'en-US' },
    )

    expect(summary.categories).toEqual(['memories', 'reminders'])
    expect(summary.counts).toEqual({ memories: 1, macros: 0, reminders: 1 })
    expect(summary.text).toContain('Prefers dark mode everywhere')
    expect(summary.text).toContain('Call Priya tomorrow at 3:00 PM')
    expect(summary.text).not.toMatch(/macro/i)
    expect(summary.text).not.toContain('Stale macro')
  })

  it('omits memories completely when memories has nothing new to report', () => {
    const summary = summarizeRecentChanges(
      {
        memories: [makeMemory('m-old', 'Old fact from October', NOW - 45 * DAY)],
        macros: [makeMacro('c-1', 'Morning standup layout', NOW - 3 * HOUR)],
        reminders: [makeReminder('r-1', '', NOW - 4 * 60_000, NOW + 6 * 60_000, 'timer', 10 * 60_000)],
      },
      { window: 'today', now: NOW, locale: 'en-US' },
    )

    expect(summary.categories).toEqual(['macros', 'reminders'])
    expect(summary.counts).toEqual({ memories: 0, macros: 1, reminders: 1 })
    expect(summary.text).toContain('Morning standup layout')
    expect(summary.text).toContain('10 minute timer with 6 minutes left')
    expect(summary.text).not.toMatch(/memor(?:y|ies)|noted|learned/i)
    expect(summary.text).not.toContain('Old fact')
  })

  it('omits reminders completely when reminders has nothing new to report', () => {
    const summary = summarizeRecentChanges(
      {
        memories: [makeMemory('m-1', 'Main project drive is D', NOW - DAY)],
        macros: [makeMacro('c-1', 'Deep work focus', NOW - 2 * DAY)],
        reminders: [makeReminder('r-old', 'Quarterly taxes', NOW - 20 * DAY, NOW + 10 * DAY)],
      },
      { window: 'week', now: NOW, locale: 'en-US' },
    )

    expect(summary.categories).toEqual(['memories', 'macros'])
    expect(summary.counts).toEqual({ memories: 1, macros: 1, reminders: 0 })
    expect(summary.text).toContain('Main project drive is D')
    expect(summary.text).toContain('Deep work focus')
    expect(summary.text).not.toMatch(/reminder|timer|alarm/i)
    expect(summary.text).not.toContain('Quarterly taxes')
  })

  it('reports only the single active category when two categories are empty', () => {
    const onlyMemories = summarizeRecentChanges(
      {
        memories: [makeMemory('m-1', 'Hates apps that auto-start', NOW - 2 * HOUR, 'learned')],
        macros: [],
        reminders: [],
      },
      { window: 'today', now: NOW, locale: 'en-US' },
    )

    expect(onlyMemories.categories).toEqual(['memories'])
    expect(onlyMemories.text).toBe('Today, I noted 1 new memory ("Hates apps that auto-start").')
    expect(onlyMemories.text).not.toMatch(/macro|reminder|timer|alarm/i)
  })

  it('gives a short honest empty reply when all three categories have nothing in the window', () => {
    const oldStores = {
      memories: [makeMemory('m-yesterday', 'Saved yesterday', START_OF_TODAY - HOUR)],
      macros: [makeMacro('c-old', 'Saved two weeks ago', NOW - 14 * DAY)],
      reminders: [makeReminder('r-old', 'Set ten days ago', NOW - 10 * DAY, NOW + DAY)],
    }

    const todayEmpty = summarizeRecentChanges(oldStores, { window: 'today', now: NOW, locale: 'en-US' })
    expect(todayEmpty.categories).toEqual([])
    expect(todayEmpty.counts).toEqual({ memories: 0, macros: 0, reminders: 0 })
    expect(todayEmpty.text).toBe('Nothing new so far today.')

    const weekEmpty = summarizeRecentChanges(
      {
        memories: [],
        macros: oldStores.macros,
        reminders: oldStores.reminders,
      },
      { window: 'week', now: NOW, locale: 'en-US' },
    )
    expect(weekEmpty.categories).toEqual([])
    expect(weekEmpty.text).toBe('Nothing new added this week.')
  })
})

describe('summarizeRecentChanges — short conversational default vs full list', () => {
  const manyStores = {
    memories: [
      makeMemory('m-1', 'Prefers dark mode everywhere', NOW - 1 * HOUR),
      makeMemory('m-2', 'Main drive is D', NOW - 2 * HOUR),
      makeMemory('m-3', 'Call me Aditya', NOW - 3 * HOUR),
      makeMemory('m-4', 'Uses pnpm in side projects', NOW - 4 * HOUR),
    ],
    macros: [],
    reminders: [
      makeReminder('r-1', 'Call Priya', NOW - 30 * 60_000, new Date(2026, 11, 14, 18, 0, 0).getTime()),
      makeReminder('r-2', 'Stretch break', NOW - 2 * HOUR, new Date(2026, 11, 14, 17, 0, 0).getTime()),
      makeReminder('r-3', 'Pay electricity bill', NOW - 5 * HOUR, new Date(2026, 11, 15, 10, 0, 0).getTime()),
    ],
  }

  it('keeps the default summary short and conversational instead of dumping every entry', () => {
    const short = summarizeRecentChanges(manyStores, { window: 'week', fullList: false, now: NOW, locale: 'en-US' })

    expect(short.truncated).toBe(true)
    expect(short.text).not.toContain('\n')
    expect(short.text).toContain('4 new memories')
    expect(short.text).toContain('"Prefers dark mode everywhere"')
    expect(short.text).toContain('"Main drive is D"')
    // Older items beyond the top 2 preview are not dumped unless asked.
    expect(short.text).not.toContain('Call me Aditya')
    expect(short.text).not.toContain('Uses pnpm in side projects')
    expect(short.text).not.toContain('Pay electricity bill')
    expect(short.text).toContain('Ask for the full list if you want all 7.')
    expect(short.text).not.toMatch(/macro/i)
  })

  it('lists every matching item when fullList is requested while still omitting empty categories', () => {
    const full = summarizeRecentChanges(manyStores, { window: 'week', fullList: true, now: NOW, locale: 'en-US' })

    expect(full.fullList).toBe(true)
    expect(full.truncated).toBe(false)
    expect(full.text).toContain("Here's the full list from this week:")
    expect(full.text).toContain('Memories (4):')
    expect(full.text).toContain('"Prefers dark mode everywhere"')
    expect(full.text).toContain('"Main drive is D"')
    expect(full.text).toContain('"Call me Aditya"')
    expect(full.text).toContain('"Uses pnpm in side projects"')
    expect(full.text).toContain('Reminders (3):')
    expect(full.text).toContain('Pay electricity bill tomorrow at 10:00 AM')
    expect(full.text).not.toMatch(/macro/i)
  })
})

describe('parseRecentChangesQuery & live read-only execution', () => {
  let uttered: UtteranceCallback | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    vi.clearAllMocks()
    resetRecentChangesFollowUp()
    useActionLogStore.setState({ entries: [] })
    useActionConfirmStore.getState().resetConfirmations()
    useConversationLogStore.setState({ turns: [], loaded: true })
    useReminderStore.setState({ pending: [], loaded: false })
    useSettingsStore.setState({
      confirmActions: false,
      setupCompleted: true,
      permissionsReviewed: true,
      permissions: { ...DEFAULT_PERMISSIONS, alwaysListening: true },
    })
    vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation((cb) => {
      uttered = cb
      return () => {}
    })
    vi.spyOn(UtteranceRecorder.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(UtteranceRecorder.prototype, 'stop').mockImplementation(() => {})
  })

  afterEach(() => {
    useWakeStore.getState().stop()
    useActionConfirmStore.getState().resetConfirmations()
    resetRecentChangesFollowUp()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('parses natural phrasings for today, this week / lately, and explicit full-list requests', () => {
    expect(parseRecentChangesQuery('What have you learned about me lately?')).toEqual({
      window: 'week',
      fullList: false,
    })
    expect(parseRecentChangesQuery('what did we set up this week')).toEqual({
      window: 'week',
      fullList: false,
    })
    expect(parseRecentChangesQuery('what did you learn about me today')).toEqual({
      window: 'today',
      fullList: false,
    })
    expect(parseRecentChangesQuery('what changed today')).toEqual({
      window: 'today',
      fullList: false,
    })
    expect(parseRecentChangesQuery('what did we set up this week, show me the full list')).toEqual({
      window: 'week',
      fullList: true,
    })
    expect(parseRecentChangesQuery('show me the full list of what you learned about me lately')).toEqual({
      window: 'week',
      fullList: true,
    })
    expect(parseRecentChangesQuery('list everything that changed today')).toEqual({
      window: 'today',
      fullList: true,
    })
  })

  it('does not collide with existing reminder list commands or unrelated questions', () => {
    expect(parseRecentChangesQuery('what reminders do I have')).toBeNull()
    expect(parseRecentChangesQuery('what reminders did I set today')).toBeNull()
    expect(matchLocalCommand('what reminders did I set today')).toMatchObject({
      kind: 'reminder',
      command: { type: 'list' },
    })
    expect(parseRecentChangesQuery('what changed in git')).toBeNull()
    expect(parseRecentChangesQuery('what changed in this file')).toBeNull()
    expect(parseRecentChangesQuery('what have you learned about quantum physics')).toBeNull()
  })

  it('queries existing memoryList and reminderList stores read-only locally and supports "show me the full list" follow-ups', async () => {
    const memoryList = vi.fn().mockResolvedValue([
      makeMemory('m-1', 'Prefers dark mode everywhere', NOW - HOUR),
      makeMemory('m-2', 'Main drive is D', NOW - 2 * HOUR),
      makeMemory('m-3', 'Call me Aditya', NOW - 2 * DAY),
      makeMemory('m-old', 'Ancient memory from last month', NOW - 30 * DAY),
    ])
    const memoryAdd = vi.fn()
    const reminderList = vi.fn().mockResolvedValue([
      makeReminder('r-1', 'Call Priya', NOW - 30 * 60_000, new Date(2026, 11, 15, 15, 0, 0).getTime()),
      makeReminder('r-old', 'Old reminder creation', NOW - 20 * DAY, new Date(2026, 11, 20, 9, 0, 0).getTime()),
    ])
    const reminderAdd = vi.fn()

    vi.stubGlobal('window', {
      senti: { memoryList, memoryAdd, reminderList, reminderAdd },
      setTimeout,
      clearTimeout,
    })

    // 1. "what have you learned about me lately" -> short summary over rolling week
    const first = await answerLocalCommand('what have you learned about me lately')
    expect(first).toMatchObject({
      audio: null,
      action: null,
      private: true,
    })
    expect(first?.text).toContain('3 new memories')
    expect(first?.text).toContain('"Prefers dark mode everywhere"')
    expect(first?.text).toContain('"Main drive is D"')
    expect(first?.text).not.toContain('Call me Aditya') // abbreviated in short summary
    expect(first?.text).not.toContain('Ancient memory') // excluded by week window
    expect(first?.text).toContain('Call Priya tomorrow at 3:00 PM')
    expect(first?.text).not.toContain('Old reminder creation') // excluded by week window
    expect(first?.text).not.toMatch(/macro/i)

    // 2. Follow-up "show me the full list" -> expands the last queried window ('week')
    const followUp = await answerLocalCommand('show me the full list')
    expect(followUp?.private).toBe(true)
    expect(followUp?.text).toContain("Here's the full list from this week:")
    expect(followUp?.text).toContain('"Call me Aditya"')
    expect(followUp?.text).not.toContain('Ancient memory')

    // 3. Today window excludes the 2-day-old memory
    const todayReply = await answerLocalCommand('what did we set up today')
    expect(todayReply?.text).toContain('Today, I noted 2 new memories')
    expect(todayReply?.text).not.toContain('Call me Aditya')

    // Strictly read-only and offline: no writes and no network calls.
    expect(memoryAdd).not.toHaveBeenCalled()
    expect(reminderAdd).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()

    // Durable action audit log never records personal memory facts or reminder text.
    const auditText = JSON.stringify(useActionLogStore.getState().entries)
    expect(auditText).toContain('recent_changes')
    expect(auditText).not.toContain('Prefers dark mode')
    expect(auditText).not.toContain('Call Priya')
    expect(auditText).not.toContain('Aditya')
  })

  it('honors confirmActions before reading stores and blocks remote requests', async () => {
    const memoryList = vi.fn().mockResolvedValue([makeMemory('m-1', 'Secret fact', NOW - HOUR)])
    const reminderList = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', {
      senti: { memoryList, reminderList, setHudInteractive: vi.fn() },
      setTimeout,
      clearTimeout,
    })

    // Remote requests cannot read private local memories/reminders.
    const remote = await runRemoteAction({ name: 'recent_changes', args: { window: 'week' } })
    expect(remote.status).toBe('rejected')
    expect(memoryList).not.toHaveBeenCalled()

    // With per-action confirmation enabled, stores are not read until approved.
    useSettingsStore.setState({ confirmActions: true })
    const pendingRun = runAction({ name: 'recent_changes', args: { window: 'today' } }, 'voice')
    await Promise.resolve()
    expect(useActionConfirmStore.getState().pending).toMatchObject({
      action: 'recent_changes',
      target: 'Today',
    })
    expect(memoryList).not.toHaveBeenCalled()

    useActionConfirmStore.getState().denyCurrent(useActionConfirmStore.getState().pending!.id)
    expect(await pendingRun).toBe('Cancelled — I did not run that action.')
    expect(memoryList).not.toHaveBeenCalled()
  })

  it('keeps voice replies private/local-only so memories and reminders are not echoed to conversation logs or cloud history', async () => {
    const conversationAppend = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', {
      senti: {
        memoryList: vi.fn().mockResolvedValue([makeMemory('m-1', 'Private medical appointment note', NOW - HOUR)]),
        reminderList: vi.fn().mockResolvedValue([]),
        conversationAppend,
        hudShow: vi.fn(),
        hudHide: vi.fn(),
      },
      setTimeout,
      clearTimeout,
    })

    await useWakeStore.getState().start()
    transcribeMock.mockResolvedValueOnce('Hey Sentinel, what have you learned about me lately?')
    uttered!({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1.2, timestamp: NOW })
    await vi.advanceTimersByTimeAsync(0)

    expect(sayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Private medical appointment note'),
        audio: null,
        localOnly: true,
      }),
      'en-US',
    )
    expect(conversationAppend).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
    expect(JSON.stringify(reportActivityMock.mock.calls)).not.toContain('Private medical appointment note')
  })

  it('executes the model recent_changes tool locally with privateResult handling when phrased outside the fast path', async () => {
    const conversationAppend = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', {
      senti: {
        memoryList: vi.fn().mockResolvedValue([makeMemory('m-1', 'Prefers mechanical keyboards', NOW - HOUR)]),
        reminderList: vi.fn().mockResolvedValue([
          makeReminder('r-1', 'Order keycaps', NOW - 20 * 60_000, new Date(2026, 11, 14, 19, 0, 0).getTime()),
        ]),
        conversationAppend,
        hudShow: vi.fn(),
        hudHide: vi.fn(),
        api: apiMock,
      },
      setTimeout,
      clearTimeout,
    })

    apiMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      net: 'reached',
      data: {
        reply: 'Checking what changed recently.',
        audio: 'data:audio/mp3;base64,SERVER_AUDIO',
        action: { name: 'recent_changes', args: { window: 'today', full_list: false } },
      },
    })

    await useWakeStore.getState().start()
    useWakeStore.getState().engage()
    sayMock.mockClear()

    transcribeMock.mockResolvedValueOnce('could you catch me up on any updates we put in place earlier?')
    uttered!({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1.4, timestamp: NOW })
    await vi.advanceTimersByTimeAsync(0)

    expect(sayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Today, I noted 1 new memory ("Prefers mechanical keyboards"), and we set 1 reminder (Order keycaps at 7:00 PM).'),
        audio: null,
        localOnly: true,
      }),
      'en-US',
    )
    expect(conversationAppend).not.toHaveBeenCalled()
  })

  it("delivers 'give me my briefing' end-to-end over voice (and via model daily_briefing tool) with private localOnly speech", async () => {
    const START_OF_YESTERDAY = new Date(2026, 11, 13, 0, 0, 0, 0).getTime()
    const conversationAppend = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', {
      senti: {
        memoryList: vi.fn().mockResolvedValue([
          makeMemory('m-y', 'Private salary negotiation note', START_OF_YESTERDAY + 14 * HOUR),
        ]),
        reminderList: vi.fn().mockResolvedValue([
          makeReminder('r-due', 'Call accountant', START_OF_TODAY + HOUR, NOW + 2 * HOUR),
        ]),
        conversationAppend,
        hudShow: vi.fn(),
        hudHide: vi.fn(),
        api: apiMock,
      },
      setTimeout,
      clearTimeout,
    })

    useSettingsStore.setState({
      quietHours: { enabled: true, start: '22:00', end: '07:00' },
      focusMode: { reason: 'call', app: 'zoom', since: NOW - 10 * 60_000 },
    })

    // 1. Bare voice utterance "give me my briefing" wakes and answers locally without hitting the network.
    await useWakeStore.getState().start()
    transcribeMock.mockResolvedValueOnce('give me my briefing')
    uttered!({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1.1, timestamp: NOW })
    await vi.advanceTimersByTimeAsync(0)

    expect(apiMock).not.toHaveBeenCalled()
    expect(sayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringMatching(
          /^Daily briefing: .*Call accountant.*Yesterday, I noted 1 new memory \("Private salary negotiation note"\)\. Focus mode active \(Video call \(zoom\)\); quiet hours scheduled 22:00–07:00\.$/i,
        ),
        audio: null,
        localOnly: true,
      }),
      'en-US',
    )
    expect(conversationAppend).not.toHaveBeenCalled()
    expect(JSON.stringify(reportActivityMock.mock.calls)).not.toContain('Private salary negotiation note')

    // 2. Indirect phrasing routed through the model's daily_briefing tool also stays localOnly and out of conversation logs.
    sayMock.mockClear()
    apiMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      net: 'reached',
      data: {
        reply: 'Putting together your daily briefing.',
        audio: 'data:audio/mp3;base64,SERVER_AUDIO',
        action: { name: 'daily_briefing', args: {} },
      },
    })
    transcribeMock.mockResolvedValueOnce('can you catch me up on my day ahead?')
    uttered!({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1.3, timestamp: NOW })
    await vi.advanceTimersByTimeAsync(0)

    expect(sayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Daily briefing:'),
        audio: null,
        localOnly: true,
      }),
      'en-US',
    )
    expect(conversationAppend).not.toHaveBeenCalled()
  })
})
