import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { audioCapture } from '../src/services/audioCapture'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useSettingsStore } from '../src/state/settingsStore'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useWakeStore } from '../src/state/wakeStore'

const { transcribe, handle, say } = vi.hoisted(() => ({ transcribe: vi.fn(), handle: vi.fn(), say: vi.fn() }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/localCommands', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/localCommands')>(), answerLocalCommand: handle,
}))
vi.mock('../src/services/greetingService', () => ({ deviceLang: () => 'en', say }))

const wake = useWakeStore.getState
const copied = 'private clipboard contents'
const clipboardInspect = vi.fn()
const systemInfo = vi.fn()
const memoryList = vi.fn()
const api = vi.fn()
const chatCalls = () => api.mock.calls.map(([request]) => request).filter(request => request.path === '/api/device/chat')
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
  clipboardInspect.mockReset().mockResolvedValue({ kind: 'text', text: copied })
  systemInfo.mockReset().mockResolvedValue(null)
  memoryList.mockReset().mockResolvedValue([])
  api.mockReset().mockResolvedValue({ ok: true, status: 200, data: { reply: 'Got it.' } })
  vi.stubGlobal('window', { setTimeout, senti: { hudHide: vi.fn(), clipboardInspect, systemInfo, memoryList, api } })
  vi.spyOn(audioCapture, 'start').mockResolvedValue()
  vi.spyOn(audioCapture, 'stop')
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation(fn => { emit = fn; return () => {} })
  useSettingsStore.setState({ setupCompleted: true, permissionsReviewed: true })
  await wake().start()
})
afterEach(() => {
  wake().stop()
  useActionConfirmStore.getState().resetConfirmations()
  useSettingsStore.setState({ setupCompleted: false, permissionsReviewed: false, confirmActions: false })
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
    expect(handle).toHaveBeenCalledWith('another question', expect.any(AbortSignal))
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
  expect(handle).toHaveBeenCalledWith('yes please', expect.any(AbortSignal))
  controller.abort()
  expect(wake().talking).toBe(true)
  finishReply()
  await vi.advanceTimersByTimeAsync(0)
  await transcribing()('another question')
  expect(handle).toHaveBeenCalledWith('another question', expect.any(AbortSignal))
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

it('does not reuse a stopped transcript in a replacement conversation', async () => {
  wake().engage()
  const finishOld = transcribing()

  wake().stop()
  await wake().start()
  wake().engage()
  await transcribing()('a new question')
  await finishOld('read my clipboard')

  expect(handle).toHaveBeenCalledTimes(1)
  expect(handle).toHaveBeenCalledWith('a new question', expect.any(AbortSignal))
  expect(wake().lastHeard).toBe('a new question')
  expect(clipboardInspect).not.toHaveBeenCalled()
})

it('does not read the clipboard when an old local check finishes after stop and restart', async () => {
  let finishLocal!: (reply: null) => void
  handle.mockReturnValueOnce(new Promise(resolve => { finishLocal = resolve }))
  wake().engage()
  await transcribing()('read my clipboard')
  const signal = handle.mock.lastCall?.[1] as AbortSignal
  expect(signal.aborted).toBe(false)

  wake().stop()
  expect(signal.aborted).toBe(true)
  await wake().start()
  wake().engage()
  finishLocal(null)
  await vi.advanceTimersByTimeAsync(0)

  expect(clipboardInspect).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)
  expect(say).not.toHaveBeenCalled()
})

it('cancels a pending clipboard prompt instead of allowing a stale approval to read it', async () => {
  handle.mockResolvedValue(null)
  // A bare "this" now belongs to the editor (see editorContextVoice.test.ts),
  // so this uses a clipboard request with per-action confirmation switched on.
  useSettingsStore.setState({ confirmActions: true })
  wake().engage()
  await transcribing()('read my clipboard')
  const pending = useActionConfirmStore.getState().pending
  expect(pending?.action).toBe('use_clipboard')

  wake().stop()
  expect(useActionConfirmStore.getState().pending).toBeNull()
  useActionConfirmStore.getState().approveCurrent(pending!.id)
  await vi.advanceTimersByTimeAsync(0)

  expect(clipboardInspect).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)
})

it('does not collect vitals if the turn stops between approval and the bridge read', async () => {
  handle.mockResolvedValue(null)
  useSettingsStore.setState({ confirmActions: true })
  wake().engage()
  await transcribing()('why is my PC slow?')
  const pending = useActionConfirmStore.getState().pending
  expect(pending?.action).toBe('read_system_context')

  useActionConfirmStore.getState().approveCurrent(pending!.id)
  wake().stop()
  await vi.advanceTimersByTimeAsync(0)

  expect(systemInfo).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)
})

it('does not post clipboard context when memory recall finishes after stop and restart', async () => {
  handle.mockResolvedValue(null)
  let finishRecall!: (memories: []) => void
  memoryList.mockReturnValueOnce(new Promise(resolve => { finishRecall = resolve }))
  wake().engage()
  await transcribing()('read my clipboard')
  expect(clipboardInspect).toHaveBeenCalledOnce()
  expect(memoryList).toHaveBeenCalledOnce()

  wake().stop()
  await wake().start()
  wake().engage()
  finishRecall([])
  await vi.advanceTimersByTimeAsync(0)

  expect(chatCalls()).toHaveLength(0)
  expect(say).not.toHaveBeenCalled()
})

it('speaks a clipboard-derived reply locally and excludes it from the next chat', async () => {
  handle.mockResolvedValue(null)
  api.mockImplementation(async ({ path }) => ({
    ok: true, status: 200,
    data: path === '/api/device/chat' ? { reply: copied, audio: 'data:audio/mpeg;base64,AAAA' } : {},
  }))
  wake().engage()
  await transcribing()('read my clipboard')
  expect(chatCalls()[0]).toMatchObject({ body: { clipboard: { text: copied } } })
  expect(chatCalls()[0]).not.toHaveProperty('proactive')
  expect(say.mock.lastCall?.[0]).toEqual({ text: copied, audio: null, localOnly: true })

  await transcribing()('what is the capital of France')
  expect(chatCalls()[1].body.messages).toEqual([{ role: 'user', content: 'what is the capital of France' }])
  expect(chatCalls()[1].body.clipboard).toBeUndefined()
})
