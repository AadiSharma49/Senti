import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AudioCapture, audioCapture } from '../src/services/audioCapture'
import type { Reply } from '../src/services/assistantService'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useWakeStore } from '../src/state/wakeStore'

// Drive the recorder's actual utterance callback. Keep the conversation, HUD,
// action dispatcher and history real; no Whisper, hardware, IPC or network.
const { transcribe, ask, say, activity } = vi.hoisted(() => ({
  transcribe: vi.fn(), ask: vi.fn(), say: vi.fn(), activity: vi.fn(),
}))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/assistantService', () => ({ askSenti: ask }))
vi.mock('../src/services/greetingService', () => ({ say, deviceLang: () => 'en-US' }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: activity }))

const wake = useWakeStore.getState
const systemInfo = vi.fn(), openApp = vi.fn()
const answer = (text: string): Reply => ({ text, audio: null, action: null })
const user = (content: string) => ({ role: 'user', content })
const assistant = (content: string) => ({ role: 'assistant', content })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
let emit: UtteranceCallback
const flush = () => vi.advanceTimersByTimeAsync(0)
async function hear(text: string) {
  transcribe.mockResolvedValue(text)
  emit({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1, timestamp: Date.now() })
  await flush()
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  ask.mockReset().mockResolvedValue(answer('Noted.'))
  systemInfo.mockReset().mockResolvedValue(null)
  openApp.mockResolvedValue({ ok: true, label: 'Calculator' })
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) })
  vi.stubGlobal('window', { senti: { systemInfo, openApp }, setTimeout })
  vi.spyOn(audioCapture, 'start').mockResolvedValue()
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation(callback => {
    emit = callback
    return () => {}
  })
  await wake().start()
  wake().engage()
})
afterEach(() => {
  wake().stop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('ignores a stopped session’s late action reply without releasing the fresh turn’s busy gate', async () => {
  const old = deferred<Reply>(), fresh = deferred<Reply>()
  ask.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  await hear('old question')
  wake().stop()
  await wake().start()
  wake().engage()
  await hear('fresh question') // must be accepted before the abandoned request settles
  expect.soft(ask).toHaveBeenCalledTimes(2)

  activity.mockClear()
  old.resolve({ ...answer('Old prediction.'), action: { name: 'open_app', args: { name: 'Calculator' } } })
  await flush()
  expect.soft(openApp).not.toHaveBeenCalled()
  expect.soft(say).not.toHaveBeenCalled()
  expect.soft(activity).not.toHaveBeenCalled()
  expect.soft(wake()).toMatchObject({ state: 'working', talking: true, detail: 'fresh question' })

  await hear('overlapping question') // the fresh turn is still working
  fresh.resolve(answer('Fresh answer.'))
  await flush()
  await hear('follow-up question')
  expect(ask.mock.calls.map(([messages]) => messages)).toEqual([
    [user('old question')], [user('fresh question')],
    [user('fresh question'), assistant('Fresh answer.'), user('follow-up question')],
  ])
})

it('does not send a dismissed question when its system snapshot finishes in a new conversation', async () => {
  const snapshot = deferred<null>()
  systemInfo.mockReturnValueOnce(snapshot.promise)
  await hear('dismissed question')
  expect.soft(systemInfo).toHaveBeenCalledTimes(1)
  expect.soft(ask).not.toHaveBeenCalled()
  wake().dismiss()
  wake().restore()
  wake().engage()
  say.mockClear() // dismiss itself may say “Okay.”

  snapshot.resolve(null)
  await flush()
  expect.soft(ask).not.toHaveBeenCalled()
  expect.soft(say).not.toHaveBeenCalled()
  expect.soft(wake()).toMatchObject({ state: 'heard', talking: true, hidden: false })
  await hear('fresh question')
  expect(ask.mock.calls.map(([messages]) => messages)).toEqual([[user('fresh question')]])
})

it('accepts a pending reply after a mic replacement in the same conversation', async () => {
  const pending = deferred<Reply>()
  ask.mockReturnValueOnce(pending.promise)
  await hear('first question')
  AudioCapture.chooseMic('usb', 'USB microphone')
  await wake().switchMic()
  pending.resolve(answer('Still here.'))
  await flush()

  expect(audioCapture.start).toHaveBeenCalledTimes(2)
  expect(say.mock.calls.map(([reply]) => reply.text)).toEqual(['Still here.'])
  await hear('follow-up question')
  expect(ask.mock.calls.map(([messages]) => messages)).toEqual([
    [user('first question')], [user('first question'), assistant('Still here.'), user('follow-up question')],
  ])
})
