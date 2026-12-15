import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_FOCUS } from '../../../../shared/focusTypes'
import type { DueReminder, Reminder } from '../../../../shared/reminderTypes'
import { useGreetingStore } from '../../state/greetingStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useScreenContextStore } from '../../state/screenContextStore'
import { DEFAULT_DAILY_BRIEFING, DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'
import ProactiveControls from '../../components/common/ProactiveControls'
import { canSpeakUnprompted, startReminderAlerts, stopReminderAlerts } from '../reminderAlerts'
import { startProactive, stopProactive, withProactivePermission } from '../proactive'
import { startFocusMode } from '../focusMode'

/**
 * Focus mode from the renderer's point of view: main reports what is in
 * front, and every automatic action — remarks, the briefing, the startup
 * greeting, screen watching, spoken reminders — holds until it is gone.
 */

const m = vi.hoisted(() => ({ ask: vi.fn(), say: vi.fn(), snapshot: vi.fn(), reflect: vi.fn(), engage: vi.fn() }))
vi.mock('../assistantService', () => ({ askSenti: m.ask }))
vi.mock('../systemInfo', () => ({ getSystemSnapshot: m.snapshot, describeSystem: vi.fn() }))
vi.mock('../greetingService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../greetingService')>()), deviceLang: () => 'en-US', say: m.say,
}))
vi.mock('../reflection', () => ({ reflect: m.reflect }))
vi.mock('../../state/wakeStore', async () => {
  const { create } = await import('zustand')
  return {
    useWakeStore: create(() => ({ state: 'listening', talking: false, hidden: false, detail: '', engage: m.engage })),
  }
})

const local = (hour: number, minute: number, second = 0) => new Date(2026, 0, 15, hour, minute, second)
const TICK = 30_000
const WARMUP = 3 * 60_000
const reply = { text: 'Want a hand?', audio: null, action: null }
const settings = useSettingsStore.getState
const focusCases = [
  ['fullscreen', 'chrome', 'Fullscreen app (chrome)'],
  ['call', 'zoom', 'Video call (zoom)'],
  ['presentation', 'powerpnt', 'Presentation (powerpnt)'],
  ['deep-work', 'code', 'Deep work (code)'],
] as const
const focus = (reason: typeof focusCases[number][0] | null, app: string | null = null) =>
  useSettingsStore.setState({ focusMode: { reason, app, since: reason ? 1 : 0 } })

let push: ((state: unknown) => void) | null
let duePing: (() => void) | null
let focusRead: unknown
const bridge = {
  activeWindow: vi.fn(),
  activityRecord: vi.fn(),
  hudShowProactive: vi.fn(),
  hudHide: vi.fn(),
  notifyProactive: vi.fn(),
  reminderList: vi.fn(),
  reminderTakeDue: vi.fn(),
  onReminderDue: vi.fn((cb: () => void) => {
    duePing = cb
    return () => { duePing = null }
  }),
  focusState: vi.fn(() => focusRead),
  onFocusState: vi.fn((cb: (state: unknown) => void) => {
    push = cb
    return () => { push = null }
  }),
}

function expectNoRemark() {
  expect(m.ask).not.toHaveBeenCalled()
  expect(bridge.hudShowProactive).not.toHaveBeenCalled()
  expect(m.say).not.toHaveBeenCalled()
  expect(useProactiveLogStore.getState().entries).toEqual([])
}

function expectHeld() {
  expect(bridge.activeWindow).not.toHaveBeenCalled()
  expectNoRemark()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(local(10, 0))
  vi.clearAllMocks()
  push = null
  duePing = null
  focusRead = null
  vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: () => null, removeItem: vi.fn() })
  vi.stubGlobal('window', { senti: bridge, setInterval, clearInterval, setTimeout, clearTimeout })
  useProactiveLogStore.setState({ entries: [] })
  useGreetingStore.getState().reset()
  useScreenContextStore.getState().reset()
  useSettingsStore.setState({
    permissions: { ...DEFAULT_PERMISSIONS, proactive: true },
    quietHours: { enabled: false, start: '22:00', end: '07:00' },
    proactivePolicySaveFailed: false,
    dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
    focusMode: { reason: null, app: null, since: 0 },
  })
  bridge.activeWindow.mockResolvedValue({ title: 'Practice puzzle', process: 'game' })
  bridge.hudShowProactive.mockReturnValue(true)
  bridge.notifyProactive.mockReturnValue(true)
  bridge.reminderList.mockResolvedValue([])
  bridge.reminderTakeDue.mockResolvedValue([])
  m.ask.mockResolvedValue(reply)
  m.say.mockResolvedValue(undefined)
  m.snapshot.mockResolvedValue(null)
  m.reflect.mockResolvedValue([])
  useWakeStore.setState({ state: 'listening', talking: false, hidden: false, detail: '' })
  vi.spyOn(useWakeStore, 'setState')
})

afterEach(() => {
  stopProactive()
  stopReminderAlerts()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('focus mode holds every proactive action', () => {
  it.each(focusCases)('does no work during %s, then resumes when it ends', async (reason, app) => {
    settings().setPermissions({ proactive: true })
    focus(reason, app)
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP + 6 * TICK)
    expectHeld()
    expect(m.reflect).not.toHaveBeenCalled()
    expect(m.snapshot).not.toHaveBeenCalled()

    // The meeting ends / the game closes: main reports it, and the next tick carries on.
    focus(null)
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.ask).toHaveBeenCalledOnce()
    expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
  })

  it('aborts a remark that is being spoken when a full-screen window takes over', async () => {
    settings().setPermissions({ proactive: true })
    vi.setSystemTime(local(10, 0))
    let finishSpeech!: () => void
    m.say.mockReturnValueOnce(new Promise<void>((resolve) => { finishSpeech = resolve }))
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.say).toHaveBeenCalledOnce()
    const signal: AbortSignal = m.say.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    expect(useWakeStore.getState()).toMatchObject({ state: 'speaking', detail: reply.text })

    focus('fullscreen', 'chrome')
    expect(signal.aborted).toBe(true)
    expect(bridge.hudHide).toHaveBeenCalledOnce()
    expect(useWakeStore.getState()).toMatchObject({ state: 'listening', detail: '' })
    finishSpeech()
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.say).toHaveBeenCalledTimes(1)

    // Once the window is gone, the ordinary cooldown still applies, then remarks continue.
    focus(null)
    await vi.advanceTimersByTimeAsync(13 * 60_000)
    expect(m.say).toHaveBeenCalledTimes(1)
    bridge.activeWindow.mockResolvedValue({ title: 'Tax spreadsheet', process: 'excel' })
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.say).toHaveBeenCalledTimes(2)
  })

  it('does not resume early when focus mode flickers off and back on within one tick', async () => {
    settings().setPermissions({ proactive: true })
    focus('call', 'zoom')
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    focus(null)
    focus('presentation', 'powerpnt')
    await vi.advanceTimersByTimeAsync(6 * TICK)
    expectHeld()
  })

  it.each([
    ['call', 'ms-teams'],
    ['deep-work', 'code'],
  ] as const)('holds a pending remark when %s starts while the reply is still coming', async (reason, app) => {
    settings().setPermissions({ proactive: true })
    let finish!: (value: typeof reply) => void
    m.ask.mockReturnValueOnce(new Promise<typeof reply>((resolve) => { finish = resolve }))
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.ask).toHaveBeenCalledOnce()
    focus(reason, app)
    finish(reply)
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.hudShowProactive).not.toHaveBeenCalled()
    expect(m.say).not.toHaveBeenCalled()
  })

  it.each(focusCases)('skips the startup greeting during %s without catching up afterwards', async (reason, app) => {
    focus(reason, app)
    startProactive()
    await withProactivePermission((signal, allowed) => useGreetingStore.getState().greet(signal, allowed))
    focus(null)
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.say).not.toHaveBeenCalled()
    expect(useProactiveLogStore.getState().entries).toEqual([])
  })

  it.each(focusCases)('holds a due daily briefing during %s and delivers it once focus ends', async (reason, app) => {
    const reminder: Reminder = { id: 'r', kind: 'reminder', text: 'call Priya', dueAt: local(15, 0).getTime(), createdAt: 1 }
    bridge.reminderList.mockResolvedValue([reminder])
    settings().setDailyBriefing({ enabled: true, time: '10:00' })
    focus(reason, app)
    startProactive()
    await vi.advanceTimersByTimeAsync(5 * TICK)
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expect(bridge.notifyProactive).not.toHaveBeenCalled()
    expect(settings().dailyBriefing.lastRunDate).toBeNull()

    focus(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.notifyProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    expect(settings().dailyBriefing.lastDeliveredDate).toBe('2026-01-15')
  })

  it('layers with quiet hours: each alone holds, and ending one while the other remains stays held', async () => {
    settings().setQuietHours({ enabled: true, start: '10:05', end: '10:10' })
    focus('fullscreen', 'chrome')
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP + 2 * TICK) // 10:04: focus mode alone
    expectHeld()
    await vi.advanceTimersByTimeAsync(3 * TICK) // 10:05:30 — quiet hours have started as well
    expectHeld()

    // Quiet hours end at 10:10 but the game is still running.
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expectHeld()

    focus(null)
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.say).toHaveBeenCalledOnce()
  })
})

describe('focus mode silences spoken reminders but requested notifications still arrive', () => {
  const due = (): DueReminder[] => [{
    reminder: { id: 'r', kind: 'reminder', text: 'take a break', dueAt: local(10, 0).getTime(), createdAt: 1 },
    firedAt: local(10, 0).getTime(), lateMs: 0, speak: true,
  }]

  it.each(focusCases)('handles a due reminder without speaking during %s', async (reason, app) => {
    focus(reason, app)
    expect(canSpeakUnprompted()).toBe(false)
    bridge.reminderTakeDue.mockResolvedValue(due())
    startReminderAlerts()
    await vi.advanceTimersByTimeAsync(5000)
    expect(bridge.reminderTakeDue).toHaveBeenCalled()
    expect(m.say).not.toHaveBeenCalled()
  })

  it.each(focusCases)('reads the next reminder once %s ends', async (reason, app) => {
    focus(reason, app)
    expect(canSpeakUnprompted()).toBe(false)
    startReminderAlerts()
    bridge.reminderTakeDue.mockResolvedValue(due())
    await vi.advanceTimersByTimeAsync(5000)
    expect(m.say).not.toHaveBeenCalled()

    focus(null)
    expect(canSpeakUnprompted()).toBe(true)
    bridge.reminderTakeDue.mockResolvedValue(due())
    duePing?.() // main announces the next one that comes due
    await vi.advanceTimersByTimeAsync(0)
    expect(m.say).toHaveBeenCalledOnce()
    expect(m.say.mock.calls[0][0].text).toBe('Reminder: take a break.')
  })

  it('stops a reminder it is reading when a call starts', async () => {
    const actual = await vi.importActual<typeof import('../greetingService')>('../greetingService')
    const voice = { name: 'Guy', lang: 'en-US', localService: true, default: true, voiceURI: 'guy' }
    const synth = Object.assign(new EventTarget(), {
      getVoices: () => [voice], speak: vi.fn(), cancel: vi.fn(),
    })
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      onend?: () => void
      onerror?: () => void
      voice?: unknown
      lang?: string
      rate?: number
      pitch?: number
      volume?: number
      constructor(_text: string) {}
    })
    Object.assign(window, { speechSynthesis: synth })
    m.say.mockImplementationOnce(actual.say)
    startReminderAlerts()
    bridge.reminderTakeDue.mockResolvedValue(due())
    await vi.advanceTimersByTimeAsync(5000)
    expect(synth.speak).toHaveBeenCalledOnce()
    expect(useWakeStore.getState()).toMatchObject({ state: 'speaking' })

    focus('call', 'zoom')
    expect(synth.cancel).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(useWakeStore.getState()).toMatchObject({ state: 'listening', detail: '' })
  })
})

describe('focus state from the main process', () => {
  it('holds proactive work from the pending snapshot through a call until the first settled clear', async () => {
    focusRead = { ...NO_FOCUS, pending: true }
    const stop = startFocusMode()
    try {
      startProactive()
      expect(settings().focusMode).toEqual(focusRead)
      expect(canSpeakUnprompted()).toBe(false)
      await vi.advanceTimersByTimeAsync(WARMUP + TICK)
      expectHeld()

      push?.({ reason: 'call', app: 'zoom', since: Date.now() })
      expect(settings().focusMode.reason).toBe('call')
      expect(canSpeakUnprompted()).toBe(false)
      await vi.advanceTimersByTimeAsync(TICK)
      expectHeld()
      expect(m.reflect).not.toHaveBeenCalled()
      expect(m.snapshot).not.toHaveBeenCalled()

      push?.(NO_FOCUS)
      expect(canSpeakUnprompted()).toBe(true)
      await vi.advanceTimersByTimeAsync(TICK)
      expect(m.ask).toHaveBeenCalledOnce()
      expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
      expect(m.say).toHaveBeenCalledOnce()
    } finally {
      stop()
    }
  })

  it('releases the proactive gate when pending clears without a change of reason', async () => {
    focusRead = { ...NO_FOCUS, pending: true }
    const stop = startFocusMode()
    try {
      startProactive()
      const action = vi.fn(async () => {})
      expect(settings().focusMode.reason).toBeNull()
      expect(canSpeakUnprompted()).toBe(false)
      await withProactivePermission(action)
      expect(action).not.toHaveBeenCalled()

      push?.(NO_FOCUS)
      expect(settings().focusMode).toEqual(NO_FOCUS)
      expect(canSpeakUnprompted()).toBe(true)
      await withProactivePermission(action)
      expect(action).toHaveBeenCalledOnce()
    } finally {
      stop()
    }
  })

  it('mirrors what main reports and stops with the app', () => {
    focusRead = { reason: 'fullscreen', app: 'chrome', since: 7 }
    const stop = startFocusMode()
    expect(settings().focusMode).toEqual({ reason: 'fullscreen', app: 'chrome', since: 7 })
    expect(push).toBeTypeOf('function')

    push?.({ reason: 'call', app: 'zoom', since: 9 })
    expect(settings().focusMode).toEqual({ reason: 'call', app: 'zoom', since: 9 })
    push?.({ reason: 'presentation', app: 'powerpnt', since: 11 })
    expect(settings().focusMode.reason).toBe('presentation')
    push?.({ reason: 'deep-work', app: 'code', since: 13 })
    expect(settings().focusMode).toEqual({ reason: 'deep-work', app: 'code', since: 13 })
    push?.({ reason: null, app: null, since: 0 })
    expect(settings().focusMode).toEqual({ reason: null, app: null, since: 0 })

    // Nothing crossing the bridge can invent a reason.
    push?.({ reason: 'meeting' })
    push?.('fullscreen')
    push?.(null)
    expect(settings().focusMode).toEqual({ reason: null, app: null, since: 0 })

    focusRead = { reason: 'call', app: 'teams', since: 1 }
    expect(startFocusMode()).toBe(stop) // already listening: no second subscription
    expect(bridge.onFocusState).toHaveBeenCalledTimes(1)

    stop()
    expect(push).toBeNull()
    expect(settings().focusMode).toEqual({ reason: null, app: null, since: 0 })
    const next = startFocusMode()
    expect(bridge.onFocusState).toHaveBeenCalledTimes(2)
    expect(settings().focusMode.reason).toBe('call')
    next()
  })

  it('reports no focus mode where there is no desktop bridge', () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval })
    focus('call', 'zoom')
    const stop = startFocusMode()
    expect(settings().focusMode).toEqual({ reason: null, app: null, since: 0 })
    stop()
  })

  it.each(focusCases)('feeds a late %s report straight into the running proactive service', async (reason, app) => {
    settings().setPermissions({ proactive: true })
    const stop = startFocusMode()
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.say).toHaveBeenCalledOnce()

    push?.({ reason, app, since: Date.now() })
    await vi.advanceTimersByTimeAsync(13 * 60_000 + 5 * TICK)
    expect(m.ask).toHaveBeenCalledOnce()
    expect(bridge.activeWindow).toHaveBeenCalledOnce() // nothing observed during focus mode

    push?.({ reason: null, app: null, since: 0 })
    bridge.activeWindow.mockResolvedValue({ title: 'Tax spreadsheet', process: 'excel' })
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.say).toHaveBeenCalledTimes(2)
    stop()
  })
})

describe('Settings says why proactive mode is paused', () => {
  const render = () => rawRender().replace(/<[^>]+>/g, '')
  const rawRender = () => {
    // A Zustand store created before React renders keeps its SSR snapshot; show the live one.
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
  /** The reasons shown, read from the markup; the caller's text has the tags stripped. */
  const reasonsIn = (_html: string) =>
    ['off', 'quiet', 'focus'].filter((kind) => rawRender().includes(`data-testid="proactive-pause-${kind}"`))

  beforeEach(() => {
    vi.setSystemTime(local(23, 30))
  })

  it('says Active when nothing holds it back', () => {
    const html = render()
    expect(reasonsIn(html)).toEqual([])
    expect(html).toContain('Active — Sentinel may speak first.')
    expect(html).not.toContain('Focus mode is detected automatically')
  })

  it('names a switched-off assistant as the only reason', () => {
    settings().setPermissions({ proactive: false })
    const html = render()
    expect(reasonsIn(html)).toEqual(['off'])
    expect(html).toContain('Switched off:')
    expect(html).toContain('Paused')
    expect(html).not.toContain('Active — Sentinel may speak first.')
  })

  it('names quiet hours while they are in force, with the time they end', () => {
    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    const html = render()
    expect(reasonsIn(html)).toEqual(['quiet'])
    expect(html).toContain('Quiet hours:')
    expect(html).toContain('Scheduled 22:00–07:00; resumes at 07:00 (local time).')

    vi.setSystemTime(local(7, 0)) // the end minute is itself outside quiet hours
    expect(reasonsIn(render())).toEqual([])
  })

  it.each(focusCases)('attributes the pause to auto-detected %s when that is the only reason', (reason, app, text) => {
    focus(reason, app)
    const html = render()
    expect(reasonsIn(html)).toEqual(['focus'])
    expect(html).toContain(`Focus mode: ${text}`)
    expect(html).toContain('Focus mode is detected automatically')
    expect(html).toContain('resumes on its own as soon as it ends')
    expect(html).not.toContain('Quiet hours:')
  })

  it('lists every reason at once when the schedule, the switch and a call all hold it', () => {
    settings().setPermissions({ proactive: false })
    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    focus('call', 'zoom')
    const html = render()
    expect(reasonsIn(html)).toEqual(['off', 'quiet', 'focus'])
    for (const text of [
      'Switched off:',
      'Quiet hours:',
      'resumes at 07:00',
      'Focus mode: Video call (zoom)',
    ]) {
      expect(html).toContain(text)
    }
    // Each reason keeps its own explanation; none stands in for another.
    expect(html).not.toContain('Focus mode: Quiet hours')
    expect(html).not.toContain('Quiet hours: Video call')

    // Turning the assistant back on leaves the two it cannot switch off.
    settings().setPermissions({ proactive: true })
    expect(reasonsIn(render())).toEqual(['quiet', 'focus'])
    // The call ends: quiet hours alone still hold it.
    focus(null)
    expect(reasonsIn(render())).toEqual(['quiet'])
    // Past 07:00 with everything else clear, it is live again.
    vi.setSystemTime(local(7, 0))
    expect(reasonsIn(render())).toEqual([])
  })

  it('says all day when quiet hours cover the whole day, and that focus mode is the reason when only it applies', () => {
    settings().setQuietHours({ enabled: true, start: '09:00', end: '09:00' })
    expect(render()).toContain('Scheduled for the whole day.')
    focus('presentation', 'powerpnt')
    expect(reasonsIn(render())).toEqual(['quiet', 'focus'])
  })
})
