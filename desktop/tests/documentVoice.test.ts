import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { audioCapture } from '../src/services/audioCapture'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useSettingsStore } from '../src/state/settingsStore'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useDocumentContextStore } from '../src/state/documentContextStore'
import { useWakeStore } from '../src/state/wakeStore'
import { resetDocumentFollowUp } from '../src/services/documentContext'
import type { DocumentReadResult } from '../../shared/documentTypes'

/**
 * The voice path for document reading, driven through the real turn:
 * microphone utterance → transcript → handleTurn. The promises under test:
 *
 *   1. "Summarize report.pdf" asks for approval of THAT file before any read,
 *      and a denial is spoken as a refusal — the model is never reached.
 *   2. An approved read goes to the model as capped context, and the answer is
 *      spoken locally (it can quote the file, so no cloud voice).
 *   3. A read_document tool call from the model goes through the SAME gate,
 *      then a second, grounded model call — never a verbatim read-out.
 *   4. "Keep reading" continues the last chunked document, with fresh approval.
 */
const { transcribe, handle, say } = vi.hoisted(() => ({ transcribe: vi.fn(), handle: vi.fn(), say: vi.fn() }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {}, transcribeRaw: transcribe }))
vi.mock('../src/services/localCommands', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/localCommands')>(), answerLocalCommand: handle,
}))
vi.mock('../src/services/greetingService', () => ({ deviceLang: () => 'en', say }))

const wake = useWakeStore.getState
const documentRead = vi.fn()
const clipboardInspect = vi.fn()
const systemInfo = vi.fn()
const memoryList = vi.fn()
const api = vi.fn()
const chatCalls = () => api.mock.calls.map(([request]) => request).filter(request => request.path === '/api/device/chat')

const docText = 'The lease ends on 30 June 2027. The deposit is 1200 pounds.'
const okResult: DocumentReadResult = {
  ok: true, name: 'report.pdf', kind: 'pdf', root: 'documents', relPath: 'report.pdf',
  bytes: 40_000, chars: docText.length, text: docText, chunk: 1, chunks: 1, truncated: false,
}

let emit: UtteranceCallback
function transcribing() {
  let finish!: (text: string) => void
  transcribe.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  emit({ duration: 1, sampleRate: 16000, samples: new Float32Array(16000), timestamp: Date.now() })
  return async (text: string) => { finish(text); await vi.advanceTimersByTimeAsync(0) }
}

const pending = () => useActionConfirmStore.getState().pending
const approve = () => useActionConfirmStore.getState().approveCurrent(pending()!.id)
const deny = () => useActionConfirmStore.getState().denyCurrent(pending()!.id)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  handle.mockResolvedValue(null)
  documentRead.mockResolvedValue(okResult)
  clipboardInspect.mockResolvedValue({ kind: 'empty' })
  systemInfo.mockResolvedValue(null)
  memoryList.mockResolvedValue([])
  api.mockResolvedValue({ ok: true, status: 200, data: { reply: 'It ends in June 2027.' } })
  vi.stubGlobal('window', { setTimeout, senti: { hudHide: vi.fn(), documentRead, clipboardInspect, systemInfo, memoryList, api } })
  vi.spyOn(audioCapture, 'start').mockResolvedValue()
  vi.spyOn(audioCapture, 'stop')
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation(fn => { emit = fn; return () => {} })
  useSettingsStore.setState({ setupCompleted: true, permissionsReviewed: true, confirmActions: false })
  useActionLogStore.setState({ entries: [] })
  useDocumentContextStore.setState({ history: [] })
  resetDocumentFollowUp()
  await wake().start()
})

afterEach(() => {
  wake().stop()
  useActionConfirmStore.getState().resetConfirmations()
  useSettingsStore.setState({ setupCompleted: false, permissionsReviewed: false, confirmActions: false })
  resetDocumentFollowUp()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('asks for approval of the named file before reading it, then answers from the text locally', async () => {
  wake().engage()
  await transcribing()('summarize report.pdf')

  expect(pending()?.action).toBe('read_document')
  expect(documentRead).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)

  approve()
  await vi.advanceTimersByTimeAsync(0)

  expect(documentRead).toHaveBeenCalledWith({ target: 'report.pdf', chunk: 1 })
  expect(chatCalls()).toHaveLength(1)
  expect(chatCalls()[0].body.document).toMatchObject({ name: 'report.pdf', text: docText })
  // The reply can quote the file: spoken by the local voice, never cloud TTS.
  expect(say.mock.lastCall?.[0]).toEqual({ text: 'It ends in June 2027.', audio: null, localOnly: true })
  expect(useActionLogStore.getState().entries[0]).toMatchObject({ action: 'read_document', status: 'executed' })
})

it('speaks the refusal when the file is not approved, and never reaches the model', async () => {
  wake().engage()
  await transcribing()('summarize report.pdf')
  deny()
  await vi.advanceTimersByTimeAsync(0)

  expect(documentRead).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)
  expect(say.mock.lastCall?.[0].text).toContain("I didn't read the file or send anything from it.")
})

it('says plainly why a file could not be read, instead of guessing at it', async () => {
  documentRead.mockResolvedValue({ ok: false, error: 'encrypted', name: 'report.pdf' })
  wake().engage()
  await transcribing()('summarize report.pdf')
  approve()
  await vi.advanceTimersByTimeAsync(0)

  expect(chatCalls()).toHaveLength(0)
  expect(say.mock.lastCall?.[0].text).toContain('password-protected')
})

it('puts a model-requested read through the same gate, then answers from a second grounded call', async () => {
  api.mockImplementation(async ({ path, body }) => ({
    ok: true, status: 200,
    data: path === '/api/device/chat'
      ? (body.document
          ? { reply: 'The deposit is 1200 pounds.' }
          : { reply: '', action: { name: 'read_document', args: { query: 'report.pdf' } } })
      : {},
  }))
  wake().engage()
  await transcribing()('what does my lease say')
  await vi.advanceTimersByTimeAsync(0)

  // The model asked for the file; the person at the PC still approves it.
  expect(pending()?.action).toBe('read_document')
  expect(documentRead).not.toHaveBeenCalled()
  approve()
  await vi.advanceTimersByTimeAsync(0)

  expect(documentRead).toHaveBeenCalledWith({ target: 'report.pdf', chunk: 1 })
  expect(chatCalls()).toHaveLength(2)
  expect(chatCalls()[1].body.document).toMatchObject({ text: docText })
  expect(say.mock.lastCall?.[0]).toEqual({ text: 'The deposit is 1200 pounds.', audio: null, localOnly: true })
  // One consented read, one audit entry — the interception must not double-log.
  expect(useActionLogStore.getState().entries.filter(e => e.action === 'read_document')).toHaveLength(1)
})

it('continues a chunked document with "keep reading", after a fresh approval', async () => {
  documentRead.mockResolvedValue({ ...okResult, chars: 24_000, chunk: 1, chunks: 3, truncated: true })
  wake().engage()
  await transcribing()('summarize report.pdf')
  approve()
  await vi.advanceTimersByTimeAsync(0)
  expect(chatCalls()).toHaveLength(1)

  documentRead.mockResolvedValue({ ...okResult, chars: 24_000, chunk: 2, chunks: 3, truncated: true })
  await transcribing()('keep reading')
  expect(pending()?.action).toBe('read_document')
  approve()
  await vi.advanceTimersByTimeAsync(0)

  expect(documentRead).toHaveBeenLastCalledWith({ target: 'report.pdf', chunk: 2 })
  expect(chatCalls()).toHaveLength(2)
  expect(chatCalls()[1].body.document).toMatchObject({ chunk: 2, chunks: 3 })
})

it('does not read a file for a turn that was stopped before approval', async () => {
  wake().engage()
  await transcribing()('summarize report.pdf')
  expect(pending()?.action).toBe('read_document')

  wake().stop()
  expect(pending()).toBeNull()
  await vi.advanceTimersByTimeAsync(0)
  expect(documentRead).not.toHaveBeenCalled()
  expect(chatCalls()).toHaveLength(0)
})