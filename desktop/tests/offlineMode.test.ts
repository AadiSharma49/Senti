import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PING_PATH } from '../../shared/connectivityTypes'
import { connectivityMode, resetConnectivityForTests, startConnectivity, useConnectivityStore } from '../src/services/connectivity'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'

/**
 * Sentinel with the network pulled out, end to end.
 *
 * Everything between the microphone and the wire is real: the wake store's
 * turn handling, the local fast path, reminders, the action dispatcher with
 * its permission gate and log, `askSenti`, the `api()` bridge call and the
 * connectivity monitor. Only the ends are stubbed — speech in and out, and
 * `window.senti`, where `api` plays the part of the Electron main process
 * talking to a server that is down, silent, or back.
 */
const { transcribe, say, activity } = vi.hoisted(() => ({ transcribe: vi.fn(), say: vi.fn(), activity: vi.fn() }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/greetingService', () => ({ say, deviceLang: () => 'en-US' }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: activity }))

type Network =
  | 'up'            // everything answers
  | 'down'          // no route to the server: every request fails at once
  | 'silent'        // the connection is accepted and nothing ever comes back
  | 'model-down'    // the server answers; no model behind it does
  | 'model-silent'  // the server answers a ping, but the chat request never returns
  | 'server-error'  // the chat route itself is failing

const CHAT_PATH = '/api/device/chat'
const NOW = new Date(2026, 11, 7, 15, 42, 0).getTime() // Monday, 7 December 2026, 15:42

let network: Network
const requests: { path: string; body?: { messages?: { role: string; content: string }[] } }[] = []
const unreachable = { ok: false, status: 0, data: { error: "Can't reach the Sentinel server. Check your internet connection.", reason: 'unreachable' }, net: 'unreachable' }
const reached = (data: unknown, status = 200) => ({ ok: status < 400, status, data, net: 'reached' })

/** The main process, as the renderer sees it. */
const bridgeApi = vi.fn((req: { path: string; body?: { messages?: { role: string; content: string }[] } }) => {
  requests.push({ path: req.path, body: req.body })
  if (network === 'down') return Promise.resolve(unreachable)
  if (network === 'silent') return new Promise(() => {})
  if (req.path === PING_PATH) return Promise.resolve(reached({ ok: true }))
  if (req.path !== CHAT_PATH) return Promise.resolve(reached({}))
  if (network === 'model-silent') return new Promise(() => {})
  if (network === 'server-error') return Promise.resolve(reached({ error: 'Internal Server Error' }, 500))
  if (network === 'model-down') {
    // What the server sends when no model answered: an apology, flagged as one.
    return Promise.resolve(reached({
      reply: "I'm here, but my thinking's running slow right now — give me a second and try again.",
      audio: null, action: null, degraded: true,
    }))
  }
  return Promise.resolve(reached({ reply: 'From the model.', audio: null, action: null }))
})

const senti = {
  api: bridgeApi,
  systemInfo: vi.fn(),
  memoryList: vi.fn(),
  memoryAdd: vi.fn(),
  battery: vi.fn(),
  volumeLevel: vi.fn(),
  volume: vi.fn(),
  openApp: vi.fn(),
  closeApp: vi.fn(),
  openFolder: vi.fn(),
  lockWorkstation: vi.fn(),
  showDesktop: vi.fn(),
  power: vi.fn(),
  hudShow: vi.fn(),
  reminderAdd: vi.fn(),
  reminderList: vi.fn(),
  reminderCancel: vi.fn(),
}

const wake = useWakeStore.getState
const chats = () => requests.filter((r) => r.path === CHAT_PATH)
const pings = () => requests.filter((r) => r.path === PING_PATH)
const said = () => say.mock.calls.map(([reply]) => (reply as { text: string }).text)
const lastSaid = () => said().at(-1)

let emit: UtteranceCallback
const flush = () => vi.advanceTimersByTimeAsync(0)
/** Say something to Sentinel and let the turn run as far as it can without the clock moving. */
async function hear(text: string) {
  transcribe.mockResolvedValue(text)
  emit({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1, timestamp: Date.now() })
  await flush()
  await flush()
}

/** Pull the plug with the app already running, and let Sentinel notice. */
async function goOffline(kind: Network = 'down') {
  network = kind
  // Any ordinary background call (the status heartbeat, say) is what notices.
  const { api } = await import('../src/services/api')
  await api('/api/device/status', { method: 'POST', body: {} })
  await flush()
  expect(connectivityMode()).toBe('offline')
  requests.length = 0
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  requests.length = 0
  network = 'up'
  let reminders: Record<string, unknown>[] = []
  let nextId = 1
  senti.systemInfo.mockResolvedValue(null)
  senti.memoryList.mockResolvedValue([])
  senti.memoryAdd.mockResolvedValue({ id: 'm-1' })
  senti.battery.mockResolvedValue({ percent: 62, charging: false })
  senti.volumeLevel.mockResolvedValue(35)
  senti.volume.mockResolvedValue(true)
  // Like main: it knows its allowlisted apps, and says so about anything else.
  senti.openApp.mockImplementation(async (name: string) =>
    name === 'calculator' ? { ok: true, label: 'Calculator', focused: false } : { ok: false, error: 'unknown' })
  senti.closeApp.mockResolvedValue({ ok: true, label: 'Spotify' })
  senti.openFolder.mockResolvedValue({ ok: true, label: 'Downloads' })
  senti.lockWorkstation.mockResolvedValue(true)
  senti.showDesktop.mockResolvedValue(true)
  senti.power.mockResolvedValue(true)
  // A tiny stand-in for main's reminder store, so set → list → cancel is a real round trip.
  senti.reminderAdd.mockImplementation(async (request: Record<string, unknown>) => {
    const reminder = { id: `r-${nextId++}`, createdAt: Date.now(), ...request }
    reminders.push(reminder)
    return { ok: true, reminder }
  })
  senti.reminderList.mockImplementation(async () => [...reminders])
  senti.reminderCancel.mockImplementation(async (id: string) => {
    const before = reminders.length
    reminders = reminders.filter((r) => r.id !== id)
    return reminders.length < before
  })

  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('window', { senti, setTimeout, clearTimeout, addEventListener: () => {}, removeEventListener: () => {} })
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation((callback) => {
    emit = callback
    return () => {}
  })
  const { audioCapture } = await import('../src/services/audioCapture')
  vi.spyOn(audioCapture, 'start').mockResolvedValue()

  resetConnectivityForTests()
  useActionLogStore.setState({ entries: [] })
  useSettingsStore.setState({ setupCompleted: true, permissionsReviewed: true, confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
  // As in the running app: the monitor is started, and takes its first look.
  startConnectivity()
  await flush()
  expect(connectivityMode()).toBe('online')
  requests.length = 0

  await wake().start()
  wake().engage()
})

afterEach(() => {
  wake().stop()
  resetConnectivityForTests()
  useSettingsStore.setState({ setupCompleted: false, permissionsReviewed: false, permissions: { ...DEFAULT_PERMISSIONS } })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('with no network', () => {
  beforeEach(() => goOffline())

  it('still answers the time, the date, the battery and the volume', async () => {
    await hear('what time is it')
    expect(lastSaid()).toBe("It's 3:42 PM.")
    await hear("what's the date today")
    expect(lastSaid()).toBe('Today is Monday, December 7, 2026.')
    await hear('what is my battery')
    expect(lastSaid()).toBe('The battery is at 62%.')
    await hear('what is the volume')
    expect(lastSaid()).toBe('The volume is at 35%.')

    expect(said()).toHaveLength(4)
    // None of it touched the network — not even to check whether it was back.
    expect(requests).toEqual([])
    expect(wake().state).toBe('listening')
  })

  it('still sets, lists and cancels reminders and timers', async () => {
    await hear('remind me to take a break in 20 minutes')
    expect(lastSaid()).toBe("Okay — I'll remind you to take a break in 20 minutes.")
    expect(senti.reminderAdd).toHaveBeenLastCalledWith({
      kind: 'reminder', text: 'take a break', dueAt: NOW + 20 * 60_000, durationMs: 20 * 60_000,
    })

    await hear('set a timer for 10 minutes')
    expect(lastSaid()).toBe('Timer set for 10 minutes.')
    expect(senti.reminderAdd).toHaveBeenLastCalledWith({ kind: 'timer', text: '', dueAt: NOW + 10 * 60_000, durationMs: 10 * 60_000 })

    await hear('what reminders do I have')
    expect(lastSaid()).toBe('You have one reminder: Take a break at 4:02 PM.')

    await hear('cancel the 10 minute timer')
    expect(lastSaid()).toBe('Okay — cancelled your 10 minute timer.')
    expect(await senti.reminderList()).toHaveLength(1)

    expect(requests).toEqual([])
  })

  it('still opens and closes apps', async () => {
    await hear('open the calculator')
    expect(senti.openApp).toHaveBeenCalledWith('calculator')
    expect(lastSaid()).toBe('Opening Calculator.')
    expect(requests).toEqual([])
  })

  it('still carries out the desktop actions on the local allowlist', async () => {
    await hear('turn the volume up')
    expect(senti.volume).toHaveBeenLastCalledWith('up')
    expect(lastSaid()).toBe('Turning it up.')

    await hear('mute')
    expect(senti.volume).toHaveBeenLastCalledWith('mute')

    await hear('lock my computer')
    expect(senti.lockWorkstation).toHaveBeenCalledTimes(1)
    expect(lastSaid()).toBe('Locking your PC.')

    await hear('show me the desktop')
    expect(senti.showDesktop).toHaveBeenCalledTimes(1)

    await hear('open my downloads folder')
    expect(senti.openFolder).toHaveBeenLastCalledWith({ root: 'downloads' })
    expect(lastSaid()).toBe('Opening Downloads.')

    await hear("Remember that my sister's name is Priya")
    expect(senti.memoryAdd).toHaveBeenLastCalledWith("my sister's name is Priya")
    expect(lastSaid()).toBe("Got it — I'll remember that.")

    // Done locally: the model was never asked, and every action is in the log as usual.
    expect(chats()).toEqual([])
    expect(useActionLogStore.getState().entries.map((e) => `${e.action}:${e.status}`)).toEqual([
      'remember:executed', 'open_folder:executed', 'show_desktop:executed', 'lock_workstation:executed', 'set_volume:executed', 'set_volume:executed',
    ])
  })

  it('keeps the permission switches in force offline', async () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, systemControl: false } })

    await hear('turn the volume up')
    expect(senti.volume).not.toHaveBeenCalled()
    expect(lastSaid()).toBe("I'm not allowed to change the volume. You can turn that on in Settings.")

    await hear('shut down my computer')
    expect(senti.power).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries.map((e) => e.reason)).toEqual(['permission-denied', 'permission-denied'])
  })

  it('says it is offline — at once, in a sentence — when a question needs the model', async () => {
    await hear('what should I have for dinner')

    expect(said()).toEqual([
      "I can't reach my servers right now, so I can't answer that. The time, reminders, timers and things on this PC still work.",
    ])
    // It took one quick look to be sure, and did not send the question anywhere.
    expect(pings()).toHaveLength(1)
    expect(chats()).toEqual([])
    expect(wake().state).toBe('listening')
    expect(wake().detail).toBe('Listening…')
  })

  it('says "I\'m offline" when the PC itself has no connection, without waiting on anything', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    const { api } = await import('../src/services/api')
    await api('/api/device/status', { method: 'POST', body: {} })
    requests.length = 0

    await hear('who won the match last night')
    expect(lastSaid()).toBe("I'm offline right now, so I can't answer that. The time, reminders, timers and things on this PC still work.")
    expect(requests).toEqual([])
  })

  it('does not repeat the whole speech for every question', async () => {
    await hear('what should I have for dinner')
    await hear('tell me a joke')
    await hear('what is the capital of Peru')

    expect(said().slice(1)).toEqual([
      "I still can't reach my servers, so I can't answer that one.",
      "I still can't reach my servers, so I can't answer that one.",
    ])
  })

  it('never speaks an error message, a status code or a stack trace', async () => {
    for (const question of ['what should I have for dinner', 'explain quantum computing', 'what is on my screen']) {
      await hear(question)
    }
    for (const line of said()) {
      expect(line).not.toMatch(/error|fetch|ECONN|ENOTFOUND|status|\b\d{3}\b|undefined|Check your internet|at \w+ \(/i)
    }
    expect(said()).toHaveLength(3)
  })

  it('does not treat a question that only sounds like a command as one', async () => {
    await hear('how do I turn the volume up on my TV')
    expect(senti.volume).not.toHaveBeenCalled()
    expect(lastSaid()).toMatch(/^I can't reach my servers right now/)
  })
})

describe('when a request goes unanswered', () => {
  it('stops waiting on a connection that has gone silent, and says so', async () => {
    network = 'silent'
    await hear('what should I have for dinner')
    expect(wake().state).toBe('working')
    expect(chats()).toHaveLength(1)

    // Patience first: a real answer can take a few seconds.
    await vi.advanceTimersByTimeAsync(7_999)
    expect(said()).toEqual([])
    // Then a look at whether the server is there at all — it isn't.
    await vi.advanceTimersByTimeAsync(1 + 2_500 + 1_500)

    expect(said()).toEqual([
      "I can't reach my servers right now, so I can't answer that. The time, reminders, timers and things on this PC still work.",
    ])
    expect(wake().state).toBe('listening')
    expect(connectivityMode()).toBe('offline')
  })

  it('is listening again afterwards: the next thing said is heard and answered', async () => {
    network = 'silent'
    await hear('what should I have for dinner')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(said()).toHaveLength(1)

    await hear('what time is it')
    expect(lastSaid()).toBe("It's 3:42 PM.")
  })

  it('answers even if the bridge to the main process never returns at all', async () => {
    // No ping, no chat, nothing: every call into main just stays pending.
    bridgeApi.mockImplementation(() => new Promise(() => {}))
    await hear('what should I have for dinner')
    await vi.advanceTimersByTimeAsync(12_000)

    expect(said()).toHaveLength(1)
    expect(lastSaid()).toMatch(/^I can't reach my servers right now/)
    expect(wake().state).toBe('listening')
  })

  it('waits out a slow model while the server is still answering, then says the model is the problem', async () => {
    network = 'model-silent'
    await hear('what should I have for dinner')

    // At eight seconds it checks: the server is there, so it keeps waiting.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(said()).toEqual([])
    expect(connectivityMode()).toBe('online')

    // The chat deadline (25 s, plus the bridge's own grace) is the limit.
    await vi.advanceTimersByTimeAsync(7_000)
    expect(said()).toEqual([
      "My brain isn't responding right now, so I can't answer that. The time, reminders, timers and things on this PC still work.",
    ])
    expect(useConnectivityStore.getState()).toMatchObject({ mode: 'degraded', cause: 'timeout' })
    expect(wake().state).toBe('listening')
  })

  it('does a recognisable local action even when it only finds out mid-request', async () => {
    network = 'down' // …but Sentinel has not noticed yet
    await hear('turn the volume up')

    expect(chats()).toHaveLength(1)
    expect(senti.volume).toHaveBeenCalledWith('up')
    expect(said()).toEqual(['Turning it up.'])
    expect(connectivityMode()).toBe('offline')
  })

  it('says something when the turn itself blows up, instead of going quiet', async () => {
    bridgeApi.mockImplementation(() => Promise.reject(new Error('IPC channel closed')))
    await hear('what should I have for dinner')

    expect(said()).toEqual(['Something went wrong on my side. Try that again.'])
    expect(wake().state).toBe('listening')
  })
})

describe('when the server is up but the model is not', () => {
  it('shows "limited", says so plainly, and does not speak the server\'s stand-in line as an answer', async () => {
    network = 'model-down'
    await hear('what should I have for dinner')

    expect(said()).toEqual([
      "My brain isn't responding right now, so I can't answer that. The time, reminders, timers and things on this PC still work.",
    ])
    expect(useConnectivityStore.getState()).toMatchObject({ mode: 'degraded', cause: 'service' })
  })

  it('treats a failing chat route the same way', async () => {
    network = 'server-error'
    await hear('what should I have for dinner')
    expect(lastSaid()).toMatch(/^My brain isn't responding right now/)
    expect(connectivityMode()).toBe('degraded')
  })

  it('keeps local commands and allowlisted actions working, and keeps trying the model', async () => {
    network = 'model-down'
    await hear('what should I have for dinner')
    requests.length = 0

    await hear('what time is it')
    expect(lastSaid()).toBe("It's 3:42 PM.")
    await hear('turn the volume down')
    expect(senti.volume).toHaveBeenLastCalledWith('down')
    expect(requests).toEqual([])

    // A question is still sent: that is the only way to learn the model is back.
    await hear('tell me a joke')
    expect(chats()).toHaveLength(1)
    expect(lastSaid()).toBe("My brain still isn't responding. Give it a minute.")
  })

  it('does not send local reminder details in device status or later chat history', async () => {
    await hear('remind me to discuss my private plan in 20 minutes')
    expect(lastSaid()).toContain('private plan')
    expect(say.mock.lastCall?.[0]).toMatchObject({ localOnly: true })
    expect(JSON.stringify(activity.mock.calls)).not.toContain('private plan')

    await hear('tell me a joke')
    expect(chats().at(-1)?.body?.messages).toEqual([{ role: 'user', content: 'tell me a joke' }])
    expect(senti.systemInfo).not.toHaveBeenCalled()
  })

  it('recovers with the first answer that arrives', async () => {
    network = 'model-down'
    await hear('what should I have for dinner')
    expect(connectivityMode()).toBe('degraded')

    network = 'up'
    await hear('tell me a joke')
    expect(lastSaid()).toBe('From the model.')
    expect(connectivityMode()).toBe('online')
  })
})

describe('when the connection comes back', () => {
  it('goes back online on its own, with nothing said or clicked', async () => {
    await goOffline()

    network = 'up'
    await vi.advanceTimersByTimeAsync(2_999)
    expect(connectivityMode()).toBe('offline')
    await vi.advanceTimersByTimeAsync(1)

    expect(connectivityMode()).toBe('online')
    expect(pings()).toHaveLength(1)
    // It does not announce its own recovery either.
    expect(said()).toEqual([])
  })

  it('answers the very next question, even one asked before the next automatic check', async () => {
    await goOffline()
    await hear('what should I have for dinner')
    expect(lastSaid()).toMatch(/^I can't reach my servers right now/)

    network = 'up' // back — and the next scheduled look is still seconds away
    await hear('what should I have for dinner')

    expect(lastSaid()).toBe('From the model.')
    expect(connectivityMode()).toBe('online')
  })

  it('goes back to handing desktop requests to the model', async () => {
    await goOffline()
    await hear('turn the volume up')
    expect(senti.volume).toHaveBeenCalledTimes(1)
    expect(chats()).toEqual([])

    network = 'up'
    await vi.advanceTimersByTimeAsync(3_000)
    await hear('turn the volume up')
    expect(chats()).toHaveLength(1)
    expect(lastSaid()).toBe('From the model.')
  })

  it('shows the model what really happened while offline — and none of the apologies', async () => {
    await hear('hello there')
    await goOffline()
    await hear('what time is it')
    await hear('what should I have for dinner')
    await hear('turn the volume up')

    network = 'up'
    await vi.advanceTimersByTimeAsync(3_000)
    await hear('and what about lunch')

    expect(chats().at(-1)?.body?.messages).toEqual([
      { role: 'user', content: 'hello there' },
      { role: 'assistant', content: 'From the model.' },
      { role: 'user', content: 'what time is it' },
      { role: 'assistant', content: "It's 3:42 PM." },
      { role: 'user', content: 'turn the volume up' },
      { role: 'assistant', content: 'Turning it up.' },
      { role: 'user', content: 'and what about lunch' },
    ])
  })

  it('survives the connection dropping and returning more than once', async () => {
    for (let round = 0; round < 3; round++) {
      await goOffline()
      await hear('tell me a joke')
      expect(lastSaid()).toMatch(/^I can't reach my servers right now/)

      network = 'up'
      await vi.advanceTimersByTimeAsync(3_000)
      expect(connectivityMode()).toBe('online')
      await hear('tell me a joke')
      expect(lastSaid()).toBe('From the model.')
    }
  })
})
