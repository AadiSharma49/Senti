import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EDITOR_CODE_MAX_CHARS, editorContextPromptBlock, toEditorContext } from '../../shared/editorContextTypes'
import {
  EDITOR_CONTEXT_ACTION,
  EDITOR_CONTEXT_COMMAND,
  EDITOR_UNAVAILABLE_REPLY,
  editorContextForPrompt,
  editorContextForRequest,
  editorContextReply,
  editorReviewReference,
} from '../src/services/editorContext'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

/**
 * "What does this do?" must be answered from the code actually in the editor —
 * or, when there is nothing to read, with a plain explanation of what is
 * missing. The two failure modes this pins are a confident generic answer with
 * no editor context behind it, and a huge file sliced mid-function.
 */

const confirmStore = useActionConfirmStore.getState

/** An ambiguous "this" always asks first; approve it so the read can go ahead. */
async function approve<T>(run: Promise<T>): Promise<T> {
  await vi.waitFor(() => expect(confirmStore().pending).not.toBeNull())
  confirmStore().approveCurrent(confirmStore().pending!.id)
  return run
}

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    scope: 'file',
    path: 'src/app.ts',
    languageId: 'typescript',
    startLine: 1,
    endLine: 12,
    lines: 12,
    chars: 120,
    code: 'export function run() {\n  return 1\n}\n',
    ...overrides,
  })
}

function stubBridge(reply: unknown, command = EDITOR_CONTEXT_COMMAND) {
  const codeBridgeRequest = vi.fn().mockResolvedValue(reply)
  vi.stubGlobal('window', { senti: { codeBridgeRequest } })
  return { codeBridgeRequest, command }
}

const CODE = 'export function run() {\n  return 1\n}\n'
const SECRET_BODY = 'const apiKey = "PRIVATE_FIXTURE"'

beforeEach(() => {
  vi.clearAllMocks()
  useActionLogStore.setState({ entries: [] })
  confirmStore().resetConfirmations()
  useSettingsStore.setState({
    confirmActions: false,
    permissions: { ...DEFAULT_PERMISSIONS, codeBridge: true },
  })
})

afterEach(() => {
  confirmStore().resetConfirmations()
  vi.unstubAllGlobals()
  useSettingsStore.setState({ confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
})

describe('editorReviewReference — what points at the editor', () => {
  it.each([
    ['what does this do', 'this'],
    ['review this', 'this'],
    ['explain this', 'this'],
    ['can you review this', 'this'],
    ['walk me through this', 'this'],
    ["what's wrong with this", 'this'],
    ['how does this work', 'this'],
    ['why doesn\'t this work', 'this'],
    ['review this code', 'code'],
    ['what does this function do', 'code'],
    ['explain this file', 'code'],
    ['can you review my code', 'code'],
    ['what does the selected code do', 'code'],
    ['review the file I have open', 'code'],
    ['look at this code', 'code'],
    ['debug this function', 'code'],
    ['any bugs in this snippet', 'code'],
    ['Sentinel, what does this do', 'this'],
  ])('claims %j as %j', (utterance, expected) => {
    expect(editorReviewReference(utterance)).toBe(expected)
  })

  it.each([
    // clipboard, screen and document requests stay with the surfaces that own them
    'what did I just copy',
    'explain my clipboard',
    'what is in my clipboard',
    "what's on my screen",
    'what does this button do',
    'summarise this document',
    'take a screenshot of this',
    // things the editor bridge already answers as tasks
    'read my active file',
    'run my tests',
    'list my workspace files',
    'get my git status',
    // instructions to DO something, not to explain
    'open this file',
    'close this window',
    'save this file',
    'refactor this function',
    'review this and then open chrome',
    // general questions about a language, not about their code
    'what is a function',
    'how do I write a class in python',
    'explain the difference between an interface and a type',
    // reminders still win
    'remind me to review this in 10 minutes',
    'what reminders do I have',
    // opt-outs and unrelated talk
    "don't review this",
    'never mind, do not explain this code',
    'what time is it',
    'tell me a story',
    'how are you',
    '',
    '   ',
  ])('leaves %j alone', (utterance) => {
    expect(editorReviewReference(utterance)).toBeNull()
  })
})

describe('editorContextForRequest — real code from the bridge', () => {
  it('sends the actual selected text for this request only, with no model guess', async () => {
    const { codeBridgeRequest } = stubBridge({
      ok: true,
      text: payload({ scope: 'selection', startLine: 4, endLine: 9, lines: 6, chars: CODE.length, code: CODE }),
    })

    const use = await editorContextForRequest('review this code')

    expect(codeBridgeRequest).toHaveBeenCalledWith(EDITOR_CONTEXT_COMMAND, {})
    expect(use.kind).toBe('code')
    const context = editorContextForPrompt(use)!
    expect(context).toMatchObject({ scope: 'selection', path: 'src/app.ts', startLine: 4, endLine: 9, structured: false })
    expect(context.code).toBe(CODE)
    expect(editorContextReply(use)).toBeNull() // carry on with the model, grounded in this code
    expect(editorContextPromptBlock(context)).toContain('the user\'s selection in src/app.ts, lines 4–9')
    expect(editorContextPromptBlock(context)).toContain(CODE)
  })

  it('falls back to the open file when nothing is selected', async () => {
    stubBridge({ ok: true, text: payload({ scope: 'file', code: CODE }) })
    const use = await approve(editorContextForRequest('what does this do'))
    expect(editorContextForPrompt(use)).toMatchObject({ scope: 'file', code: CODE })
  })

  it('never writes code, reminder text or private bodies into the durable action log', async () => {
    stubBridge({ ok: true, text: payload({ code: `${CODE}${SECRET_BODY}` }) })
    await editorContextForRequest('explain this file')
    const entry = useActionLogStore.getState().entries[0]
    expect(entry).toMatchObject({ action: EDITOR_CONTEXT_ACTION, status: 'executed', target: 'VS Code editor' })
    const logged = JSON.stringify(useActionLogStore.getState().entries)
    expect(logged).not.toContain('PRIVATE_FIXTURE')
    expect(logged).not.toContain('export function run')
    expect(logged).not.toContain('src/app.ts')
  })

  it('asks before reading when the reference is ambiguous, and reads nothing when declined', async () => {
    const { codeBridgeRequest } = stubBridge({ ok: true, text: payload() })
    const pending = editorContextForRequest('what does this do')
    await Promise.resolve()
    expect(confirmStore().pending).toMatchObject({ action: EDITOR_CONTEXT_ACTION, source: 'voice' })
    expect(codeBridgeRequest).not.toHaveBeenCalled()

    confirmStore().denyCurrent(confirmStore().pending!.id)
    const use = await pending
    expect(use.kind).toBe('declined')
    expect(editorContextReply(use)).toBe("I didn't read your editor or send anything from it.")
    expect(codeBridgeRequest).not.toHaveBeenCalled()
  })

  it('honours the confirmation setting for an explicit code request too', async () => {
    const { codeBridgeRequest } = stubBridge({ ok: true, text: payload() })
    useSettingsStore.setState({ confirmActions: true })
    const pending = editorContextForRequest('review this code')
    await Promise.resolve()
    expect(confirmStore().pending).toMatchObject({ action: EDITOR_CONTEXT_ACTION })
    expect(codeBridgeRequest).not.toHaveBeenCalled()
    confirmStore().approveCurrent(confirmStore().pending!.id)
    expect((await pending).kind).toBe('code')
    expect(codeBridgeRequest).toHaveBeenCalledOnce()
  })

  it('reads nothing when the VS Code permission is switched off', async () => {
    const { codeBridgeRequest } = stubBridge({ ok: true, text: payload() })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, codeBridge: false } })

    const use = await editorContextForRequest('review this code')

    expect(codeBridgeRequest).not.toHaveBeenCalled()
    expect(use.kind).toBe('declined')
    expect(editorContextReply(use)).toMatch(/not allowed to read code from your VS Code editor/i)
    expect(useActionLogStore.getState().entries[0]).toMatchObject({ status: 'rejected', reason: 'permission-denied' })
  })

  it('reads nothing at all for an utterance that is not about editor code', async () => {
    const { codeBridgeRequest } = stubBridge({ ok: true, text: payload() })
    const use = await editorContextForRequest('what is the weather')
    expect(use).toEqual({ kind: 'none' })
    expect(codeBridgeRequest).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries).toEqual([])
  })
})

describe('editorContextForRequest — oversized code becomes structure, never a slice', () => {
  /** A file far larger than the cap, with a recognisable body in the middle. */
  const huge = [
    'import { readFile } from "node:fs"',
    'export function first() {',
    ...Array.from({ length: 400 }, (_, i) => `  const step${i} = ${i} + 1`),
    '}',
    'export async function second(input: string) {',
    `  const secret = "${'x'.repeat(200)}"`,
    ...Array.from({ length: 400 }, (_, i) => `  const tail${i} = ${i} * 2`),
    '  return input',
    '}',
  ].join('\n')

  it('caps by replacing an oversized payload with its structure, and sends no partial code', async () => {
    expect(huge.length).toBeGreaterThan(EDITOR_CODE_MAX_CHARS)
    const outline = '1: import { readFile } from "node:fs"\n2: export function first() {\n404: export async function second(input: string) {'
    stubBridge({
      ok: true,
      text: payload({ chars: huge.length, lines: 808, endLine: 808, code: undefined, outline }),
    })

    const use = await editorContextForRequest('what does this file do')
    const context = editorContextForPrompt(use)!

    expect(context.structured).toBe(true)
    expect(context.code).toBeUndefined()
    expect(context.outline).toBe(outline)
    const block = editorContextPromptBlock(context)
    expect(block).toContain('STRUCTURE')
    expect(block).toContain('export async function second(input: string) {')
    // Not one character of the real body is sent, so nothing is cut mid-function.
    expect(block).not.toContain('const step0 = 0 + 1')
    expect(block).not.toContain('const tail0 = 0 * 2')
    expect(block).not.toContain(huge.slice(1000, 1200))
    expect(useActionLogStore.getState().entries[0]).toMatchObject({ status: 'executed' })
  })

  it('drops over-cap code a client tried to smuggle in rather than truncating it', () => {
    const oversized = 'x'.repeat(EDITOR_CODE_MAX_CHARS + 1)
    const withOutline = toEditorContext({ v: 1, scope: 'file', path: 'a.ts', code: oversized, outline: '1: export function a() {' })
    expect(withOutline).toMatchObject({ structured: true, outline: '1: export function a() {' })
    expect(withOutline?.code).toBeUndefined()

    // No structure either: nothing usable, so nothing is sent at all.
    expect(toEditorContext({ v: 1, scope: 'file', path: 'a.ts', code: oversized })).toBeNull()
  })

  it('says so plainly when the payload is too large to send and carries no structure', async () => {
    stubBridge({ ok: true, text: payload({ chars: 40_000, code: undefined, outline: undefined }) })
    const use = await editorContextForRequest('review this file')
    expect(use).toMatchObject({ kind: 'unavailable', reason: 'too-large' })
    expect(editorContextReply(use)).toBe(EDITOR_UNAVAILABLE_REPLY['too-large'])
  })

  it('refuses a payload the bridge cut short instead of answering from a fragment', async () => {
    const cut = `${payload({ chars: 90_000, code: undefined, outline: 'x'.repeat(20_000) }).slice(0, 15_900)}\n[VS Code response truncated]`
    stubBridge({ ok: true, text: cut })
    const use = await editorContextForRequest('explain this file')
    expect(use).toMatchObject({ kind: 'unavailable', reason: 'too-large' })
    expect(editorContextForPrompt(use)).toBeNull()
  })

  it('reports an empty file as empty rather than sending an empty prompt', async () => {
    stubBridge({ ok: true, text: payload({ chars: 0, lines: 1, endLine: 1, code: '' }) })
    const use = await editorContextForRequest('what does this file do')
    expect(use).toMatchObject({ kind: 'unavailable', reason: 'empty' })
    expect(editorContextReply(use)).toBe(EDITOR_UNAVAILABLE_REPLY.empty)
  })
})

describe('editorContextForRequest — no editor context available at all', () => {
  it.each([
    [
      'nothing open in the editor',
      { ok: false, text: 'editor-context:no-editor There is no active file editor.' },
      'no-editor',
    ],
    ['extension not connected', { ok: false, text: 'VS Code is offline. Open the paired extension and try again.' }, 'not-connected'],
    ['bridge disconnected mid-request', { ok: false, text: 'VS Code disconnected before replying. Check VS Code before retrying.' }, 'not-connected'],
    ['extension too old for the command', { ok: false, text: 'Unsupported workspace command.' }, 'unsupported'],
    ['an unreadable workspace', { ok: false, text: 'Workspace file operation failed (EACCES).' }, 'unreadable'],
    ['a malformed reply', { ok: true, text: 'not json at all' }, 'unreadable'],
    ['a reply with no shape', null, 'unreadable'],
  ])('gives a distinct plain explanation for %s', async (_label, reply, reason) => {
    stubBridge(reply)
    const use = await editorContextForRequest('review this code')
    expect(use).toMatchObject({ kind: 'unavailable', reason })
    const text = editorContextReply(use)!
    expect(text).toBe(EDITOR_UNAVAILABLE_REPLY[reason as keyof typeof EDITOR_UNAVAILABLE_REPLY])
    // Nothing is sent to the model, so it cannot answer generically about code it never saw.
    expect(editorContextForPrompt(use)).toBeNull()
    expect(useActionLogStore.getState().entries[0]).toMatchObject({ status: 'failed' })
  })

  it('gives its own explanation when this build has no VS Code bridge at all', async () => {
    vi.stubGlobal('window', { senti: {} })
    const use = await approve(editorContextForRequest('what does this do'))
    expect(use).toMatchObject({ kind: 'unavailable', reason: 'no-bridge' })
    expect(editorContextReply(use)).toBe(EDITOR_UNAVAILABLE_REPLY['no-bridge'])
  })

  it('keeps every unavailable explanation distinct and specific', () => {
    const texts = Object.values(EDITOR_UNAVAILABLE_REPLY)
    expect(new Set(texts).size).toBe(texts.length)
    for (const text of texts) {
      expect(text).toMatch(/VS Code|editor|code|file/i)
      expect(text).not.toMatch(/^I'?m (not sure|unable to help)/i)
    }
    expect(EDITOR_UNAVAILABLE_REPLY['no-editor']).toMatch(/no code open/i)
    expect(EDITOR_UNAVAILABLE_REPLY['not-connected']).toMatch(/isn'?t connected/i)
  })
})
