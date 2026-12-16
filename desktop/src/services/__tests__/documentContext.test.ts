import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DOCUMENT_MAX_CHARS,
  DOCUMENT_PREVIEW_CHARS,
  documentPromptBlock,
  toDocumentContext,
  type DocumentReadError,
  type DocumentReadResult,
} from '../../../../shared/documentTypes'
import { ACTION_CONFIRM_TIMEOUT_MS, useActionConfirmStore } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'
import { useDocumentContextStore } from '../../state/documentContextStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'
import {
  DOCUMENT_ERROR_REPLY,
  documentContext,
  documentFollowUp,
  documentForRequest,
  documentIntent,
  documentNameIn,
  documentReply,
  readDocumentForTurn,
  resetDocumentFollowUp,
  wantsADocument,
} from '../documentContext'
import { runAction } from '../actions'

/**
 * Document reading, pinned where it matters.
 *
 * Three promises, in order of how badly they break trust if they go:
 *
 *   1. A file is read ONLY when the request names it AND the user approved
 *      THAT file — every time, even with "ask before acting" switched off.
 *      No name means no bridge call at all; the single-call-site tests make
 *      sure no code path can quietly add a read.
 *   2. What is prepared for the model is one capped chunk, and the chunk says
 *      which part of how many it is. "Keep reading" continues; nothing else does.
 *   3. A file that cannot be read is refused in one plain sentence per failure
 *      code, never a crash and never a confident summary of unseen text.
 *
 * Each read gets a canonical action-log entry without contents, linked to an
 * in-memory history entry with a short preview — the clipboard/editor trail.
 */

// The network is never reached from here, and must never be.
const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: apiMock }))

const documentRead = vi.fn()

function stubBridge(extra: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { senti: { documentRead, ...extra } })
}

const okResult: DocumentReadResult = {
  ok: true,
  name: 'report.pdf',
  kind: 'pdf',
  root: 'documents',
  relPath: 'report.pdf',
  bytes: 40_000,
  chars: 120,
  text: 'Quarterly report. Revenue grew twelve percent.',
  chunk: 1,
  chunks: 1,
  truncated: false,
}

const log = () => useActionLogStore.getState().entries
const history = () => useDocumentContextStore.getState().history
const confirmation = () => useActionConfirmStore.getState()

function settleDocumentPrompt(allow: boolean) {
  const { pending, approveCurrent, denyCurrent } = confirmation()
  expect(pending?.action).toBe('read_document')
  if (allow) approveCurrent(pending!.id)
  else denyCurrent(pending!.id)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  useSettingsStore.setState({ confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
  useActionLogStore.setState({ entries: [] })
  useDocumentContextStore.setState({ history: [] })
  resetDocumentFollowUp()
  documentRead.mockResolvedValue(okResult)
  stubBridge()
})

afterEach(() => {
  confirmation().resetConfirmations()
  useSettingsStore.setState({ confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
  resetDocumentFollowUp()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the gate — a file is read only when the request names it', () => {
  const NO_READ = [
    // ordinary questions and orders
    'what time is it',
    "what's the weather tomorrow",
    'open chrome',
    'take a screenshot',
    'can you hear me',
    // other surfaces own these, even when a file name is mentioned
    'read my clipboard',
    'what did I just copy',
    'explain this',
    'review this code',
    'read my active file',
    'what does this error mean',
    'remind me to read report.pdf in 20 minutes',
    'set a timer for 10 minutes',
    // acting ON a file is not reading it
    'open report.pdf',
    'delete report.pdf',
    'email report.pdf to bob',
    'rename notes.txt to notes-old.txt',
    'move budget.csv to the desktop',
    'print contract.pdf',
    'convert notes.md to a pdf',
    // opt-outs override the file name
    "don't read report.pdf",
    'do not summarize the contract.pdf',
    'explain this without reading report.pdf',
    // talking about files in general
    'what is a pdf',
    'how do I open a docx file',
    'I read the report yesterday',
    // nothing at all
    '',
    '   ',
  ]

  it.each(NO_READ)('never reads anything for %j', async (phrase) => {
    expect(documentIntent(phrase)).toBeNull()
    const use = await documentForRequest(phrase)

    expect(use).toEqual({ kind: 'none' })
    expect(documentRead).not.toHaveBeenCalled()
    expect(documentReply(use)).toBeNull()
    expect(documentContext(use)).toBeNull()
    expect(confirmation().pending).toBeNull()
    // and it leaves no trace at all — nothing to explain afterwards
    expect(log()).toEqual([])
    expect(history()).toEqual([])
    // no timer, no debounce, no polling: a read can never arrive later
    expect(vi.getTimerCount()).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  const WITH_NAME: [string, string][] = [
    ['summarize report.pdf', 'report.pdf'],
    ['summarize my quarterly report.pdf', 'quarterly report.pdf'],
    ['can you read the notes.txt please', 'notes.txt'],
    ['what does contract.pdf say', 'contract.pdf'],
    ['review src/main.ts', 'src/main.ts'],
    ['explain Documents/notes.md', 'Documents/notes.md'],
    ['please summarize the budget.csv', 'budget.csv'],
    ['read resume.docx', 'resume.docx'],
    ['go through meeting-notes.markdown', 'meeting-notes.markdown'],
    ['analyse server.log', 'server.log'],
  ]

  it.each(WITH_NAME)('reads %j exactly once, after approval of that file', async (phrase, target) => {
    expect(documentIntent(phrase)).toEqual({ target, chunk: 1 })
    const request = documentForRequest(phrase)
    // The prompt is up before anything is read.
    expect(confirmation().pending?.action).toBe('read_document')
    expect(documentRead).not.toHaveBeenCalled()
    settleDocumentPrompt(true)

    const use = await request
    expect(use.kind).toBe('prepared')
    expect(documentRead).toHaveBeenCalledTimes(1)
    expect(documentRead).toHaveBeenCalledWith({ target, chunk: 1 })
    expect(documentReply(use)).toBeNull()
    expect(documentContext(use)?.name).toBe('report.pdf')
    expect(vi.getTimerCount()).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('extracts the file name, not the whole utterance', () => {
    expect(documentNameIn('summarize my quarterly report.pdf')).toBe('quarterly report.pdf')
    expect(documentNameIn('read the file called notes.txt')).toBe('notes.txt')
    expect(documentNameIn('what is in Documents/tax/2025.csv')).toBe('Documents/tax/2025.csv')
    expect(documentNameIn('summarize this')).toBeNull()
    expect(documentNameIn('open chrome')).toBeNull()
  })

  it('asks which file when they said "this document" but never named one', async () => {
    for (const phrase of ['summarize this document', 'read this file', 'explain this pdf']) {
      expect(wantsADocument(phrase)).toBe(true)
      const use = await documentForRequest(phrase)
      expect(use).toEqual({ kind: 'needs-file' })
      expect(documentReply(use)).toBe(DOCUMENT_ERROR_REPLY.empty)
      expect(documentContext(use)).toBeNull()
    }
    expect(documentRead).not.toHaveBeenCalled()
    expect(confirmation().pending).toBeNull()
    expect(log()).toEqual([])
    expect(history()).toEqual([])
  })
})

describe('per-file consent — always, not inherited from a setting or a previous approval', () => {
  it.each([false, true])('prompts for every read (confirmActions=%s) and reads nothing on denial', async (confirmActions) => {
    useSettingsStore.setState({ confirmActions })
    const request = documentForRequest('summarize report.pdf')

    expect(confirmation().pending).toMatchObject({ action: 'read_document', label: 'Read a document', source: 'voice' })
    expect(confirmation().pending?.summary).toContain('report.pdf')
    expect(confirmation().pending?.summary).toContain(`up to ${DOCUMENT_MAX_CHARS} characters`)
    expect(documentRead).not.toHaveBeenCalled()
    expect(log()).toEqual([])
    expect(history()).toEqual([])

    settleDocumentPrompt(false)
    const use = await request
    expect(use.kind).toBe('declined')
    expect(documentRead).not.toHaveBeenCalled()
    expect(documentContext(use)).toBeNull()
    expect(documentReply(use)).toContain("I didn't read the file or send anything from it.")
    expect(apiMock).not.toHaveBeenCalled()
    expect(log()).toHaveLength(1)
    expect(log()[0]).toMatchObject({
      action: 'read_document',
      target: 'report.pdf',
      status: 'rejected',
      reason: 'user-cancelled',
    })
    expect(history()[0]).toMatchObject({ outcome: 'declined', preview: '' })

    // A second request asks again — approval is never standing.
    const again = documentForRequest('summarize report.pdf')
    expect(confirmation().pending?.action).toBe('read_document')
    settleDocumentPrompt(true)
    expect((await again).kind).toBe('prepared')
    expect(documentRead).toHaveBeenCalledTimes(1)
  })

  it('reads nothing when the permission is off, without even prompting', async () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, readDocuments: false } })
    const use = await documentForRequest('summarize report.pdf')

    expect(use.kind).toBe('declined')
    expect(confirmation().pending).toBeNull()
    expect(documentRead).not.toHaveBeenCalled()
    expect(documentReply(use)).toContain("I'm not allowed to read the contents of your files")
    expect(log()[0]).toMatchObject({ status: 'rejected', reason: 'permission-denied' })
  })

  it('does not honour an approval given after the permission was switched off', async () => {
    const request = documentForRequest('summarize report.pdf')
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, readDocuments: false } })
    settleDocumentPrompt(true)

    expect((await request).kind).toBe('declined')
    expect(documentRead).not.toHaveBeenCalled()
  })

  it('leaves the file unread if the prompt expires', async () => {
    const request = documentForRequest('summarize report.pdf')
    await vi.advanceTimersByTimeAsync(ACTION_CONFIRM_TIMEOUT_MS)

    expect((await request).kind).toBe('declined')
    expect(confirmation().pending).toBeNull()
    expect(documentRead).not.toHaveBeenCalled()
    expect(log()).toHaveLength(1)
    expect(log()[0].status).toBe('rejected')
  })

  it('dismisses a stopped turn’s prompt without reading the file', async () => {
    const controller = new AbortController()
    const request = documentForRequest('summarize report.pdf', controller.signal)
    const id = confirmation().pending!.id
    controller.abort()
    confirmation().approveCurrent(id)

    expect((await request).kind).toBe('declined')
    expect(documentRead).not.toHaveBeenCalled()
    expect(confirmation().pending).toBeNull()
  })

  it('discards a read that finished after the turn was stopped', async () => {
    let deliver: (value: DocumentReadResult) => void = () => {}
    documentRead.mockImplementation(() => new Promise<DocumentReadResult>((resolve) => { deliver = resolve }))
    const controller = new AbortController()
    const request = documentForRequest('summarize report.pdf', controller.signal)
    settleDocumentPrompt(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(documentRead).toHaveBeenCalledTimes(1)

    controller.abort()
    deliver(okResult)
    const use = await request
    expect(use.kind).toBe('declined')
    expect(documentContext(use)).toBeNull()
    expect(log()[log().length - 1].status).toBe('rejected')
  })

  it('refuses a remote command before any prompt or read', async () => {
    const text = await runAction({ name: 'read_document', args: { query: 'report.pdf' } }, 'remote')

    expect(text).toBe("I'm not allowed to run that private action from this request.")
    expect(confirmation().pending).toBeNull()
    expect(documentRead).not.toHaveBeenCalled()
    expect(log()[0]).toMatchObject({ action: 'read_document', status: 'rejected', reason: 'remote-restricted' })
  })

  it('asks the same per-file question for a dropped or picked file', async () => {
    const request = readDocumentForTurn({
      request: 'Read report.pdf',
      via: 'drop',
      droppedPath: 'C:\\Users\\me\\Documents\\report.pdf',
    })
    expect(confirmation().pending?.action).toBe('read_document')
    expect(confirmation().pending?.target).toBe('the file you chose')
    expect(documentRead).not.toHaveBeenCalled()
    settleDocumentPrompt(true)

    expect((await request).kind).toBe('prepared')
    expect(documentRead).toHaveBeenCalledWith({ droppedPath: 'C:\\Users\\me\\Documents\\report.pdf' })
    expect(history()[0].via).toBe('drop')
  })
})

describe('the audit trail — names and counts on disk, contents nowhere', () => {
  it('stores only canonical audit metadata on disk, keeping the preview in memory', async () => {
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { setItem })
    const contents = 'confidential revenue figures for private-ticket-508'
    documentRead.mockResolvedValue({ ...okResult, text: contents, chars: contents.length })
    const transcript = 'summarize report.pdf for private-ticket-508'

    const request = documentForRequest(transcript)
    expect(documentRead).not.toHaveBeenCalled()
    settleDocumentPrompt(true)
    expect(documentContext(await request)?.text).toBe(contents)
    expect(log()).toHaveLength(1)

    const { id, ts, status } = log()[0]
    expect(status).toBe('executed')
    expect(log()[0].target).toBe('report.pdf')
    expect(log()[0].outcome).toBe(`Asked for by voice. Prepared ${contents.length} characters of PDF for this request.`)
    expect(history()).toHaveLength(1)
    expect(history()[0]).toMatchObject({ id, ts, status, request: transcript, preview: contents, via: 'voice' })

    const denied = documentForRequest(transcript)
    settleDocumentPrompt(false)
    expect((await denied).kind).toBe('declined')
    expect(log()).toHaveLength(2)
    expect(setItem).toHaveBeenCalledTimes(2)
    const stored = JSON.stringify(log())
    expect(setItem).toHaveBeenLastCalledWith('senti:actionLog', stored)
    // Neither the request transcript nor the file contents reach the disk.
    expect(stored).not.toContain('private-ticket-508')
    expect(stored).not.toContain('confidential revenue figures')
  })

  it('caps the in-memory preview to one readable line', async () => {
    const long = 'First line of the report.\n' + 'detail '.repeat(2000)
    documentRead.mockResolvedValue({ ...okResult, text: long, chars: long.length })
    const request = documentForRequest('summarize report.pdf')
    settleDocumentPrompt(true)
    await request

    const shown = history()[0]
    expect(shown.preview.length).toBeLessThanOrEqual(DOCUMENT_PREVIEW_CHARS)
    expect(shown.preview).not.toContain('\n')
    expect(shown.preview).toContain('First line of the report.')
  })
})

describe('chunking — one part per answer, and the model is told which', () => {
  const part = (chunk: number): DocumentReadResult => ({
    ...okResult,
    chars: 24_000,
    text: `Part ${chunk} of the report.\n` + 'line of text\n'.repeat(600),
    chunk,
    chunks: 3,
    truncated: true,
  })

  it('sends one capped part and says what was not sent', async () => {
    documentRead.mockResolvedValue(part(1))
    const request = documentForRequest('summarize report.pdf')
    settleDocumentPrompt(true)
    const use = await request

    const ctx = documentContext(use)!
    expect(ctx.text.length).toBeLessThanOrEqual(DOCUMENT_MAX_CHARS)
    expect(ctx.chars).toBe(24_000)
    expect(ctx.truncated).toBe(true)
    const block = documentPromptBlock(ctx)
    expect(block).toContain('part 1 of 3')
    expect(block).toContain('never assume what it said')
    expect(log()[0].outcome).toContain('Prepared part 1 of 3')
    expect(history()[0]).toMatchObject({ chunk: 1, chunks: 3, truncated: true })
  })

  it.each(['keep reading', 'continue reading', 'next part', 'read the next chunk', 'more of it'])(
   ('continues with %j — the next part of the same file, after a fresh approval'), async (phrase) => {
      documentRead.mockResolvedValue(part(1))
      const first = documentForRequest('summarize report.pdf')
      settleDocumentPrompt(true)
      await first

      documentRead.mockResolvedValue(part(2))
      const next = documentForRequest(phrase)
      expect(confirmation().pending?.action).toBe('read_document')
      settleDocumentPrompt(true)
      const use = await next
      expect(use.kind).toBe('prepared')
      expect(documentRead).toHaveBeenLastCalledWith({ target: 'report.pdf', chunk: 2 })
      expect(documentContext(use)?.chunk).toBe(2)
    })

  it('does not continue when nothing was chunked, or the last part was already read', async () => {
    // Nothing read yet.
    expect(documentFollowUp('keep reading')).toBeNull()
    expect((await documentForRequest('keep reading')).kind).toBe('none')

    // A whole-file read is not continuable.
    const whole = documentForRequest('summarize report.pdf')
    settleDocumentPrompt(true)
    await whole
    expect(documentFollowUp('keep reading')).toBeNull()

    // The final part ends the continuation.
    documentRead.mockResolvedValue(part(3))
    const last = documentForRequest('summarize report.pdf')
    settleDocumentPrompt(true)
    await last
    expect(documentFollowUp('keep reading')).toBeNull()

    resetDocumentFollowUp()
    expect(documentFollowUp('next part')).toBeNull()
  })

  it('re-caps even if main hands over more than it promises', () => {
    const huge = 'x'.repeat(DOCUMENT_MAX_CHARS + 5000)
    const ctx = toDocumentContext({ ...okResult, text: huge, chars: huge.length, truncated: false })!
    expect(ctx.text).toHaveLength(DOCUMENT_MAX_CHARS)
    expect(ctx.chars).toBe(huge.length)
    expect(ctx.truncated).toBe(true)
    expect(documentPromptBlock(ctx)).toContain('never assume what it said')
    expect(toDocumentContext({ ...okResult, text: '   ' })).toBeNull()
    expect(toDocumentContext(null)).toBeNull()
  })
})

describe('a file that cannot be read is refused in words, never guessed at', () => {
  const ERRORS = Object.keys(DOCUMENT_ERROR_REPLY) as DocumentReadError[]

  it('has one distinct, plain sentence per failure code', () => {
    expect(ERRORS.length).toBe(13)
    expect(new Set(Object.values(DOCUMENT_ERROR_REPLY)).size).toBe(ERRORS.length)
    for (const sentence of Object.values(DOCUMENT_ERROR_REPLY)) {
      expect(sentence).not.toMatch(/Error|stack|at \w+ \(/)
    }
  })

  it.each(ERRORS)('for %s says so, sends nothing, and logs the failure', async (error) => {
    documentRead.mockResolvedValue({ ok: false, error, name: 'report.pdf' })
    const request = documentForRequest('summarize report.pdf')
    settleDocumentPrompt(true)
    const use = await request

    expect(use).toEqual({ kind: 'unavailable', error, name: 'report.pdf' })
    expect(documentContext(use)).toBeNull()
    expect(documentReply(use)).toBe(
      error === 'not-found'
        ? 'I couldn\'t find "report.pdf" in your folders. Check the name and ask again.'
        : DOCUMENT_ERROR_REPLY[error]
    )
    expect(apiMock).not.toHaveBeenCalled()
    expect(log()[0]).toMatchObject({ action: 'read_document', status: 'failed' })
    expect(log()[0].outcome).toContain('Nothing was sent.')
    expect(history()[0]).toMatchObject({ outcome: 'failed', preview: '' })
  })

  it('never crashes when the bridge is missing, breaks, or answers nonsense', async () => {
    vi.stubGlobal('window', {})
    const missing = readDocumentForTurn({ request: 'Read report.pdf', via: 'voice', target: 'report.pdf' })
    settleDocumentPrompt(true)
    expect(documentReply(await missing)).toBe(DOCUMENT_ERROR_REPLY.unreadable)

    stubBridge()
    documentRead.mockRejectedValueOnce(new Error('EBUSY'))
    const broken = readDocumentForTurn({ request: 'Read report.pdf', via: 'voice', target: 'report.pdf' })
    settleDocumentPrompt(true)
    expect(documentReply(await broken)).toBe(DOCUMENT_ERROR_REPLY.unreadable)

    documentRead.mockResolvedValueOnce('not an object')
    const nonsense = readDocumentForTurn({ request: 'Read report.pdf', via: 'voice', target: 'report.pdf' })
    settleDocumentPrompt(true)
    expect(documentReply(await nonsense)).toBe(DOCUMENT_ERROR_REPLY.unreadable)
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('one caller, and it is the turn itself', () => {
  const walk = (dir: string, found: string[] = []): string[] => {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === 'dist-electron' || name.startsWith('.')) continue
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) walk(full, found)
      // Tests can name anything they like; only production code is a path.
      else if (/\.(?:ts|tsx)$/.test(name) && !/\.test\.(?:ts|tsx)$/.test(name)) found.push(full)
    }
    return found
  }
  const desktopRoot = path.join(__dirname, '..', '..', '..')
  const srcRoot = path.join(desktopRoot, 'src')
  const sources = walk(srcRoot).map((file) => ({
    rel: path.relative(srcRoot, file).split(path.sep).join('/'),
    text: fs.readFileSync(file, 'utf8'),
  }))

  it('has exactly one place that can ask main to read a document', () => {
    const readers = sources.filter((s) => /senti\??\.documentRead/.test(s.text)).map((s) => s.rel)
    expect(readers).toEqual(['services/documentContext.ts'])
  })

  it('has exactly one turn that matches documents by name', () => {
    const callers = sources.filter((s) => s.text.includes('documentForRequest(')).map((s) => s.rel)
    expect(callers).toEqual(['services/documentContext.ts', 'state/wakeStore.ts'])
    const wake = sources.find((s) => s.rel === 'state/wakeStore.ts')!
    expect(wake.text.match(/documentForRequest\(/g)).toHaveLength(1)
    // Proactive nudges and reflection must not sit near it.
    for (const untouched of ['services/proactive.ts', 'services/reflection.ts']) {
      expect(sources.find((s) => s.rel === untouched)!.text.includes('documentForRequest')).toBe(false)
      expect(sources.find((s) => s.rel === untouched)!.text.includes('readDocumentForTurn')).toBe(false)
    }
  })

  it('routes every read through the same consented call', () => {
    const callers = sources.filter((s) => s.text.includes('readDocumentForTurn(')).map((s) => s.rel).sort()
    // The service itself, the voice turn, the action fallback, and the panel.
    expect(callers).toEqual([
      'components/common/DocumentReaderPanel.tsx',
      'services/actions.ts',
      'services/documentContext.ts',
      'state/wakeStore.ts',
    ])
  })

  it('reaches main over channels nothing else can call', () => {
    const electron = walk(path.join(desktopRoot, 'electron'))
      .map((file) => ({ rel: path.relative(desktopRoot, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }))
    for (const channel of ['senti:document-read', 'senti:document-pick']) {
      const users = electron.filter((s) => s.text.includes(channel)).map((s) => s.rel).sort()
      expect(users).toEqual(['electron/main.ts', 'electron/preload.ts'])
    }
  })
})

describe('handing it to the model', () => {
  beforeEach(() => {
    apiMock.mockResolvedValue({ ok: true, status: 200, data: { reply: 'Revenue grew twelve percent.' } })
  })

  it('sends the capped chunk as its own field, and nothing when there was none', async () => {
    const { askSenti } = await import('../assistantService')
    const turns = [{ role: 'user' as const, content: 'summarize this document' }]
    const ctx = toDocumentContext(okResult)!

    const first = await askSenti(turns, 'en-US', null, undefined, false, undefined, null, null, undefined, ctx)
    expect(first.text).toBe('Revenue grew twelve percent.')
    expect(apiMock.mock.calls[0][1].body.document).toEqual(ctx)
    expect(apiMock.mock.calls[0][1].body.clipboard).toBeUndefined()

    await askSenti(turns, 'en-US', null, undefined, false, undefined, null, null, undefined, null)
    expect(apiMock.mock.calls[1][1].body.document).toBeUndefined()
    expect(apiMock).toHaveBeenCalledTimes(2)
  })
})