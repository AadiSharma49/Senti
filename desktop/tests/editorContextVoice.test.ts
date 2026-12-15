import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EDITOR_CONTEXT_ACTION, EDITOR_CONTEXT_COMMAND, EDITOR_UNAVAILABLE_REPLY } from '../src/services/editorContext'
import { UtteranceRecorder, type UtteranceCallback } from '../src/services/utteranceRecorder'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'

/**
 * The whole voice path for "what does this do?" / "review this", from the
 * transcript to what is actually sent and said.
 *
 * Two failures are pinned here, because both look fine in a unit test of the
 * service alone: a confident generic answer when there is no editor context
 * behind the question, and a huge file sliced mid-function. A third is pinned
 * too — one ambiguous "this" must never read two private surfaces.
 */

const { apiMock, transcribeMock, sayMock, reportActivityMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  transcribeMock: vi.fn(),
  sayMock: vi.fn(),
  reportActivityMock: vi.fn(),
}))

vi.mock('../src/services/api', () => ({ api: apiMock }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: reportActivityMock }))
vi.mock('../src/services/speechRecognition', () => ({
  loadSpeechRecognition: async () => {},
  transcribeRaw: transcribeMock,
}))
vi.mock('../src/services/greetingService', () => ({ say: sayMock, deviceLang: () => 'en-US' }))
vi.mock('../src/services/audioCapture', () => ({
  audioCapture: {
    start: async () => {},
    stop: () => {},
    subscribe: () => () => {},
    onDeviceLost: () => {},
    getStatus: () => ({ fallbackFrom: null }),
  },
  AudioCapture: { savedMic: () => null, inventory: async () => [] },
}))

const CODE = 'export function run(input) {\n  return input.trim()\n}\n'
const OUTLINE = '1: import { readFile } from "node:fs"\n2: export function first() {\n404: export async function second(input) {'
const SECRET_BODY = 'const apiKey = "PRIVATE_FIXTURE"'
const CLIPBOARD_SECRET = 'CLIPBOARD_PRIVATE_FIXTURE'

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    scope: 'file',
    path: 'src/app.ts',
    languageId: 'typescript',
    startLine: 1,
    endLine: 12,
    lines: 12,
    chars: CODE.length,
    code: CODE,
    ...overrides,
  })
}

const confirmStore = useActionConfirmStore.getState
let uttered: UtteranceCallback | null = null

/** The desktop bridge, stubbed, with Sentinel already listening and engaged. */
async function stubDesktop(bridgeReply: unknown) {
  const codeBridgeRequest = vi.fn().mockResolvedValue(bridgeReply)
  const clipboardInspect = vi.fn().mockResolvedValue({ kind: 'text', text: CLIPBOARD_SECRET })
  const conversationAppend = vi.fn().mockResolvedValue([])
  vi.stubGlobal('window', {
    senti: {
      codeBridgeRequest,
      clipboardInspect,
      conversationAppend,
      memoryList: vi.fn().mockResolvedValue([]),
      hudShow: vi.fn(),
      hudHide: vi.fn(),
      setHudInteractive: vi.fn(),
    },
    setTimeout,
    clearTimeout,
  })
  await openConversation()
  return { codeBridgeRequest, clipboardInspect, conversationAppend }
}

function modelReply(text = 'It trims the input and returns it.') {
  apiMock.mockResolvedValue({
    ok: true,
    status: 200,
    net: 'reached',
    data: { reply: text, audio: 'data:audio/mpeg;base64,SERVER_AUDIO', action: null },
  })
}

/** Say one thing in an already-open conversation. */
async function speak(text: string): Promise<void> {
  transcribeMock.mockResolvedValueOnce(text)
  uttered!({ samples: new Float32Array(16000), sampleRate: 16000, duration: 1.2, timestamp: Date.now() })
  await vi.advanceTimersByTimeAsync(0)
}

const sentBody = () => apiMock.mock.calls[0][1].body as Record<string, any>

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  useActionLogStore.setState({ entries: [] })
  confirmStore().resetConfirmations()
  useConversationLogStore.setState({ turns: [] })
  useSettingsStore.setState({
    confirmActions: false,
    setupCompleted: true,
    permissionsReviewed: true,
    permissions: { ...DEFAULT_PERMISSIONS, alwaysListening: true, codeBridge: true },
  })
  vi.spyOn(UtteranceRecorder.prototype, 'onUtterance').mockImplementation((cb) => {
    uttered = cb
    return () => {}
  })
  vi.spyOn(UtteranceRecorder.prototype, 'start').mockImplementation(() => {})
  vi.spyOn(UtteranceRecorder.prototype, 'stop').mockImplementation(() => {})
})

/** Listening, with a conversation already open — the window bridge is stubbed first. */
async function openConversation(): Promise<void> {
  await useWakeStore.getState().start()
  useWakeStore.getState().engage()
}

afterEach(() => {
  useWakeStore.getState().stop()
  confirmStore().resetConfirmations()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('answers "what does this do" from the code actually in the editor, after one confirmation that names VS Code', async () => {
  const { codeBridgeRequest, clipboardInspect, conversationAppend } = await stubDesktop({ ok: true, text: payload() })
  modelReply()

  await speak('what does this do')

  // An ambiguous "this" asks first, and the prompt says what will be read.
  const pending = confirmStore().pending
  expect(pending).toMatchObject({ action: EDITOR_CONTEXT_ACTION, source: 'voice' })
  expect(pending!.summary).toMatch(/VS Code/)
  expect(codeBridgeRequest).not.toHaveBeenCalled()
  // One ambiguous question must not quietly read two private surfaces.
  expect(clipboardInspect).not.toHaveBeenCalled()

  confirmStore().approveCurrent(pending!.id)
  await vi.waitFor(() => expect(apiMock).toHaveBeenCalledOnce())

  expect(codeBridgeRequest).toHaveBeenCalledWith(EDITOR_CONTEXT_COMMAND, {})
  expect(sentBody().editor).toMatchObject({ scope: 'file', path: 'src/app.ts', code: CODE, structured: false })
  expect(sentBody().clipboard).toBeUndefined()
  expect(sentBody().messages.at(-1)).toEqual({ role: 'user', content: 'what does this do' })

  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())
  // A reply that can quote their code is spoken locally, never by a cloud voice.
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'It trims the input and returns it.', audio: null, localOnly: true }),
    'en-US',
  )
  expect(conversationAppend).not.toHaveBeenCalled()

  // The audit log says the editor was read; it never holds the code or the path.
  const logged = JSON.stringify(useActionLogStore.getState().entries)
  expect(logged).toContain(EDITOR_CONTEXT_ACTION)
  expect(logged).not.toContain('input.trim')
  expect(logged).not.toContain('src/app.ts')
  expect(JSON.stringify(reportActivityMock.mock.calls)).not.toContain('input.trim')
})

it('says plainly that there is no code open, instead of letting the model answer generically', async () => {
  const { codeBridgeRequest } = await stubDesktop({ ok: false, text: 'editor-context:no-editor There is no active file editor.' })

  await speak('review this code')
  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())

  expect(codeBridgeRequest).toHaveBeenCalledWith(EDITOR_CONTEXT_COMMAND, {})
  // No model call at all: nothing can be invented about code that was never read.
  expect(apiMock).not.toHaveBeenCalled()
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: EDITOR_UNAVAILABLE_REPLY['no-editor'], audio: null }),
    'en-US',
  )
  expect(useActionLogStore.getState().entries[0]).toMatchObject({ action: EDITOR_CONTEXT_ACTION, status: 'failed' })
})

it('gives the extension-out-of-date explanation when an older extension does not know the command', async () => {
  await stubDesktop({ ok: false, text: 'Unsupported workspace command.' })

  await speak('review this code')
  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())

  expect(apiMock).not.toHaveBeenCalled()
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: EDITOR_UNAVAILABLE_REPLY.unsupported, audio: null }),
    'en-US',
  )
})

it('sends structure and no code at all when the open file is too large to send', async () => {
  const { codeBridgeRequest } = await stubDesktop({
    ok: true,
    text: payload({ chars: 90_000, lines: 808, endLine: 808, code: undefined, outline: OUTLINE }),
  })
  modelReply('It has two exported functions.')

  await speak('review this file')
  await vi.waitFor(() => expect(apiMock).toHaveBeenCalledOnce())

  expect(codeBridgeRequest).toHaveBeenCalledWith(EDITOR_CONTEXT_COMMAND, {})
  expect(sentBody().editor).toMatchObject({ structured: true, outline: OUTLINE })
  expect(sentBody().editor.code).toBeUndefined()
  expect(JSON.stringify(sentBody())).not.toContain(SECRET_BODY)
  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'It has two exported functions.', audio: null, localOnly: true }),
    'en-US',
  )
})

it('refuses to answer from a fragment when an over-cap payload carries no usable structure', async () => {
  await stubDesktop({ ok: true, text: payload({ chars: 90_000, lines: 900, endLine: 900, code: `${CODE}${SECRET_BODY}\n${'x'.repeat(7000)}` }) })

  await speak('review this file')
  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())

  expect(apiMock).not.toHaveBeenCalled()
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: EDITOR_UNAVAILABLE_REPLY['too-large'], audio: null }),
    'en-US',
  )
})

it('reads nothing when the confirmation is declined', async () => {
  const { codeBridgeRequest, clipboardInspect } = await stubDesktop({ ok: true, text: payload() })

  await speak('explain this')
  const pending = confirmStore().pending
  expect(pending).toMatchObject({ action: EDITOR_CONTEXT_ACTION })
  confirmStore().denyCurrent(pending!.id)
  await vi.waitFor(() => expect(sayMock).toHaveBeenCalled())

  expect(codeBridgeRequest).not.toHaveBeenCalled()
  expect(clipboardInspect).not.toHaveBeenCalled()
  expect(apiMock).not.toHaveBeenCalled()
  expect(sayMock).toHaveBeenCalledWith(
    expect.objectContaining({ text: "I didn't read your editor or send anything from it.", audio: null }),
    'en-US',
  )
})

it('never touches the editor for a question that is not about the code in front of you', async () => {
  const { codeBridgeRequest } = await stubDesktop({ ok: true, text: payload() })
  modelReply('Paris.')

  await speak('what is the capital of France')
  await vi.waitFor(() => expect(apiMock).toHaveBeenCalledOnce())

  expect(codeBridgeRequest).not.toHaveBeenCalled()
  expect(sentBody().editor).toBeUndefined()
  expect(useActionLogStore.getState().entries).toEqual([])
})
