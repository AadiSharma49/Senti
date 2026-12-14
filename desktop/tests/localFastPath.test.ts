import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Reply } from '../src/services/assistantService'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useWakeStore } from '../src/state/wakeStore'
import { useSettingsStore } from '../src/state/settingsStore'

/**
 * The fast path in its real place: the wake store's turn handling.
 *
 * Everything except the model is real — transcription, the action dispatcher,
 * history, status reporting and speech. `askSenti` is the network boundary, so
 * asserting on it is exactly "did this leave the machine?".
 */
const { transcribe, ask, say, activity } = vi.hoisted(() => ({
  transcribe: vi.fn(), ask: vi.fn(), say: vi.fn(), activity: vi.fn(),
}))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/assistantService', () => ({ askSenti: ask }))
vi.mock('../src/services/greetingService', () => ({ say, deviceLang: () => 'en-US' }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: activity }))

const wake = useWakeStore.getState
const systemInfo = vi.fn()
const openApp = vi.fn()
const closeApp = vi.fn()
const battery = vi.fn()
const volumeLevel = vi.fn()
const answer = (text: string): Reply => ({ text, audio: null, action: null })
const user = (content: string) => ({ role: 'user', content })
const assistant = (content: string) => ({ role: 'assistant', content })

let emit: UtteranceCallback
const flush = () => vi.advanceTimersByTimeAsync(0)
async function hear(text: string) {
  transcribe.mockResolvedValue(text)
  emit({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1, timestamp: Date.now() })
  await flush()
}
const said = () => say.mock.calls.map(([reply]) => (reply as { text: string }).text)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 7, 15, 42, 0))
  vi.clearAllMocks()
  ask.mockReset().mockResolvedValue(answer('From the model.'))
  systemInfo.mockReset().mockResolvedValue(null)
  openApp.mockReset().mockResolvedValue({ ok: true, label: 'Calculator', focused: false })
  closeApp.mockReset().mockResolvedValue({ ok: true, label: 'Spotify' })
  battery.mockReset().mockResolvedValue({ percent: 62, charging: false })
  volumeLevel.mockReset().mockResolvedValue(35)
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) })
  vi.stubGlobal('window', {
    senti: { systemInfo, openApp, closeApp, battery, volumeLevel },
    setTimeout,
  })
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation(callback => {
    emit = callback
    return () => {}
  })
  const { audioCapture } = await import('../src/services/audioCapture')
  vi.spyOn(audioCapture, 'start').mockResolvedValue()
  // These tests drive an already-set-up, listening Sentinel — the mic gate
  // requires the permission flow to have been completed.
  useSettingsStore.setState({ setupCompleted: true, permissionsReviewed: true })
  await wake().start()
  wake().engage()
})

afterEach(() => {
  wake().stop()
  useSettingsStore.setState({ setupCompleted: false, permissionsReviewed: false })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('answers the time from local data with no model round-trip and no system snapshot', async () => {
  await hear('what time is it')
  await flush()

  expect(said()).toEqual(["It's 3:42 PM."])
  expect(ask).not.toHaveBeenCalled()
  expect(systemInfo).not.toHaveBeenCalled()
  expect(activity).toHaveBeenCalledWith('Voice request finished', false)
})

it('answers battery and volume locally', async () => {
  await hear('what is my battery')
  await flush()
  expect(said()).toEqual(['The battery is at 62%.'])
  expect(ask).not.toHaveBeenCalled()

  await hear('what is the volume')
  await flush()
  expect(said().at(-1)).toBe('The volume is at 35%.')
  expect(ask).not.toHaveBeenCalled()
})

it('opens a known app without going to the model', async () => {
  await hear('open the calculator')
  await flush()

  expect(openApp).toHaveBeenCalledWith('calculator')
  expect(said()).toEqual(['Opening Calculator.'])
  expect(ask).not.toHaveBeenCalled()
  expect(systemInfo).not.toHaveBeenCalled()
})

it('falls through to the model for anything that is not a local command', async () => {
  await hear('what should I have for dinner')
  await flush()

  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0][0]).toEqual([user('what should I have for dinner')])
  expect(said()).toEqual(['From the model.'])
  expect(openApp).not.toHaveBeenCalled()
})

it('falls through when the machine does not recognise the app, instead of claiming failure', async () => {
  openApp.mockResolvedValue({ ok: false, error: 'unknown' })

  await hear('open my resume')
  await flush()

  expect(openApp).toHaveBeenCalledWith('resume')
  expect(ask).toHaveBeenCalledTimes(1)
  expect(said()).toEqual(['From the model.'])
})

it('falls through for questions that only sound local', async () => {
  for (const utterance of ['how much time is left', 'turn the volume up', 'what time does the bank close']) {
    await hear(utterance)
    await flush()
  }

  expect(ask).toHaveBeenCalledTimes(3)
  expect(said()).toEqual(['From the model.', 'From the model.', 'From the model.'])
  expect(volumeLevel).not.toHaveBeenCalled()
})

it('keeps the local exchange in conversation history for the next model turn', async () => {
  await hear('what time is it')
  await flush()
  expect(ask).not.toHaveBeenCalled()

  await hear('thanks, and what is the date')
  await flush()

  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0][0]).toEqual([
    user('what time is it'),
    assistant("It's 3:42 PM."),
    user('thanks, and what is the date'),
  ])
})