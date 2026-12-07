import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerLocalCommand, matchLocalCommand, type LocalCommand } from '../src/services/localCommands'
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
  'set a timer for the eggs',
  'we are out of time',
  'remind me in ten minutes',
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
  // not local questions at all
  "what's my ram usage",
  'how are you',
  'tell me a story',
  'read my active file',
  'run my tests',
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