import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { audioCapture } from '../src/services/audioCapture'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'

const { transcribe, handle, say } = vi.hoisted(() => ({ transcribe: vi.fn(), handle: vi.fn(), say: vi.fn() }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/localCommands', () => ({ answerLocalCommand: handle }))
vi.mock('../src/services/greetingService', () => ({ deviceLang: () => 'en', say }))

const wake = useWakeStore.getState
let emit: UtteranceCallback
function transcribing() {
  let finish!: (text: string) => void
  transcribe.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  emit({ duration: 1, sampleRate: 16000, samples: new Float32Array(16000), timestamp: Date.now() })
  return async (text: string) => { finish(text); await vi.advanceTimersByTimeAsync(0) }
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  handle.mockResolvedValue({ text: 'Got it.', audio: null })
  vi.stubGlobal('window', { setTimeout, senti: { hudHide: vi.fn() } })
  vi.spyOn(audioCapture, 'start').mockResolvedValue()
  vi.spyOn(audioCapture, 'stop')
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation(fn => { emit = fn; return () => {} })
  useSettingsStore.setState({ setupCompleted: true, permissionsReviewed: true })
  await wake().start()
})
afterEach(() => {
  wake().stop()
  useSettingsStore.setState({ setupCompleted: false, permissionsReviewed: false })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('silently retracts an unanswered invitation while transcription is pending, without stopping the mic', async () => {
  const controller = new AbortController()
  wake().engage(controller.signal)
  expect(wake().talking).toBe(true)
  const finish = transcribing()
  controller.abort()
  expect(wake()).toMatchObject({ enabled: true, talking: false, state: 'listening', detail: '' })
  expect(window.senti.hudHide).toHaveBeenCalledOnce()
  await finish('maybe another time')
  expect(handle).not.toHaveBeenCalled()
  expect(say).not.toHaveBeenCalled()
  expect(audioCapture.stop).not.toHaveBeenCalled()
})

it.each(['maybe another time', 'hey Senti, another question'])('rechecks the clock after transcription: %s', async words => {
  const controller = new AbortController()
  const boundary = Date.now() + 1_000
  wake().engage(controller.signal, () => Date.now() < boundary)
  const finish = transcribing()
  vi.setSystemTime(boundary) // the scheduled policy abort hasn't fired
  await finish(words)
  controller.abort()
  if (words.startsWith('hey Senti')) {
    expect(handle).toHaveBeenCalledWith('another question')
    expect(wake().talking).toBe(true)
  } else {
    expect(handle).not.toHaveBeenCalled()
    expect(say).not.toHaveBeenCalled()
    expect(wake().talking).toBe(false)
  }
})

it('keeps the conversation when disabled after the first answer is accepted, even before the reply finishes', async () => {
  const controller = new AbortController()
  wake().engage(controller.signal)
  let finishReply!: () => void
  say.mockImplementationOnce(() => new Promise<void>(resolve => { finishReply = resolve }))
  await transcribing()('yes please')
  expect(handle).toHaveBeenCalledWith('yes please')
  controller.abort()
  expect(wake().talking).toBe(true)
  finishReply()
  await vi.advanceTimersByTimeAsync(0)
  await transcribing()('another question')
  expect(handle).toHaveBeenCalledWith('another question')
})

it('lets the hotkey take ownership and never assigns an automatic caller an existing manual conversation', () => {
  const old = new AbortController(), later = new AbortController()
  wake().engage(old.signal)
  wake().engage()
  old.abort()
  wake().engage(later.signal)
  later.abort()
  expect(wake().talking).toBe(true)
})

it.each([true, false])('accepts in-flight speech only when the hotkey adopts the original invitation: %s', async adopt => {
  const controller = new AbortController()
  wake().engage(controller.signal)
  const finish = transcribing()
  if (adopt) wake().engage()
  controller.abort()
  if (!adopt) wake().engage() // a new conversation, not consent to send older speech
  await finish('maybe another time')
  expect(handle).toHaveBeenCalledTimes(adopt ? 1 : 0)
  expect(wake().talking).toBe(true)
})

it('does not use a stale transcript or old cancellation to answer or end a replacement invitation', async () => {
  const old = new AbortController(), current = new AbortController()
  wake().engage(old.signal)
  const finish = transcribing()
  wake().engage(current.signal)
  old.abort()
  await finish('maybe another time')
  expect(handle).not.toHaveBeenCalled()
  expect(wake().talking).toBe(true)
  current.abort()
  expect(wake().talking).toBe(false)
})

it.each(['timeout', 'stop', 'end phrase'])('removes the pending abort listener on %s', async reason => {
  const controller = new AbortController()
  const removed = vi.spyOn(controller.signal, 'removeEventListener')
  wake().engage(controller.signal)
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(45_000)
  else if (reason === 'stop') wake().stop()
  else await transcribing()('stop')
  expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(wake().talking).toBe(false)
})
