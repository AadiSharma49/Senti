import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DueReminder, Reminder } from '../../../../shared/reminderTypes'
import { useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'
import { say } from '../greetingService'
import { canSpeakUnprompted, startReminderAlerts, stopReminderAlerts } from '../reminderAlerts'

/**
 * The spoken half of a reminder. The notification is main's job and has
 * already been shown by the time any of this runs; what is pinned here is when
 * Sentinel says it aloud as well — and, above all, when it must not.
 */

vi.mock('../greetingService', async importOriginal => ({
  ...await importOriginal<typeof import('../greetingService')>(), deviceLang: () => 'en-US', say: vi.fn(),
}))
vi.mock('../../state/wakeStore', async () => {
  const { create } = await import('zustand')
  return { useWakeStore: create(() => ({ state: 'listening', detail: '', talking: false, hidden: false })) }
})

const NOW = new Date(2026, 11, 9, 13, 0, 0).getTime()
const settings = useSettingsStore.getState

const reminder = (overrides: Partial<Reminder> = {}): Reminder => ({
  id: 'r-1', kind: 'reminder', text: 'take a break', dueAt: NOW, createdAt: NOW - 20 * 60_000, ...overrides,
})
const due = (overrides: Partial<DueReminder> = {}, of: Partial<Reminder> = {}): DueReminder => ({
  reminder: reminder(of), firedAt: NOW, lateMs: 0, speak: true, ...overrides,
})

describe('reminder alerts', () => {
  /** What main has fired and the renderer has not yet collected. */
  let waiting: DueReminder[]
  let notify: (() => void) | null
  const hudShow = vi.fn()
  const hudHide = vi.fn()
  const unsubscribe = vi.fn()
  const spoken = () => vi.mocked(say).mock.calls.map(([greeting]) => greeting.text)

  /** A reminder comes due in the main process, which pings the window. */
  async function fire(...items: DueReminder[]) {
    waiting.push(...items)
    notify?.()
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    waiting = []
    notify = null
    vi.clearAllMocks()
    vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: () => null, removeItem: vi.fn() })
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      senti: {
        onReminderDue: (listener: () => void) => {
          notify = listener
          return () => { notify = null; unsubscribe() }
        },
        reminderTakeDue: vi.fn(async () => waiting.splice(0)),
        hudShow,
        hudHide,
      },
    })
    vi.mocked(say).mockReset().mockResolvedValue(undefined)
    settings().setPermissions({ proactive: true })
    settings().setQuietHours({ enabled: false, start: '22:00', end: '07:00' })
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: false })
  })

  afterEach(() => {
    stopReminderAlerts()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('says a reminder aloud when it comes due and Sentinel may speak unprompted', async () => {
    startReminderAlerts()
    await fire(due())

    expect(say).toHaveBeenCalledTimes(1)
    expect(spoken()).toEqual(['Reminder: take a break.'])
    // Shown on the orb while it is said…
    expect(hudShow).toHaveBeenCalledTimes(1)
    expect(useWakeStore.getState()).toMatchObject({ state: 'speaking', detail: 'Reminder: take a break.' })

    // …and handed back exactly as it was found.
    await vi.advanceTimersByTimeAsync(5000)
    expect(useWakeStore.getState()).toMatchObject({ state: 'listening', detail: '' })
    expect(hudHide).toHaveBeenCalledTimes(1)
  })

  it('keeps it short: a timer and an alarm each get one line', async () => {
    startReminderAlerts()
    await fire(due({}, { kind: 'timer', text: '', durationMs: 10 * 60_000 }))
    await vi.advanceTimersByTimeAsync(5000)
    await fire(due({}, { kind: 'alarm', text: '', dueAt: new Date(2026, 11, 9, 7, 0, 0).getTime() }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(spoken()).toEqual(['Your 10 minute timer is done.', "It's 7:00 AM. This is your alarm."])
  })

  describe('stays silent — the notification stands on its own', () => {
    it('when the main process said not to speak', async () => {
      startReminderAlerts()
      await fire(due({ speak: false }))
      await vi.advanceTimersByTimeAsync(120_000)
      expect(say).not.toHaveBeenCalled()
      expect(hudShow).not.toHaveBeenCalled()
    })

    it('when "speak first" is switched off', async () => {
      settings().setPermissions({ proactive: false })
      expect(canSpeakUnprompted()).toBe(false)
      startReminderAlerts()
      await fire(due())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(say).not.toHaveBeenCalled()
      expect(hudShow).not.toHaveBeenCalled()
    })

    it('during quiet hours', async () => {
      settings().setQuietHours({ enabled: true, start: '12:00', end: '14:00' })
      expect(canSpeakUnprompted()).toBe(false)
      startReminderAlerts()
      await fire(due())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(say).not.toHaveBeenCalled()
    })

    it('when it was switched off while the reminder waited for a gap in the conversation', async () => {
      useWakeStore.setState({ state: 'working', talking: false })
      startReminderAlerts()
      await fire(due())
      settings().setPermissions({ proactive: false })
      useWakeStore.setState({ state: 'listening' })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(say).not.toHaveBeenCalled()
    })
  })

  it('reads out, soon after startup, what came due while the app was closed', async () => {
    // Fired by main on launch, before this window existed — so no event will arrive for it.
    waiting.push(
      due({ lateMs: 2 * 60 * 60_000, firedAt: new Date(2026, 11, 9, 17, 0, 0).getTime() }, {
        text: 'call Xavier', dueAt: new Date(2026, 11, 9, 15, 0, 0).getTime(),
      })
    )
    startReminderAlerts()
    await vi.advanceTimersByTimeAsync(3000)
    expect(say).not.toHaveBeenCalled() // the app is still settling
    await vi.advanceTimersByTimeAsync(1000)
    expect(spoken()).toEqual(['You had a reminder at 3:00 PM: call Xavier.'])
  })

  it('waits for a gap rather than talking over a conversation', async () => {
    useWakeStore.setState({ state: 'working', talking: true })
    startReminderAlerts()
    await fire(due())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(say).not.toHaveBeenCalled()

    useWakeStore.setState({ state: 'listening', talking: false })
    await vi.advanceTimersByTimeAsync(500)
    expect(spoken()).toEqual(['Reminder: take a break.'])
  })

  it('leaves it to the notification when no gap comes', async () => {
    useWakeStore.setState({ state: 'working', talking: true })
    startReminderAlerts()
    await fire(due())
    await vi.advanceTimersByTimeAsync(91_000)
    useWakeStore.setState({ state: 'listening', talking: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(say).not.toHaveBeenCalled()
  })

  it('stops the moment you start talking', async () => {
    let signal: AbortSignal | undefined
    let stillAllowed: (() => boolean) | undefined
    vi.mocked(say).mockImplementation((_greeting, _lang, abort, allowed) => {
      signal = abort
      stillAllowed = allowed
      return new Promise(() => {})
    })
    startReminderAlerts()
    await fire(due())
    expect(signal?.aborted).toBe(false)
    expect(stillAllowed?.()).toBe(true)

    useWakeStore.setState({ talking: true })
    expect(signal?.aborted).toBe(true)
    expect(stillAllowed?.()).toBe(false)
  })

  it('is heard but not shown when Sentinel has been dismissed', async () => {
    useWakeStore.setState({ hidden: true })
    startReminderAlerts()
    await fire(due())
    await vi.advanceTimersByTimeAsync(5000)
    expect(spoken()).toEqual(['Reminder: take a break.'])
    expect(hudShow).not.toHaveBeenCalled()
    expect(hudHide).not.toHaveBeenCalled()
    expect(useWakeStore.getState()).toMatchObject({ state: 'listening', detail: '' })
  })

  it('says several one after another, in the order they fired, each once', async () => {
    startReminderAlerts()
    await fire(due({}, { id: 'a', text: 'take a break' }), due({}, { id: 'b', text: 'call the bank' }))
    expect(spoken()).toEqual(['Reminder: take a break.'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(spoken()).toEqual(['Reminder: take a break.', 'Reminder: call the bank.'])
    // Nothing is left to collect, so another ping says nothing more.
    await fire()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(say).toHaveBeenCalledTimes(2)
  })

  it('stops listening and drops what was queued when the app shuts the service down', async () => {
    useWakeStore.setState({ state: 'working', talking: true })
    startReminderAlerts()
    await fire(due())
    stopReminderAlerts()
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    useWakeStore.setState({ state: 'listening', talking: false })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(say).not.toHaveBeenCalled()
  })

  it('does nothing, and throws nothing, where there is no desktop bridge', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    startReminderAlerts()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(say).not.toHaveBeenCalled()
  })
})
