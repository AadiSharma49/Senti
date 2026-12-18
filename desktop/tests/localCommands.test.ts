import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerLocalCommand, CASUAL_REPLIES, matchLocalCommand, type LocalCommand } from '../src/services/localCommands'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

// The local fast-path must never reach the network — assert it directly.
const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../src/services/api', () => ({ api: apiMock }))

function stubSenti(senti: Record<string, unknown>) {
  vi.stubGlobal('window', { senti, setTimeout, clearTimeout })
}

const ACCEPTS: [string, LocalCommand][] = [
  // --- time ---
  ['what time is it', { kind: 'time' }],
  ["what's the time", { kind: 'time' }],
  ['whats the time', { kind: 'time' }],
  ['WHAT TIME IS IT??', { kind: 'time' }],
  ['  the current time  ', { kind: 'time' }],
  ['what time is it now', { kind: 'time' }],
  ['tell me the time', { kind: 'time' }],
  ['please tell me the time', { kind: 'time' }],
  ['can you tell me what time it is', { kind: 'time' }],
  ['could you tell me the time', { kind: 'time' }],
  ['have you got the time', { kind: 'time' }],
  ['do you have the time', { kind: 'time' }],
  ['got the time', { kind: 'time' }],
  ['time please', { kind: 'time' }],
  // --- date ---
  ["what's the date", { kind: 'date' }],
  ['what is the date today', { kind: 'date' }],
  ['the current date', { kind: 'date' }],
  ['tell me the date', { kind: 'date' }],
  ["what's today's date", { kind: 'date' }],
  ['what day is it today', { kind: 'date' }],
  ['what day is it', { kind: 'date' }],
  ['what day of the week is it', { kind: 'date' }],
  // --- battery ---
  ['battery', { kind: 'battery' }],
  ["what's my battery", { kind: 'battery' }],
  ['what is my battery percentage', { kind: 'battery' }],
  ['what is the battery level', { kind: 'battery' }],
  ['battery level', { kind: 'battery' }],
  ["how's my battery", { kind: 'battery' }],
  ['how is my battery', { kind: 'battery' }],
  ['how much battery do I have', { kind: 'battery' }],
  ['how much battery is left', { kind: 'battery' }],
  // --- volume ---
  ['volume', { kind: 'volume' }],
  ['what is the volume', { kind: 'volume' }],
  ["what's my volume level", { kind: 'volume' }],
  ['what is the volume set to', { kind: 'volume' }],
  ['the volume', { kind: 'volume' }],
  ['how loud is it', { kind: 'volume' }],
  ['how high is the sound', { kind: 'volume' }],
  ['tell me the volume', { kind: 'volume' }],
  // --- open / close app ---
  ['open chrome', { kind: 'open_app', app: 'chrome' }],
  ['open the calculator', { kind: 'open_app', app: 'calculator' }],
  ['open up notepad', { kind: 'open_app', app: 'notepad' }],
  ['launch spotify', { kind: 'open_app', app: 'spotify' }],
  ['start the terminal', { kind: 'open_app', app: 'terminal' }],
  ['bring up the calculator', { kind: 'open_app', app: 'calculator' }],
  ['close discord', { kind: 'close_app', app: 'discord' }],
  ['close the browser', { kind: 'close_app', app: 'browser' }],
  ['quit spotify', { kind: 'close_app', app: 'spotify' }],
  ['kill chrome', { kind: 'close_app', app: 'chrome' }],
  ['exit notepad', { kind: 'close_app', app: 'notepad' }],
  // --- the quick-command palette, before "open …" can read "quick commands" as an app ---
  ['quick command', { kind: 'quick_command' }],
  ['quick commands', { kind: 'quick_command' }],
  ['open quick commands', { kind: 'quick_command' }],
  ['show the command palette', { kind: 'quick_command' }],
  ['command palette', { kind: 'quick_command' }],
  ['quick command, please', { kind: 'quick_command' }],
  // --- screenshot, in the phrasing people actually use ---
  ['take a screenshot', { kind: 'screenshot' }],
  ['take a screenshot of my screen', { kind: 'screenshot' }],
  ['take a screenshot of the screen', { kind: 'screenshot' }],
  ['grab my screen', { kind: 'screenshot' }],
  ['grab the screen', { kind: 'screenshot' }],
  ['grab a screenshot of the display', { kind: 'screenshot' }],
  ['screenshot this', { kind: 'screenshot' }],
  ['screenshot it', { kind: 'screenshot' }],
  ['screenshot my screen', { kind: 'screenshot' }],
  ['screenshot', { kind: 'screenshot' }],
  ['take a quick screenshot', { kind: 'screenshot' }],
  ['snap a screenshot', { kind: 'screenshot' }],
  ['capture the screen', { kind: 'screenshot' }],
  ['take a screen capture', { kind: 'screenshot' }],
  ['save a screenshot', { kind: 'screenshot' }],
  ['take a picture of my screen', { kind: 'screenshot' }],
  ['take a snapshot of my desktop', { kind: 'screenshot' }],
  ['screenshot again', { kind: 'screenshot' }],
  ['can you take a screenshot', { kind: 'screenshot' }],
  ['could you please grab my screen', { kind: 'screenshot' }],
  ['please take a screenshot', { kind: 'screenshot' }],
  ['take a screenshot please', { kind: 'screenshot' }],
  ['take a screenshot, please', { kind: 'screenshot' }],
  ['take a screenshot?', { kind: 'screenshot' }],
  ['screenshot this, senti', { kind: 'screenshot' }],
  // --- one-line remarks that are conversation, not a task ---
  ['thanks', { kind: 'casual', mood: 'thanks' }],
  ['Thank you', { kind: 'casual', mood: 'thanks' }],
  ['thanks a lot', { kind: 'casual', mood: 'thanks' }],
  ['thanks so much', { kind: 'casual', mood: 'thanks' }],
  ['thanks again', { kind: 'casual', mood: 'thanks' }],
  ['thx', { kind: 'casual', mood: 'thanks' }],
  ['cheers', { kind: 'casual', mood: 'thanks' }],
  ['much appreciated', { kind: 'casual', mood: 'thanks' }],
  ['I appreciate it', { kind: 'casual', mood: 'thanks' }],
  ['thanks man', { kind: 'casual', mood: 'thanks' }],
  ['thanks bro', { kind: 'casual', mood: 'thanks' }],
  ['ok thanks', { kind: 'casual', mood: 'thanks' }],
  ['that was helpful', { kind: 'casual', mood: 'thanks' }],
  ['nice', { kind: 'casual', mood: 'praise' }],
  ['nice one', { kind: 'casual', mood: 'praise' }],
  ['nice work', { kind: 'casual', mood: 'praise' }],
  ['good job', { kind: 'casual', mood: 'praise' }],
  ['great work', { kind: 'casual', mood: 'praise' }],
  ['well done', { kind: 'casual', mood: 'praise' }],
  ['awesome', { kind: 'casual', mood: 'praise' }],
  ['perfect', { kind: 'casual', mood: 'praise' }],
  ['very nice', { kind: 'casual', mood: 'praise' }],
  ["that's great", { kind: 'casual', mood: 'praise' }],
  ['it worked', { kind: 'casual', mood: 'praise' }],
  ['that did the trick', { kind: 'casual', mood: 'praise' }],
  ['worked like a charm', { kind: 'casual', mood: 'praise' }],
  ['exactly what I needed', { kind: 'casual', mood: 'praise' }],
  ['you rock', { kind: 'casual', mood: 'praise' }],
  ['lol', { kind: 'casual', mood: 'laugh' }],
  ['lmao', { kind: 'casual', mood: 'laugh' }],
  ['haha', { kind: 'casual', mood: 'laugh' }],
  ['hahahaha', { kind: 'casual', mood: 'laugh' }],
  ['rofl', { kind: 'casual', mood: 'laugh' }],
  ['lol thanks', { kind: 'casual', mood: 'laugh' }],
  // --- recent changes (memories / macros / reminders) ---
  ['what have you learned about me lately', { kind: 'recent_changes', window: 'week', fullList: false }],
  ['what did we set up this week', { kind: 'recent_changes', window: 'week', fullList: false }],
  ['what changed recently', { kind: 'recent_changes', window: 'week', fullList: false }],
  ['what changed today', { kind: 'recent_changes', window: 'today', fullList: false }],
  ['what changed yesterday', { kind: 'recent_changes', window: 'yesterday', fullList: false }],
  ['what did you learn about me today', { kind: 'recent_changes', window: 'today', fullList: false }],
  ['what did we set up this week, show me the full list', { kind: 'recent_changes', window: 'week', fullList: true }],
  ['show me the full list of what changed today', { kind: 'recent_changes', window: 'today', fullList: true }],
  // --- on-demand daily briefing ---
  ['give me my briefing', { kind: 'daily_briefing' }],
  ['Give me my daily briefing!', { kind: 'daily_briefing' }],
  ['give me my morning briefing', { kind: 'daily_briefing' }],
  ["what's my briefing", { kind: 'daily_briefing' }],
  ['read me my briefing', { kind: 'daily_briefing' }],
  ['brief me', { kind: 'daily_briefing' }],
]

/**
 * The heart of the fast path: things that SOUND like the local questions but
 * are not. Every one of these must fall through to the normal LLM flow —
 * answering "how much time is left" with the wall clock would be a bug, and
 * answering "turn the volume up" with "the volume is 40%" would ignore the
 * instruction entirely.
 */
const REJECTS = [
  // time-shaped, but not asking for the clock
  'what time does the meeting start',
  'what time is good for you',
  'what time is the flight',
  'what is the time complexity of this algorithm',
  'how much time is left',
  'how long will it take',
  "it's time for lunch",
  'is it time to wake up yet',
  'best time to visit italy',
  'we are out of time',
  // reminder- and timer-shaped, but not asking Sentinel to set, list or cancel one
  'remind me what he said',
  'remind me how to do this',
  'remind me of that song',
  'in that case remind me what the plan was',
  'how do I set a timer on my phone',
  'what is a timer',
  'the timer is annoying',
  'does windows have a timer app',
  'I set a timer earlier',
  'my alarm did not go off this morning',
  'the reminder app is broken',
  'cancel my subscription',
  'cancel that',
  'set a timer for 10 minutes and then open chrome',
  'in 20 minutes',
  'at 3pm',
  // date-shaped, but not asking for today's date
  'set a date for the meeting',
  'what date should I send the invoice',
  'update the date on my resume',
  "today's date is already correct",
  'what day are we launching',
  'block out my calendar for tomorrow',
  'what is the database connection string',
  // battery-shaped, but not asking for the percentage
  'replace the battery in my remote',
  'my battery is dead',
  'buy a new battery',
  'the battery in my laptop swelled up',
  'what laptop battery life should I expect',
  // volume-shaped, but not asking for the level
  'turn the volume up',
  'the volume is too loud',
  'mute the volume',
  'adjust the volume please',
  'what volume should I use for the party',
  'increase the volume a bit',
  // screenshot-shaped, but not asking Sentinel to take one now
  'how do I take a screenshot',
  'where do my screenshots go',
  'what is a screenshot',
  'why is my screenshot black',
  'do screenshots take up much space',
  'take a screenshot and email it to me',
  'take a screenshot of the error and send it to John',
  'take a picture of my dog',
  'grab me a coffee',
  'capture the flag',
  'my screen is frozen',
  'can you see my screen',
  'is my screen being recorded',
  'screen',
  'take it',
  'take this',
  // thanks-shaped, but with a real request attached
  'no thanks',
  'thanks for the help but Chrome is still broken',
  'thanks, now open Chrome',
  'can you thank John for me',
  'that was nice of him to say',
  'what is a good job for me',
  // not local questions at all
  "what's my ram usage",
  'how are you',
  'tell me a story',
  'read my active file',
  'run my tests',
  'what changed in git',
  'what changed in this file',
  'what have you learned about quantum physics',
  "what's new in windows 11",
  "skip today's briefing",
  'change my briefing time',
  'the briefing went well',
  'how do I enable the daily briefing',
  '',
  '   ',
]

describe('matchLocalCommand — accepts', () => {
  it.each(ACCEPTS)('matches %j as %j', (utterance, expected) => {
    expect(matchLocalCommand(utterance)).toEqual(expected)
  })
})

describe('matchLocalCommand — rejects (no false positives)', () => {
  it.each(REJECTS)('returns null for %j', (utterance) => {
    expect(matchLocalCommand(utterance)).toBeNull()
  })
})

describe('matchLocalCommand — reminders and timers', () => {
  // The phrasing is tabled in full in reminderParse.test.ts; this pins that it is routed here at all.
  it.each([
    ['remind me to take a break in 20 minutes', 'set'],
    ['set a timer for 10 minutes', 'set'],
    ['remind me at 3pm to call Xavier', 'set'],
    ['Remind me in ten minutes.', 'set'],
    ['in 20 minutes remind me to stretch', 'set'],
    ['what reminders do I have', 'list'],
    ['how much time is left on the timer', 'list'],
    ['cancel the timer', 'cancel'],
    // A reminder with no usable time is still claimed — to be answered "I didn't
    // catch when" here, not handed to a model that might invent one.
    ['remind me to call Sam', 'unclear'],
    ['set a timer for the eggs', 'unclear'],
    ['remind me at 25:00 to sleep', 'unclear'],
  ])('routes %j to the reminder path as %j', (utterance, type) => {
    expect(matchLocalCommand(utterance)).toMatchObject({ kind: 'reminder', command: { type } })
  })
})

describe('answerLocalCommand — reminders and timers', () => {
  const NOW = new Date(2026, 11, 7, 15, 42, 0).getTime() // Monday, 7 December 2026, 15:42 local

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    vi.clearAllMocks()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'senti:language' ? 'en-US' : null),
      setItem: () => {},
      removeItem: () => {},
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function stubReminders(pending: Record<string, unknown>[] = []) {
    const reminderAdd = vi.fn(async (request: Record<string, unknown>) => ({
      ok: true,
      reminder: { id: 'r-1', createdAt: NOW, ...request },
    }))
    const reminderCancel = vi.fn().mockResolvedValue(true)
    stubSenti({ reminderAdd, reminderCancel, reminderList: vi.fn().mockResolvedValue(pending) })
    return { reminderAdd, reminderCancel }
  }

  it('hands the main process the exact moment and says it back, with no model call', async () => {
    const { reminderAdd } = stubReminders()

    expect((await answerLocalCommand('remind me to take a break in 20 minutes'))?.text).toBe(
      "Okay — I'll remind you to take a break in 20 minutes."
    )
    expect(reminderAdd).toHaveBeenLastCalledWith({
      kind: 'reminder', text: 'take a break', dueAt: NOW + 20 * 60_000, durationMs: 20 * 60_000,
    })

    expect((await answerLocalCommand('set a timer for 10 minutes'))?.text).toBe('Timer set for 10 minutes.')
    expect(reminderAdd).toHaveBeenLastCalledWith({ kind: 'timer', text: '', dueAt: NOW + 10 * 60_000, durationMs: 10 * 60_000 })

    // 3 PM has gone by today (it is 3:42 PM), so this is tomorrow's — and the reply says so.
    expect((await answerLocalCommand('remind me at 3pm to call Xavier'))?.text).toBe(
      "Okay — I'll remind you to call Xavier tomorrow at 3:00 PM."
    )
    expect(reminderAdd).toHaveBeenLastCalledWith({
      kind: 'reminder', text: 'call Xavier', dueAt: new Date(2026, 11, 8, 15, 0, 0).getTime(), durationMs: undefined,
    })

    expect((await answerLocalCommand('remind me to call my mom at 5:30 pm'))?.text).toBe(
      "Okay — I'll remind you to call your mom at 5:30 PM."
    )
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('says "I didn\'t catch when" and asks main for nothing when the time is unclear', async () => {
    const { reminderAdd } = stubReminders()
    for (const phrase of ['remind me to call Sam', 'remind me later', 'remind me at 25:00 to sleep', 'set a timer for the eggs']) {
      const reply = await answerLocalCommand(phrase)
      expect(reply?.text, phrase).toMatch(/^I didn't catch when\b/)
      expect(reply).toMatchObject({ audio: null, action: null })
    }
    expect(reminderAdd).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('says so when the main process refuses or cannot save it, rather than claiming it is set', async () => {
    const reminderAdd = vi.fn().mockResolvedValue({ ok: false, reason: 'storage' })
    stubSenti({ reminderAdd, reminderList: vi.fn().mockResolvedValue([]) })
    expect((await answerLocalCommand('set a timer for 10 minutes'))?.text).toBe(
      "I couldn't save that, so I haven't set it. Try again in a moment."
    )

    reminderAdd.mockResolvedValue({ ok: false, reason: 'full' })
    expect((await answerLocalCommand('set a timer for 10 minutes'))?.text).toBe(
      'You already have 50 reminders and timers. Cancel one first.'
    )

    reminderAdd.mockRejectedValue(new Error('ipc closed'))
    expect((await answerLocalCommand('set a timer for 10 minutes'))?.text).toBe(
      "I couldn't confirm what happened to that reminder."
    )
  })

  it('cancels by what was said about it', async () => {
    const { reminderCancel } = stubReminders([
      { id: 't-1', kind: 'timer', text: '', dueAt: NOW + 4 * 60_000, createdAt: NOW, durationMs: 10 * 60_000 },
      { id: 'r-1', kind: 'reminder', text: 'call Xavier', dueAt: NOW + 60 * 60_000, createdAt: NOW },
    ])
    expect((await answerLocalCommand('cancel the 10 minute timer'))?.text).toBe('Okay — cancelled your 10 minute timer.')
    expect(reminderCancel).toHaveBeenCalledWith('t-1')
    expect((await answerLocalCommand('cancel the reminder about Xavier'))?.text).toBe('Okay — cancelled your “call Xavier” reminder.')
    expect(reminderCancel).toHaveBeenLastCalledWith('r-1')
    expect((await answerLocalCommand('cancel the pasta timer'))?.text).toBe(
      "I couldn't find that one. You have one timer: 10 minute timer with 4 minutes left."
    )
    expect(reminderCancel).toHaveBeenCalledTimes(2)
  })

  it('falls through to the model when this build has no reminder bridge', async () => {
    stubSenti({})
    expect(await answerLocalCommand('set a timer for 10 minutes')).toBeNull()
    expect(await answerLocalCommand('remind me to call Sam')).toBeNull()
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('answerLocalCommand — local answers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 7, 15, 42, 0)) // Monday, 7 December 2026, 15:42 local
    vi.clearAllMocks()
    apiMock.mockResolvedValue({ ok: true, status: 200, data: { reply: 'from the model' } })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'senti:language' ? 'en-US' : null),
      setItem: () => {},
      removeItem: () => {},
    })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    stubSenti({})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  })

  it('answers the time from the local clock with no model and no network', async () => {
    const reply = await answerLocalCommand('what time is it')
    expect(reply?.text).toBe("It's 3:42 PM.")
    expect(reply?.audio).toBeNull()
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('answers the date from the local clock', async () => {
    const reply = await answerLocalCommand("what's today's date")
    expect(reply?.text).toBe('Today is Monday, December 7, 2026.')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('answers the battery percentage from the local bridge', async () => {
    const battery = vi.fn().mockResolvedValue({ percent: 76, charging: false })
    stubSenti({ battery })
    const reply = await answerLocalCommand("what's my battery")
    expect(battery).toHaveBeenCalledTimes(1)
    expect(reply?.text).toBe('The battery is at 76%.')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('reports charging state when the battery is plugged in', async () => {
    stubSenti({ battery: vi.fn().mockResolvedValue({ percent: 41, charging: true }) })
    const reply = await answerLocalCommand('battery level')
    expect(reply?.text).toBe('The battery is at 41%, plugged in and charging.')
  })

  it('answers the volume level from the local bridge', async () => {
    stubSenti({ volumeLevel: vi.fn().mockResolvedValue(42) })
    const reply = await answerLocalCommand('what is the volume')
    expect(reply?.text).toBe('The volume is at 42%.')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('opens a known app locally and speaks the real outcome', async () => {
    const openApp = vi.fn().mockResolvedValue({ ok: true, label: 'Calculator', focused: false })
    stubSenti({ openApp })
    const reply = await answerLocalCommand('open the calculator')
    expect(openApp).toHaveBeenCalledWith('calculator')
    expect(reply?.text).toBe('Opening Calculator.')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('says an app was already open when the OS focused it', async () => {
    stubSenti({ openApp: vi.fn().mockResolvedValue({ ok: true, label: 'Chrome', focused: true }) })
    const reply = await answerLocalCommand('open chrome')
    expect(reply?.text).toBe('Chrome was already open — switched to it.')
  })

  it('closes a running app locally', async () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, closeApps: true } })
    const closeApp = vi.fn().mockResolvedValue({ ok: true, label: 'Spotify' })
    stubSenti({ closeApp })
    const reply = await answerLocalCommand('quit spotify')
    expect(closeApp).toHaveBeenCalledWith('spotify')
    expect(reply?.text).toBe('Closed Spotify.')
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('answerLocalCommand — falls through to the normal flow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'senti:language' ? 'en-US' : null),
      setItem: () => {},
      removeItem: () => {},
    })
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS, openApps: true, closeApps: true },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  })

  it('returns null for anything the matcher does not claim', async () => {
    stubSenti({})
    expect(await answerLocalCommand('what is the weather tomorrow')).toBeNull()
    expect(await answerLocalCommand('how much time is left')).toBeNull()
    expect(await answerLocalCommand('turn the volume up')).toBeNull()
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('returns null for an app this machine does not recognise', async () => {
    const openApp = vi.fn().mockResolvedValue({ ok: false, error: 'unknown' })
    stubSenti({ openApp })
    expect(await answerLocalCommand('open my resume')).toBeNull()
    expect(openApp).toHaveBeenCalledWith('resume')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('returns null for close when nothing matching is running', async () => {
    const closeApp = vi.fn().mockResolvedValue({ ok: false, error: 'unknown' })
    stubSenti({ closeApp })
    expect(await answerLocalCommand('close spotify')).toBeNull()
    expect(closeApp).toHaveBeenCalledTimes(1)
  })

  it('returns null rather than guessing when the OS bridge is missing', async () => {
    stubSenti({}) // no battery / volumeLevel / openApp at all
    expect(await answerLocalCommand('battery')).toBeNull()
    expect(await answerLocalCommand('volume')).toBeNull()
    expect(await answerLocalCommand('open chrome')).toBeNull()
  })

  it('returns null when a local read fails instead of reporting a fake value', async () => {
    stubSenti({
      battery: vi.fn().mockRejectedValue(new Error('WMI unavailable')),
      volumeLevel: vi.fn().mockResolvedValue(null),
    })
    expect(await answerLocalCommand("what's my battery")).toBeNull()
    expect(await answerLocalCommand('what is the volume')).toBeNull()
  })

  it('answers locally even when the app permission is off — still no model call', async () => {
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS, openApps: false },
    })
    const openApp = vi.fn()
    stubSenti({ openApp })
    const reply = await answerLocalCommand('open chrome')
    expect(reply?.text).toMatch(/not allowed to open apps/)
    expect(openApp).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('answerLocalCommand — screenshot', () => {
  let storage = new Map<string, string>()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    })
    storage = new Map()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: true, watchScreen: false } })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  })

  it('never fires without the screen permission and says so plainly', async () => {
    const screenshotSave = vi.fn().mockResolvedValue({ ok: true, path: 'C:\\Pictures\\x.png' })
    stubSenti({ screenshotSave })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: false, watchScreen: false } })
    for (const phrase of ['take a screenshot', 'grab my screen', 'screenshot this', 'please take a screenshot']) {
      const reply = await answerLocalCommand(phrase)
      expect(reply?.text).toBe("I'm not allowed to take screenshots. You can turn that on in Settings.")
    }
    // Background watching being on is not a way round a switched-off screen permission.
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: false, watchScreen: true } })
    expect((await answerLocalCommand('take a screenshot'))?.text).toMatch(/not allowed to take screenshots/)
    expect(screenshotSave).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()

    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: true, watchScreen: false } })
    expect(await answerLocalCommand('take a screenshot')).toMatchObject({ text: expect.stringContaining('Sentinel Screenshots') })
    expect(screenshotSave).toHaveBeenCalledTimes(1)
  })

  it('falls through to the model when this build cannot save a screenshot at all', async () => {
    stubSenti({})
    expect(await answerLocalCommand('take a screenshot')).toBeNull()
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('answerLocalCommand — one-line remarks get one-line replies', () => {
  /** What the model path would have returned for the same word: the "verbose generic response". */
  const VERBOSE =
    "You're very welcome! I'm really glad I could help you with that. If there's anything else you need — " +
    'whether it is opening apps, checking your battery, taking a screenshot or anything at all — just say the word.'

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'senti:language' ? 'en-US' : null),
      setItem: () => {},
      removeItem: () => {},
    })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    stubSenti({})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  })

  it.each(['thanks', 'nice', 'lol', 'good job', 'thanks a lot', "that's great", 'it worked'])(
    'answers %j briefly instead of sending it to the model',
    async (remark) => {
      apiMock.mockResolvedValue({ ok: true, status: 200, data: { reply: VERBOSE } })
      const reply = await answerLocalCommand(remark)
      expect(reply).not.toBeNull()
      expect(reply?.text.split(/\s+/).length).toBeLessThanOrEqual(5)
      expect(reply?.text.length).toBeLessThan(40)
      expect(reply).toMatchObject({ audio: null, action: null })
      // No system-speak: no listing of things it can do, no instructions.
      expect(reply?.text).not.toMatch(/settings|permission|screenshot|open apps|can I|let me know/i)
      expect(apiMock).not.toHaveBeenCalled()
    }
  )

  it('is the difference between a one-liner and the paragraph the model would return', async () => {
    apiMock.mockResolvedValue({ ok: true, status: 200, data: { reply: VERBOSE } })
    const { askSenti } = await import('../src/services/assistantService')
    const fromTheModel = await askSenti([{ role: 'user', content: 'thanks' }], 'en-US')
    expect(fromTheModel.text).toBe(VERBOSE)
    apiMock.mockClear()

    const local = await answerLocalCommand('thanks')
    expect(local!.text.length).toBeLessThan(fromTheModel.text.length / 10)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('keeps every casual reply short and varied', () => {
    for (const pool of Object.values(CASUAL_REPLIES)) {
      expect(new Set(pool).size).toBeGreaterThanOrEqual(3)
      for (const text of pool) {
        expect(text).toMatch(/[.!]$/)
        expect(text.split(/\s+/).length).toBeLessThanOrEqual(5)
      }
    }
  })

  it('still treats a remark with a request attached as a real request', async () => {
    stubSenti({ openApp: vi.fn() })
    expect(await answerLocalCommand('thanks, now open Chrome')).toBeNull()
    expect(await answerLocalCommand('nice, but can you take a screenshot')).toBeNull()
    expect(await answerLocalCommand('no thanks')).toBeNull()
    expect(await answerLocalCommand('what is a good job for me')).toBeNull()
    expect(apiMock).not.toHaveBeenCalled()
  })
})