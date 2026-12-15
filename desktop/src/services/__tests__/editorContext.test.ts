import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EDITOR_BRIDGE_MAX_CHARS,
  EDITOR_CONTEXT_COMMAND,
  EDITOR_MAX_CHARS,
  capText,
  detectEditorWindow,
  editorModeInstruction,
  editorPromptBlock,
  editorTarget,
  parseEditorBridgeReply,
  toEditorContext,
  type EditorContext,
} from '../../../../shared/editorTypes'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'
import { useEditorContextStore } from '../../state/editorContextStore'
import { useSettingsStore } from '../../state/settingsStore'
import { editorContext, editorForRequest, editorIntent, editorReply } from '../editorContext'

/**
 * "Explain this" / "review this" with an editor in front.
 *
 *   1. The editor is read ONLY when the request points at it AND an editor is
 *      focused, after the same consent gate as every other read.
 *   2. What is sent is capped on the desktop and capped again on the server.
 *   3. No editor, no permission, no text: each is said plainly, never guessed.
 *   4. Every attempt leaves an audit entry without the code itself.
 */

const apiMock = vi.hoisted(() => vi.fn())
const lookAtScreenMock = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: apiMock }))
vi.mock('../vision', () => ({ lookAtScreen: lookAtScreenMock }))

const activeWindow = vi.fn()
const codeBridgeRequest = vi.fn()
const screenshotGrab = vi.fn()

const CODE_WINDOW = { title: 'src/App.tsx - Senti - Visual Studio Code', process: 'Code' }

function bridgeReply(over: Partial<ReturnType<typeof parseEditorBridgeReply> & object> = {}) {
  return JSON.stringify({
    path: 'src/App.tsx', language: 'typescript', scope: 'file',
    startLine: 1, endLine: 12, totalLines: 12, chars: 300, truncated: false, text: 'export default function App() {}\n', ...over,
  })
}

function stubBridge(extra: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { senti: { activeWindow, codeBridgeRequest, screenshotGrab, ...extra } })
}

const log = () => useActionLogStore.getState().entries
const history = () => useEditorContextStore.getState().history
const confirmation = () => useActionConfirmStore.getState()

function settlePrompt(allow: boolean) {
  const { pending, approveCurrent, denyCurrent } = confirmation()
  expect(pending).not.toBeNull()
  if (allow) approveCurrent(pending!.id)
  else denyCurrent(pending!.id)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  useSettingsStore.setState({
    confirmActions: false,
    permissions: { ...useSettingsStore.getState().permissions, codeBridge: true, seeScreen: false },
  })
  useActionLogStore.setState({ entries: [] })
  useEditorContextStore.setState({ history: [] })
  activeWindow.mockResolvedValue(CODE_WINDOW)
  codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply() })
  stubBridge()
})

afterEach(() => {
  confirmation().resetConfirmations()
  useSettingsStore.setState({ confirmActions: false })
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('which requests point at the editor', () => {
  const ASKING = [
    ['explain this', 'explain'],
    ['Explain this, please', 'explain'],
    ['what does this do', 'explain'],
    ['what does this function do?', 'explain'],
    ['walk me through this code', 'explain'],
    ['can you explain this component', 'explain'],
    ['explain this file', 'explain'],
    ['how does this work', 'explain'],
    ['review this', 'review'],
    ['Review this code', 'review'],
    ['review my selection', 'review'],
    ['code review this function', 'review'],
    ["what's wrong with this", 'review'],
    ['find the bugs in this code', 'review'],
  ] as const

  it.each(ASKING)('reads the editor for %j', (phrase, mode) => {
    expect(editorIntent(phrase)).toMatchObject({ mode })
  })

  const NOT_ASKING = [
    // ordinary questions and orders
    'what time is it',
    'explain recursion', // a concept, not what is on screen
    'how do I fix an off-by-one error',
    'read my active file',
    'open this file',
    'close this code window',
    'take a screenshot',
    'run my tests',
    'write a function that reverses a string',
    // the clipboard has its own route
    'explain the clipboard',
    'what did I just copy',
    'review what I pasted',
    // opting out
    "don't review my code",
    'do not explain this',
    'explain this without reading my code',
    // nothing to point at
    '',
    '   ',
  ]

  it.each(NOT_ASKING)('never reads it for %j', (phrase) => {
    expect(editorIntent(phrase)).toBeNull()
  })

  it('tells a named target from a bare "this"', () => {
    expect(editorIntent('explain this')).toEqual({ mode: 'explain', reference: 'this', explicit: false })
    expect(editorIntent('review this file')).toMatchObject({ reference: 'file', explicit: true })
    expect(editorIntent('explain this function')).toMatchObject({ reference: 'code', explicit: true })
    expect(editorIntent('review my selection')).toMatchObject({ reference: 'selection', explicit: true })
  })

  it('gives explain and review different instructions', () => {
    const explain = editorModeInstruction('explain')
    const review = editorModeInstruction('review')
    expect(explain).toMatch(/^EXPLAIN this code/)
    expect(review).toMatch(/^REVIEW this code/)
    expect(review).toMatch(/bugs/)
    expect(review).toMatch(/not a\s+full-repository audit/)
    expect(explain).not.toMatch(/bugs|audit/)
  })
})

describe('which window counts as a code editor', () => {
  it('knows editors by process and finds the file in the title', () => {
    expect(detectEditorWindow(CODE_WINDOW)).toEqual({ name: 'VS Code', file: 'src/App.tsx' })
    expect(detectEditorWindow({ title: 'main.py - bot - PyCharm', process: 'pycharm64' })).toEqual({ name: 'PyCharm', file: 'main.py' })
    expect(detectEditorWindow({ title: 'notes.md - Sublime Text', process: 'sublime_text' })).toEqual({ name: 'Sublime Text', file: 'notes.md' })
    expect(detectEditorWindow({ title: 'D:\\work\\lib\\a.ts - work - Cursor', process: 'Cursor' })?.file).toBe('D:\\work\\lib\\a.ts')
  })

  it("strips VS Code's unsaved marker and ignores its non-file tabs", () => {
    expect(detectEditorWindow({ title: '● App.tsx - Senti - Visual Studio Code', process: 'Code' })?.file).toBe('App.tsx')
    expect(detectEditorWindow({ title: 'Welcome - Senti - Visual Studio Code', process: 'Code' })).toEqual({ name: 'VS Code', file: '' })
    expect(detectEditorWindow({ title: 'Settings - Senti - Visual Studio Code', process: 'Code' })?.file).toBe('')
  })

  it('accepts an unknown process only when its title ends with an editor name', () => {
    expect(detectEditorWindow({ title: 'a.ts - proj - Some New Editor', process: 'someneweditor' })).toBeNull()
    expect(detectEditorWindow({ title: 'a.ts - proj - Zed', process: 'zed-editor' })).toEqual({ name: 'Zed', file: 'a.ts' })
  })

  it('never treats a browser, Sentinel itself, or nothing as an editor', () => {
    expect(detectEditorWindow({ title: 'Visual Studio Code - Google Chrome', process: 'chrome' })).toBeNull()
    expect(detectEditorWindow({ title: 'How to use Cursor - Stack Overflow', process: 'msedge' })).toBeNull()
    expect(detectEditorWindow({ title: 'App.tsx - Senti - Visual Studio Code', process: 'chrome' })).toBeNull()
    expect(detectEditorWindow({ title: 'Sentinel', process: 'Sentinel' })).toBeNull()
    expect(detectEditorWindow(null)).toBeNull()
    expect(detectEditorWindow({ title: '', process: '' })).toBeNull()
  })
})

describe('reading the focused editor through the paired extension', () => {
  it('sends the selection when there is one', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply({ scope: 'selection', startLine: 4, endLine: 9, chars: 210, text: 'const a = 1\n' }) })
    const use = await editorForRequest('explain this')
    expect(editorReply(use)).toBeNull()
    expect(editorContext(use)).toMatchObject({
      mode: 'explain', editor: 'VS Code', path: 'src/App.tsx', language: 'typescript',
      scope: 'selection', startLine: 4, endLine: 9, chars: 210, truncated: false, text: 'const a = 1\n', source: 'bridge',
    })
  })

  it('falls back to the whole file when nothing is selected', async () => {
    const use = await editorForRequest('explain this')
    expect(editorContext(use)).toMatchObject({ scope: 'file', startLine: 1, text: 'export default function App() {}\n' })
  })

  it('asks the extension for exactly one thing, with no arguments', async () => {
    await editorForRequest('review this')
    expect(codeBridgeRequest).toHaveBeenCalledTimes(1)
    expect(codeBridgeRequest).toHaveBeenCalledWith(EDITOR_CONTEXT_COMMAND, {})
    expect(activeWindow).toHaveBeenCalledTimes(1)
    expect(activeWindow).toHaveBeenCalledWith(false)
  })

  it('keeps review and explain apart all the way to the prompt', async () => {
    const review = editorContext(await editorForRequest('review this code'))!
    const explain = editorContext(await editorForRequest('explain this code'))!
    expect(review.mode).toBe('review')
    expect(explain.mode).toBe('explain')
    expect(editorPromptBlock(review)).toContain(editorModeInstruction('review'))
    expect(editorPromptBlock(explain)).toContain(editorModeInstruction('explain'))
    expect(editorPromptBlock(explain)).not.toContain('REVIEW this code')
    expect(editorPromptBlock(review)).not.toContain('EXPLAIN this code')
  })

  it('stops at the cap and says so, in the context and in the prompt', async () => {
    const big = 'x'.repeat(50_000)
    codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply({ scope: 'selection', text: big, chars: 90_000, truncated: true }) })
    const ctx = editorContext(await editorForRequest('explain this'))!
    expect(ctx.text).toHaveLength(EDITOR_MAX_CHARS)
    expect(ctx.chars).toBe(90_000)
    expect(ctx.truncated).toBe(true)
    expect(editorPromptBlock(ctx)).toContain(`first ${EDITOR_MAX_CHARS} of 90000 characters`)
    expect(editorPromptBlock(ctx)).toContain('never assume what it said')
  })

  it('caps again on the server, whatever a client claims', () => {
    const honest = toEditorContext({ mode: 'explain', text: 'a'.repeat(EDITOR_MAX_CHARS), chars: EDITOR_MAX_CHARS, truncated: false })
    expect(honest).toMatchObject({ text: 'a'.repeat(EDITOR_MAX_CHARS), truncated: false })
    const lying = toEditorContext({ mode: 'review', text: 'b'.repeat(100_000), chars: 5, truncated: false, scope: 'selection', startLine: 3, endLine: 99, source: 'screen' })
    expect(lying?.text).toHaveLength(EDITOR_MAX_CHARS)
    expect(lying).toMatchObject({ truncated: true, chars: 100_000, mode: 'review', scope: 'selection', startLine: 3, endLine: 99, source: 'screen' })
    expect(toEditorContext({ text: '   ' })).toBeNull()
    expect(toEditorContext('read my file')).toBeNull()
    expect(toEditorContext(null)).toBeNull()
  })

  it('refuses a malformed or cut-off extension reply instead of guessing from it', () => {
    expect(parseEditorBridgeReply(bridgeReply())).toMatchObject({ path: 'src/App.tsx', scope: 'file' })
    expect(parseEditorBridgeReply('{"path":"a.ts","text":"x"')).toBeNull() // truncated JSON
    expect(parseEditorBridgeReply('src/App.tsx\nexport const a = 1')).toBeNull() // not JSON
    expect(parseEditorBridgeReply(JSON.stringify({ text: 'x', scope: 'file', startLine: 5, endLine: 2 }))).toBeNull() // impossible range
    expect(parseEditorBridgeReply(JSON.stringify({ scope: 'file', startLine: 1, endLine: 1 }))).toBeNull() // no text at all
  })

  it('keeps the extension reply inside the bridge frame, even for code that escapes badly', () => {
    // The bridge cuts results at 16,000 characters; JSON must survive that.
    const { editorReply } = createRequire(import.meta.url)('../../../../vscode-extension/handlers.cjs') as
      { editorReply: (payload: Record<string, unknown>) => string }
    const worst = '"\\\n'.repeat(EDITOR_BRIDGE_MAX_CHARS / 3)
    const json = editorReply({ path: 'a.ts', language: 'ts', scope: 'file', startLine: 1, endLine: 9, totalLines: 9, chars: worst.length, truncated: false, text: worst })
    expect(json.length).toBeLessThan(16_000)
    const parsed = parseEditorBridgeReply(json)!
    expect(parsed.text.length).toBeLessThan(EDITOR_BRIDGE_MAX_CHARS)
    expect(parsed.chars).toBe(worst.length)
    expect(parsed.truncated).toBe(true)
    expect(capText('abcdef', 3)).toEqual({ text: 'abc', chars: 6, truncated: true })
  })
})

describe('no editor, no permission, no text', () => {
  it("says plainly when no editor is focused and the request named code", async () => {
    activeWindow.mockResolvedValue({ title: 'Inbox - Mail', process: 'olk' })
    const use = await editorForRequest('review this code')
    expect(use).toEqual({ kind: 'no-editor' })
    expect(editorReply(use)).toMatch(/I don't see a code editor focused right now/)
    expect(codeBridgeRequest).not.toHaveBeenCalled()
    expect(history()[0]).toMatchObject({ outcome: 'no-editor', editor: '', preview: '' })
  })

  it('lets a bare "this" carry on to the rest of the turn when no editor is focused', async () => {
    activeWindow.mockResolvedValue(null)
    expect(await editorForRequest('explain this')).toEqual({ kind: 'none' })
    expect(history()).toHaveLength(0)
  })

  it('does not touch anything when the request is not about the editor', async () => {
    expect(await editorForRequest('what time is it')).toEqual({ kind: 'none' })
    expect(activeWindow).not.toHaveBeenCalled()
    expect(codeBridgeRequest).not.toHaveBeenCalled()
  })

  it('does not use the extension when its permission is off, and says why', async () => {
    useSettingsStore.setState({ permissions: { ...useSettingsStore.getState().permissions, codeBridge: false } })
    const use = await editorForRequest('explain this code')
    expect(codeBridgeRequest).not.toHaveBeenCalled()
    expect(use).toEqual({ kind: 'unavailable', editor: 'VS Code', reason: 'no-permission' })
    expect(editorReply(use)).toMatch(/I'm not allowed to read it/)
    expect(editorReply(use)).toMatch(/Use the VS Code bridge/)
  })

  it('asks before reading when confirmations are on, and respects a no', async () => {
    useSettingsStore.setState({ confirmActions: true })
    const pending = editorForRequest('review this code')
    await vi.advanceTimersByTimeAsync(0)
    expect(codeBridgeRequest).not.toHaveBeenCalled()
    expect(confirmation().pending).toMatchObject({ action: 'read_editor_context', target: 'VS Code' })
    expect(confirmation().pending?.summary).toMatch(/send up to 6000 characters/)
    settlePrompt(false)
    const use = await pending
    expect(use.kind).toBe('declined')
    expect(editorReply(use)).toMatch(/I didn't read your editor or send anything from it/)
    expect(codeBridgeRequest).not.toHaveBeenCalled()
  })

  it('reads after a yes', async () => {
    useSettingsStore.setState({ confirmActions: true })
    const pending = editorForRequest('review this code')
    await vi.advanceTimersByTimeAsync(0)
    settlePrompt(true)
    expect((await pending).kind).toBe('text')
    expect(codeBridgeRequest).toHaveBeenCalledTimes(1)
  })

  it('says when the editor has no file open', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: false, text: 'There is no active file editor.' })
    const use = await editorForRequest('explain this code')
    expect(use).toEqual({ kind: 'unavailable', editor: 'VS Code', reason: 'no-file-open' })
    expect(editorReply(use)).toMatch(/no file is open/)
  })

  it('falls back to one look at the screen when the extension is offline and the screen is allowed', async () => {
    useSettingsStore.setState({ permissions: { ...useSettingsStore.getState().permissions, seeScreen: true } })
    codeBridgeRequest.mockResolvedValue({ ok: false, text: 'VS Code is offline. Open the paired extension and try again.' })
    lookAtScreenMock.mockResolvedValue({ ok: true, text: 'File: App.tsx\nexport const a = 1\nexport const b = a + 1' })
    const use = await editorForRequest('explain this')
    expect(lookAtScreenMock).toHaveBeenCalledTimes(1)
    expect(lookAtScreenMock.mock.calls[0][0]).toMatch(/Transcribe the code/)
    expect(editorContext(use)).toMatchObject({
      source: 'screen', path: 'App.tsx', scope: 'file', startLine: null, text: 'export const a = 1\nexport const b = a + 1',
    })
    expect(editorPromptBlock(editorContext(use)!)).toMatch(/transcribed from a screenshot/i)
  })

  it('is honest when the screen could not be read either', async () => {
    useSettingsStore.setState({ permissions: { ...useSettingsStore.getState().permissions, seeScreen: true } })
    codeBridgeRequest.mockResolvedValue({ ok: false, text: 'VS Code is offline.' })
    lookAtScreenMock.mockResolvedValue({ ok: true, text: 'NO_CODE_VISIBLE' })
    const use = await editorForRequest('explain this code')
    expect(use).toEqual({ kind: 'unavailable', editor: 'VS Code', reason: 'screen-failed' })
    expect(editorReply(use)).toMatch(/couldn't make out the code/)
    expect(history()[0]).toMatchObject({ outcome: 'unavailable', status: 'failed' })
  })

  it('does not look at the screen when the bridge is offline but the screen is not allowed', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: false, text: 'VS Code is offline.' })
    const use = await editorForRequest('explain this code')
    expect(use).toEqual({ kind: 'unavailable', editor: 'VS Code', reason: 'bridge-offline' })
    expect(lookAtScreenMock).not.toHaveBeenCalled()
    expect(editorReply(use)).toMatch(/VS Code bridge isn't connected/)
  })

  it('answers an empty file without calling the model', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply({ text: '   ', chars: 0 }) })
    const review = await editorForRequest('review this file')
    expect(review).toEqual({ kind: 'empty', editor: 'VS Code', mode: 'review' })
    expect(editorReply(review)).toMatch(/nothing to review/)
    expect(editorContext(review)).toBeNull()
  })
})

describe('the audit trail', () => {
  it('records what was read and how much — never the code', async () => {
    await editorForRequest('review my selection')
    const [entry] = log()
    expect(entry).toMatchObject({
      action: 'read_editor_context', label: 'Review editor code', source: 'voice', status: 'executed', target: 'VS Code, src/App.tsx lines 1–12',
    })
    expect(entry.outcome).toMatch(/Prepared 300 characters of the file/)
    expect(entry.outcome).toMatch(/VS Code bridge/)
    expect(JSON.stringify(log())).not.toContain('export default function App')
    expect(history()[0]).toMatchObject({
      mode: 'review', reference: 'selection', request: 'review my selection', editor: 'VS Code', path: 'src/App.tsx',
      source: 'bridge', scope: 'file', outcome: 'prepared', chars: 300, truncated: false,
    })
    expect(history()[0].preview).toBe('export default function App() {}')
  })

  it('keeps only a short preview of a long read', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply({ text: 'line\n'.repeat(2000), chars: 10_000 }) })
    await editorForRequest('explain this')
    expect(history()[0]).toMatchObject({ truncated: true, chars: 10_000 })
    expect(history()[0].preview).toHaveLength(200)
  })

  it('names the lines of a selection in the audit entry', async () => {
    codeBridgeRequest.mockResolvedValue({ ok: true, text: bridgeReply({ scope: 'selection', startLine: 4, endLine: 9 }) })
    await editorForRequest('explain this')
    expect(log()[0].target).toBe('VS Code, src/App.tsx (selection, lines 4–9)')
    expect(editorTarget({ path: 'a.ts', scope: 'selection', startLine: 7, endLine: 7 })).toBe('a.ts (selection, line 7)')
    expect(editorTarget({ path: '', scope: 'file', startLine: null, endLine: null })).toBe('untitled file')
  })
})

describe('one caller, one bridge command', () => {
  const walk = (dir: string, found: string[] = []): string[] => {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === 'dist-electron' || name.startsWith('.')) continue
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) walk(full, found)
      else if (/\.(?:ts|tsx)$/.test(name) && !/\.test\.(?:ts|tsx)$/.test(name)) found.push(full)
    }
    return found
  }
  const desktopRoot = path.join(__dirname, '..', '..', '..')
  const srcRoot = path.join(desktopRoot, 'src')
  const sources = walk(srcRoot).map((file) => ({ rel: path.relative(srcRoot, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }))
  const wake = sources.find((s) => s.rel === 'state/wakeStore.ts')!

  it('has exactly one turn that can ask for the editor', () => {
    const callers = sources.filter((s) => s.text.includes('editorForRequest(')).map((s) => s.rel)
    expect(callers).toEqual(['services/editorContext.ts', 'state/wakeStore.ts'])
    expect(wake.text.match(/editorForRequest\(/g)).toHaveLength(1)
    // Proactive nudges, reflection and remote paths must not sit near it.
    for (const untouched of ['services/proactive.ts', 'services/reflection.ts', 'services/screenContext.ts']) {
      expect(sources.find((s) => s.rel === untouched)!.text.includes('editorForRequest')).toBe(false)
    }
  })

  it('sends the editor text to the model only from that turn', () => {
    expect(wake.text).toContain('editorContext(editor),')
    const senders = sources.filter((s) => /editor:\s*editor \|\| undefined/.test(s.text)).map((s) => s.rel)
    expect(senders).toEqual(['services/assistantService.ts'])
  })
})
