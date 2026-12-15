import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_FOCUS, type ForegroundWindow } from '../../../shared/focusTypes'
import { describeMoment, type DueReminder, type Reminder } from '../../../shared/reminderTypes'

/**
 * Reminders and timers from the spoken phrase to the notification — across a
 * restart of the app.
 *
 * Electron is mocked at its boundary (IPC, the Notification class, the app
 * lifecycle). Everything between is the real code: the phrase matcher and time
 * parser, the preload bridge, main's IPC handlers, the scheduler and the file
 * it keeps in userData. "Restarting the app" is what it is in production: the
 * old process stops (its `before-quit` runs and its timers are gone), and a
 * fresh copy of main is loaded against the same userData folder.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const mocks = vi.hoisted(() => ({
  userData: '',
  api: null as unknown,
  handlers: new Map<string, Handler>(),
  syncHandlers: new Map<string, Handler>(),
  appEvents: new Map<string, ((event: unknown) => void)[]>(),
  toasts: [] as { title: string; body: string }[],
  probeForegroundWindow: vi.fn(async (): Promise<ForegroundWindow | null> => null),
}))
vi.mock('../focusMonitor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../focusMonitor')>()),
  probeForegroundWindow: mocks.probeForegroundWindow,
}))
vi.mock('electron', () => {
  class Notification {
    static isSupported = () => true
    constructor(private readonly options: { title: string; body: string }) {}
    on() { return this }
    show() { mocks.toasts.push(this.options) }
  }
  const electron = {
    app: {
      getPath: (name: string) => (name === 'userData' ? mocks.userData : path.join(mocks.userData, name)),
      requestSingleInstanceLock: () => true,
      on: (event: string, fn: (event: unknown) => void) => {
        mocks.appEvents.set(event, [...(mocks.appEvents.get(event) ?? []), fn])
      },
      isReady: () => true,
      // The window, tray and updater never come up here; reminders must not need them.
      whenReady: () => new Promise(() => {}),
    },
    screen: { getAllDisplays: () => [] },
    powerMonitor: { getSystemIdleTime: () => 0 },
    ipcMain: {
      handle: (channel: string, fn: Handler) => void mocks.handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => void mocks.syncHandlers.set(channel, fn),
    },
    ipcRenderer: {
      invoke: (channel: string, ...args: unknown[]) =>
        Promise.resolve().then(() => {
          const handler = mocks.handlers.get(channel)
          if (!handler) throw new Error(`No handler for ${channel}`)
          return handler({}, ...args)
        }),
      sendSync: (channel: string, ...args: unknown[]) => {
        const event = { returnValue: undefined, senderFrame: { url: 'http://127.0.0.1:47615/index.html' } }
        mocks.syncHandlers.get(channel)!(event, ...args)
        return event.returnValue
      },
      on: () => {},
      removeListener: () => {},
    },
    contextBridge: { exposeInMainWorld: (_: string, bridge: unknown) => void (mocks.api = bridge) },
    Notification,
  }
  return { default: electron, ...electron }
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Wednesday 9 December 2026, 1:00 PM local time. */
const START = new Date(2026, 11, 9, 13, 0, 0).getTime()

describe('reminders and timers', () => {
  let bridge: Window['senti']
  const file = () => path.join(mocks.userData, 'reminders.json')
  const onDisk = (): Reminder[] => (fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf8')) : [])
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  }

  /** Start the app: a fresh main process and a fresh renderer bridge, on whatever is in userData. */
  async function launch() {
    vi.resetModules()
    mocks.handlers.clear()
    mocks.syncHandlers.clear()
    mocks.appEvents.clear()
    await import('../main')
    await import('../preload')
    bridge = mocks.api as Window['senti']
    vi.stubGlobal('window', { senti: bridge, localStorage, setTimeout, clearTimeout })
    vi.stubGlobal('localStorage', localStorage)
  }

  /** Quit the app. Nothing of the old process may be left running. */
  function quit() {
    for (const handler of mocks.appEvents.get('before-quit') ?? []) handler({ preventDefault: () => {} })
    expect(vi.getTimerCount()).toBe(0)
  }

  /** Say something to Sentinel, exactly as a voice turn delivers it. */
  async function say(phrase: string): Promise<string | undefined> {
    const { answerLocalCommand } = await import('../../src/services/localCommands')
    return (await answerLocalCommand(phrase))?.text
  }

  const allowSpeech = (enabled: boolean, quiet = false) =>
    bridge.saveProactivePolicy({ enabled, quietHours: { enabled: quiet, start: '00:00', end: '23:59' } })

  beforeEach(async () => {
    mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-reminders-'))
    mocks.toasts.length = 0
    mocks.probeForegroundWindow.mockReset().mockResolvedValue(null)
    storage.clear()
    storage.set('senti:language', 'en-US')
    vi.useFakeTimers()
    vi.setSystemTime(START)
    await launch()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    fs.rmSync(mocks.userData, { recursive: true, force: true })
  })

  describe('surviving a restart', () => {
    it('fires a reminder that was set before the app was closed and reopened', async () => {
      expect(await say('remind me to take a break in 20 minutes')).toBe("Okay — I'll remind you to take a break in 20 minutes.")
      // It is on disk the moment it is confirmed — not only in the running app.
      expect(onDisk()).toMatchObject([{ kind: 'reminder', text: 'take a break', dueAt: START + 20 * MINUTE }])

      await vi.advanceTimersByTimeAsync(5 * MINUTE)
      quit()
      await launch()

      // Still listed after the restart, with the same due time.
      expect(await bridge.reminderList()).toMatchObject([{ text: 'take a break', dueAt: START + 20 * MINUTE }])

      await vi.advanceTimersByTimeAsync(15 * MINUTE - 1000)
      expect(mocks.toasts).toEqual([]) // one second early: nothing yet

      await vi.advanceTimersByTimeAsync(1000)
      expect(mocks.toasts).toEqual([{ title: 'Reminder', body: 'Take a break.' }])
      // Handed to the renderer to say aloud — once.
      const due = await bridge.reminderTakeDue()
      expect(due).toMatchObject([{ reminder: { text: 'take a break' }, lateMs: 0 }])
      expect(await bridge.reminderTakeDue()).toEqual([])

      // Gone once it has fired: it cannot fire again, now or after another restart.
      expect(await bridge.reminderList()).toEqual([])
      expect(onDisk()).toEqual([])
      quit()
      await launch()
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(mocks.toasts).toHaveLength(1)
    })

    it('fires on the next launch when it came due while the app was closed, and says it was missed', async () => {
      expect(await say('remind me at 3pm to call Xavier')).toBe("Okay — I'll remind you to call Xavier at 3:00 PM.")
      const dueAt = new Date(2026, 11, 9, 15, 0, 0).getTime()
      expect(onDisk()).toMatchObject([{ text: 'call Xavier', dueAt }])

      quit()
      // Closed from 1 PM until 5:30 PM — straight through the 3 PM reminder.
      vi.setSystemTime(new Date(2026, 11, 9, 17, 30, 0))
      expect(mocks.toasts).toEqual([])
      await launch()

      const firedAt = Date.now()
      expect(mocks.toasts).toEqual([
        { title: 'Missed reminder', body: `Call Xavier — was due ${describeMoment(dueAt, firedAt)}.` },
      ])
      expect(await bridge.reminderTakeDue()).toMatchObject([
        { reminder: { text: 'call Xavier', dueAt }, lateMs: 2.5 * HOUR },
      ])
      expect(await bridge.reminderList()).toEqual([])
      expect(onDisk()).toEqual([])
    })

    it('keeps several through a restart and fires each at its own time', async () => {
      expect(await say('set a timer for 10 minutes')).toBe('Timer set for 10 minutes.')
      expect(await say('remind me in an hour to check the oven')).toBe("Okay — I'll remind you to check the oven in 1 hour.")
      quit()
      await launch()

      await vi.advanceTimersByTimeAsync(10 * MINUTE)
      expect(mocks.toasts).toEqual([{ title: 'Timer done', body: 'Your 10 minute timer is done.' }])
      expect(await bridge.reminderList()).toMatchObject([{ text: 'check the oven' }])

      await vi.advanceTimersByTimeAsync(50 * MINUTE)
      expect(mocks.toasts[1]).toEqual({ title: 'Reminder', body: 'Check the oven.' })
      expect(mocks.toasts).toHaveLength(2)
    })

    it('fires at the right wall-clock time even when the PC slept through part of the wait', async () => {
      await say('remind me in 2 hours to stretch')
      // Asleep: the clock moves on, the process's timers do not.
      vi.setSystemTime(START + 3 * HOUR)
      expect(mocks.toasts).toEqual([])
      // Awake again — the scheduler looks at the real time within its next short sleep.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mocks.toasts).toMatchObject([{ title: 'Missed reminder' }])
    })
  })

  describe('cancelling', () => {
    it('never fires a reminder that was cancelled by voice', async () => {
      await say('set a timer for 10 minutes')
      expect(await bridge.reminderList()).toHaveLength(1)

      expect(await say('cancel the timer')).toBe('Okay — cancelled your 10 minute timer.')
      expect(await bridge.reminderList()).toEqual([])
      expect(onDisk()).toEqual([])
      // Nothing is left waiting to go off.
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(mocks.toasts).toEqual([])
      expect(await bridge.reminderTakeDue()).toEqual([])
    })

    it('never fires a cancelled reminder after a restart either', async () => {
      await say('remind me in 30 minutes to call the bank')
      const [{ id }] = await bridge.reminderList()
      // The Settings list and the tray menu cancel by id, through the same handler.
      expect(await bridge.reminderCancel(id)).toBe(true)

      quit()
      await launch()
      expect(await bridge.reminderList()).toEqual([])
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(mocks.toasts).toEqual([])
      expect(await bridge.reminderTakeDue()).toEqual([])
    })

    it('cancels only the one that was named, and the others still fire', async () => {
      await say('remind me in 20 minutes to take a break')
      await say('remind me at 3pm to call Xavier')
      await say('set a pasta timer for 12 minutes')

      expect(await say('cancel the reminder to call Xavier')).toBe('Okay — cancelled your “call Xavier” reminder.')
      expect((await bridge.reminderList()).map((r) => r.text)).toEqual(['pasta', 'take a break'])

      await vi.advanceTimersByTimeAsync(4 * HOUR)
      expect(mocks.toasts).toEqual([
        { title: 'Timer done', body: 'Your pasta timer is done.' },
        { title: 'Reminder', body: 'Take a break.' },
      ])
    })

    it('asks which one rather than guessing when several could be meant, and cancels nothing', async () => {
      await say('remind me in 20 minutes to take a break')
      await say('remind me at 3pm to call Xavier')

      const reply = await say('cancel my reminder')
      expect(reply).toBe(
        'You have 2 reminders: Take a break at 1:20 PM; Call Xavier at 3:00 PM. Which one should I cancel?'
      )
      expect(await bridge.reminderList()).toHaveLength(2)

      expect(await say('cancel all my reminders')).toBe('Okay — cancelled all 2 reminders.')
      expect(await bridge.reminderList()).toEqual([])
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(mocks.toasts).toEqual([])
    })

    it('reports a reminder that is already gone as not cancelled', async () => {
      expect(await bridge.reminderCancel('no-such-id')).toBe(false)
      expect(await say('cancel the timer')).toBe("You don't have any timers to cancel.")
    })
  })

  describe('a time that was not understood', () => {
    const UNCLEAR = [
      // no time at all
      'remind me to call Sam',
      'remind me',
      'set a timer',
      'set a timer for the eggs',
      // a number with no unit — minutes? hours? o'clock?
      'remind me in 20 to stretch',
      'set a timer for 10',
      // vague
      'remind me later',
      'remind me soon to call mom',
      'remind me in a while',
      'remind me in a few minutes to check the oven',
      'remind me tomorrow to call mom',
      'remind me next week to renew the domain',
      'remind me after lunch to call the bank',
      // not a real time
      'remind me at 25:00 to sleep',
      'remind me at 13pm to eat',
      'remind me at 7:75 to leave',
      'set a timer for zero minutes',
      // two different times
      'remind me at 3 in 20 minutes to call',
      'remind me tomorrow at 3pm on friday to call',
      // a date or a repeat, which a one-off reminder cannot express
      'remind me on december 12th at 3pm to call',
      'remind me every day at 9 to take my pills',
      // already gone
      'remind me today at 9am to send the report',
      // morning or evening?
      'remind me tomorrow at 8 to pack',
    ]

    it.each(UNCLEAR)('answers %j with "I didn\'t catch when" and schedules nothing', async (phrase) => {
      const reply = await say(phrase)
      expect(reply).toMatch(/^I didn't catch when\b/)
      expect(await bridge.reminderList()).toEqual([])
      expect(onDisk()).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('never fires anything for any of them, however long you wait', async () => {
      for (const phrase of UNCLEAR) await say(phrase)
      await vi.advanceTimersByTimeAsync(400 * 24 * HOUR)
      expect(mocks.toasts).toEqual([])
      expect(await bridge.reminderTakeDue()).toEqual([])
    })

    it('says what it needs, so the next try works', async () => {
      expect(await say('remind me to call Sam')).toBe(
        "I didn't catch when. Give me a time, like “in 20 minutes” or “at 3 PM”."
      )
      expect(await say('set a timer')).toBe("I didn't catch when. How long should the timer run?")
      expect(await say('remind me tomorrow at 8 to pack')).toBe(
        "I didn't catch when — 8 in the morning, or 8 in the evening?"
      )
      expect(await say('remind me tomorrow at 8 in the morning to pack')).toBe(
        "Okay — I'll remind you to pack tomorrow at 8:00 AM."
      )
    })

    it('refuses a garbage time in main too, whatever the renderer sends', async () => {
      const add = (request: unknown) => bridge.reminderAdd(request as never)
      expect(await add({ kind: 'reminder', text: 'x', dueAt: Number.NaN })).toEqual({ ok: false, reason: 'invalid' })
      expect(await add({ kind: 'reminder', text: 'x', dueAt: 'soon' })).toEqual({ ok: false, reason: 'invalid' })
      expect(await add({ kind: 'nonsense', text: 'x', dueAt: START + MINUTE })).toEqual({ ok: false, reason: 'invalid' })
      expect(await add({ kind: 'reminder', text: 'x', dueAt: START - MINUTE })).toEqual({ ok: false, reason: 'past' })
      expect(await add({ kind: 'reminder', text: 'x', dueAt: START + 400 * 24 * HOUR })).toEqual({ ok: false, reason: 'too-far' })
      expect(await add(null)).toEqual({ ok: false, reason: 'invalid' })
      expect(await bridge.reminderList()).toEqual([])
      expect(fs.existsSync(file())).toBe(false)
    })

    it('ignores damaged entries in the file instead of firing them', async () => {
      const good: Reminder = { id: 'good', kind: 'reminder', text: 'water the plants', dueAt: START + 30 * MINUTE, createdAt: START }
      quit()
      fs.writeFileSync(file(), JSON.stringify([
        good,
        { id: 'no-time', kind: 'reminder', text: 'broken' },
        { id: 'bad-time', kind: 'reminder', text: 'broken', dueAt: 'tomorrow', createdAt: START },
        { id: 'good', kind: 'timer', text: 'duplicate id', dueAt: START + MINUTE, createdAt: START },
        'not even an object',
      ]))
      await launch()
      expect(await bridge.reminderList()).toEqual([good])
      await vi.advanceTimersByTimeAsync(24 * HOUR)
      expect(mocks.toasts).toEqual([{ title: 'Reminder', body: 'Water the plants.' }])
    })
  })

  describe('listing', () => {
    it('reads out what is pending, soonest first', async () => {
      expect(await say('what reminders do I have')).toBe('You have no reminders set.')
      await say('remind me at 3pm to call Xavier')
      await say('set a timer for 10 minutes')
      await vi.advanceTimersByTimeAsync(4 * MINUTE)

      expect(await say('do I have any reminders or timers')).toBe(
        'You have 2 coming up: 10 minute timer with 6 minutes left; Call Xavier at 3:00 PM.'
      )
      expect(await say('how much time is left on the timer')).toBe(
        'You have one timer: 10 minute timer with 6 minutes left.'
      )
    })
  })

  describe('when the model did the listening (set_reminder)', () => {
    const act = async (args: Record<string, unknown>) => {
      const { runAction } = await import('../../src/services/actions')
      return runAction({ name: 'set_reminder', args })
    }

    it('schedules a time that was passed on as it was said', async () => {
      expect(await act({ kind: 'reminder', task: 'call Priya', when: 'in 20 minutes' })).toBe(
        "Okay — I'll remind you in 20 minutes: call Priya."
      )
      expect(await act({ kind: 'timer', when: '10 minutes' })).toBe('Timer set for 10 minutes.')
      expect(await act({ kind: 'alarm', when: 'tomorrow at 7am' })).toBe('Alarm set for tomorrow at 7:00 AM.')
      expect(onDisk()).toMatchObject([
        { kind: 'timer', dueAt: START + 10 * MINUTE },
        { kind: 'reminder', text: 'call Priya', dueAt: START + 20 * MINUTE },
        { kind: 'alarm', dueAt: new Date(2026, 11, 10, 7, 0, 0).getTime() },
      ])

      await vi.advanceTimersByTimeAsync(20 * MINUTE)
      expect(mocks.toasts).toEqual([
        { title: 'Timer done', body: 'Your 10 minute timer is done.' },
        { title: 'Reminder', body: 'Call Priya.' },
      ])
    })

    // A model asked for a time will always produce one. Only what parses as a time is accepted.
    it.each([
      [{ task: 'call Priya' }],
      [{ task: 'call Priya', when: '' }],
      [{ task: 'call Priya', when: 'soon' }],
      [{ task: 'call Priya', when: 'later today' }],
      [{ task: 'call Priya', when: 'next week' }],
      [{ task: 'call Priya', when: 'in 20' }],
      [{ task: 'call Priya', when: 'at 25:00' }],
      [{ task: 'call Priya', when: '2026-12-09T15:00:00Z' }],
      [{ task: 'call Priya', when: 1765292400000 }],
      [{ task: 'call Priya', when: 'in 20 minutes or at 3pm' }],
      [{ task: 'call Priya', when: 'today at 9am' }],
      [{ kind: 'timer', when: 'for the eggs' }],
    ])('refuses %j with "I didn\'t catch when" and schedules nothing', async (args) => {
      expect(await act(args)).toMatch(/^I didn't catch when\b/)
      expect(await bridge.reminderList()).toEqual([])
      expect(onDisk()).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  describe('whether it may be said aloud', () => {
    const fire = async (): Promise<DueReminder[]> => {
      await say('set a timer for 1 minute')
      await vi.advanceTimersByTimeAsync(MINUTE)
      return bridge.reminderTakeDue()
    }

    it('is spoken when Sentinel may speak unprompted', async () => {
      expect(allowSpeech(true)).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(bridge.focusState()).toEqual(NO_FOCUS)
      expect(await fire()).toMatchObject([{ speak: true }])
      expect(mocks.toasts).toHaveLength(1)
    })

    it('shows the requested timer without speaking when Zoom is in the foreground', async () => {
      mocks.probeForegroundWindow.mockResolvedValue({
        title: 'Zoom Meeting', process: 'Zoom', className: 'ZPLevelView',
        rect: { x: 0, y: 0, width: 1280, height: 720 },
      })
      expect(allowSpeech(true)).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(bridge.focusState()?.reason).toBe('call')
      expect(await fire()).toMatchObject([{ reminder: { kind: 'timer' }, speak: false }])
      expect(mocks.toasts).toEqual([{ title: 'Timer done', body: 'Your 1 minute timer is done.' }])
    })

    it('is a notification only when speaking first is switched off or it is quiet hours', async () => {
      expect(allowSpeech(false)).toBe(true)
      expect(await fire()).toMatchObject([{ speak: false }])
      expect(allowSpeech(true, true)).toBe(true)
      expect(await fire()).toMatchObject([{ speak: false }])
      // The visible notification is shown either way.
      expect(mocks.toasts).toHaveLength(2)
    })
  })
})
