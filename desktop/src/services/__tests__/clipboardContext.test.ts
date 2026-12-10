import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLIPBOARD_MAX_CHARS,
  CLIPBOARD_PREVIEW_CHARS,
  clipboardPromptBlock,
  toClipboardContext,
} from '../../../../shared/clipboardTypes'
import { useActionLogStore } from '../../state/actionLogStore'
import { useClipboardContextStore } from '../../state/clipboardContextStore'
import {
  clipboardContext,
  clipboardForRequest,
  clipboardReference,
  clipboardReply,
  EMPTY_CLIPBOARD_REPLY,
} from '../clipboardContext'

/**
 * Clipboard-aware context, pinned where it matters.
 *
 * Three promises, in order of how badly they break trust if they go:
 *
 *   1. The clipboard is read ONLY when the request itself references it. No
 *      reference means no bridge call at all — not a slow one, not a cached
 *      one, not one on a timer. The single-call-site test makes sure no new
 *      code path can quietly add a read.
 *   2. What is sent is capped, and the cap says so.
 *   3. Anything that is not text is refused in words rather than sent.
 *
 * Everything read is recorded visibly: an action-log entry (counts and
 * outcomes, never content) plus a history entry holding exactly what went to
 * the model, in memory only.
 */

// The network is never reached from here, and must never be.
const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: apiMock }))

const clipboardInspect = vi.fn()

function stubBridge(extra: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { senti: { clipboardInspect, ...extra } })
}

const log = () => useActionLogStore.getState().entries
const history = () => useClipboardContextStore.getState().history

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  useActionLogStore.setState({ entries: [] })
  useClipboardContextStore.setState({ history: [] })
  clipboardInspect.mockResolvedValue({ kind: 'text', text: 'hello world' })
  stubBridge()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the gate — the clipboard is read only when the request references it', () => {
  const NO_REFERENCE = [
    // ordinary questions and orders
    'what time is it',
    "what's the weather tomorrow",
    'open chrome',
    'take a screenshot',
    'remind me to call Sam in 20 minutes',
    'set a timer for 10 minutes',
    'read my active file',
    'can you hear me',
    'what did I say yesterday',
    'explain the traceback in the log',
    'how do I fix an index error',
    // talking about copying, without asking what was copied
    'I copied the file yesterday',
    'what should I copy next',
    'how do I copy files in windows',
    'what is the best way to paste',
    'paste it into the document',
    // pointing at something on screen or on disk, not at a copy
    'summarise this document',
    'what is this file',
    'close that window',
    'delete this',
    'turn that off',
    'send this to bob',
    // clipboard talk that is about settings, not contents
    'sync my clipboard',
    'how do I turn on clipboard sync',
    'is clipboard sharing on',
    'can you turn off clipboard permissions',
    // nothing at all
    '',
    '   ',
  ]

  it.each(NO_REFERENCE)('never reads it for %j', async (phrase) => {
    const use = await clipboardForRequest(phrase)

    expect(use).toEqual({ kind: 'none' })
    expect(clipboardInspect).not.toHaveBeenCalled()
    expect(clipboardReply(use)).toBeNull()
    expect(clipboardContext(use)).toBeNull()
    // and it leaves no trace at all — nothing to explain afterwards
    expect(log()).toEqual([])
    expect(history()).toEqual([])
    // no timer, no debounce, no polling: a read can never arrive later
    expect(vi.getTimerCount()).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  const WITH_REFERENCE: [string, string][] = [
    ['what is in my clipboard', 'clipboard'],
    ['read my clipboard', 'clipboard'],
    ['what does the clipboard say', 'clipboard'],
    ['what did I just copy', 'copy'],
    ['what I just copied', 'copy'],
    ['what did you paste', 'copy'],
    ['the error I copied', 'copy'],
    ['that link I just copied', 'copy'],
    ['something I copied', 'copy'],
    ['the code we pasted', 'copy'],
    ['explain this', 'this'],
    ['what does this mean', 'this'],
    ['why is this failing', 'this'],
    ["what's that", 'this'],
    ['can you explain this error', 'this'],
    ['fix this', 'this'],
    ['this is not working', 'this'],
    ['how do I fix this', 'this'],
    ['look at this stack trace', 'this'],
  ]

  it.each(WITH_REFERENCE)('reads exactly once for %j', async (phrase, reference) => {
    const use = await clipboardForRequest(phrase)
    expect(use).toMatchObject({ kind: 'text', reference, text: 'hello world' })
    expect(clipboardInspect).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('names what pointed at the clipboard, purely as text', () => {
    expect(clipboardReference('what did I just copy')).toBe('copy')
    expect(clipboardReference('Read my clipboard please!')).toBe('clipboard')
    expect(clipboardReference('why is this broken')).toBe('this')
    expect(clipboardReference('delete this')).toBeNull()
    expect(clipboardReference('open chrome')).toBeNull()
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

  it('has exactly one place that can ask the OS for the clipboard', () => {
    // Matches the call through the bridge, not the type or the preload entry.
    const readers = sources.filter((s) => /senti\??\.clipboardInspect/.test(s.text)).map((s) => s.rel)
    expect(readers).toEqual(['services/clipboardContext.ts'])
  })

  it('has exactly one turn that can reach that place', () => {
    const callers = sources.filter((s) => s.text.includes('clipboardForRequest(')).map((s) => s.rel)
    // The service defines it; wakeStore.handleTurn is the only caller.
    expect(callers).toEqual(['services/clipboardContext.ts', 'state/wakeStore.ts'])
    const wake = sources.find((s) => s.rel === 'state/wakeStore.ts')!
    expect(wake.text.match(/clipboardForRequest\(/g)).toHaveLength(1)
    // Proactive nudges, reflection and remote paths must not sit near it.
    for (const untouched of ['services/proactive.ts', 'services/reflection.ts', 'services/clipboardSync.ts']) {
      expect(sources.find((s) => s.rel === untouched)!.text.includes('clipboardForRequest')).toBe(false)
    }
  })

  it('reaches the OS over a channel nothing else can call', () => {
    const channelUsers = walk(path.join(desktopRoot, 'electron'))
      .map((file) => ({ rel: path.relative(desktopRoot, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }))
      .filter((s) => s.text.includes('senti:clipboard-inspect'))
      .map((s) => s.rel)
    expect(channelUsers.sort()).toEqual(['electron/main.ts', 'electron/preload.ts'])
  })
})

describe('oversized clipboard content', () => {
  const huge =
    'TypeError: cannot read properties of undefined\n    at handler (server.js:88:11)\n'.repeat(4000) +
    'TAIL-BEYOND-THE-CAP'

  beforeEach(() => {
    clipboardInspect.mockResolvedValue({ kind: 'text', text: huge })
  })

  it('is cut to the cap and says so, in what is sent', async () => {
    const use = await clipboardForRequest('what did I just copy')
    expect(use.kind).toBe('text')
    if (use.kind !== 'text') return

    expect(use.chars).toBe(huge.length)
    expect(use.truncated).toBe(true)
    expect(use.text).toHaveLength(CLIPBOARD_MAX_CHARS)
    // The part beyond the cap never leaves this machine.
    expect(use.text).not.toContain('TAIL-BEYOND-THE-CAP')

    const ctx = clipboardContext(use)!
    const block = clipboardPromptBlock(ctx)
    // The notice is part of the block: the model is told it is seeing a head.
    expect(block).toContain(`first ${CLIPBOARD_MAX_CHARS} of ${huge.length} characters`)
    expect(block).toContain('never assume what it said')
    // ...and the body itself is still capped after the notice.
    expect(block.split('\n').slice(1).join('\n')).toHaveLength(CLIPBOARD_MAX_CHARS)
  })

  it('says it was cut in the visible record, without storing the content', async () => {
    await clipboardForRequest('what is in my clipboard')

    const entry = log()[0]
    expect(entry).toMatchObject({ action: 'use_clipboard', label: 'Use clipboard', status: 'executed' })
    expect(entry.target).toBe(`${huge.length} characters of text`)
    expect(entry.outcome).toBe(
      `Used the first ${CLIPBOARD_MAX_CHARS} of ${huge.length} characters of clipboard text as context for this answer.`
    )
    // The action log holds counts and outcomes — never the copied content itself.
    expect(JSON.stringify(entry)).not.toContain('TypeError')

    // The history is where the content is shown back, capped to one readable line.
    const shown = history()[0]
    expect(shown).toMatchObject({ chars: huge.length, truncated: true, outcome: 'used' })
    expect(shown.preview.length).toBeLessThanOrEqual(CLIPBOARD_PREVIEW_CHARS)
    expect(shown.preview).not.toContain('\n')
    expect(shown.preview).toContain('TypeError: cannot read properties of undefined')
  })

  it('keeps the cap even if a client hands over more than it promises', () => {
    const ctx = toClipboardContext({ text: huge, chars: huge.length, truncated: false })!
    expect(ctx.text).toHaveLength(CLIPBOARD_MAX_CHARS)
    expect(ctx.chars).toBe(huge.length)
    expect(ctx.truncated).toBe(true)
    expect(clipboardPromptBlock(ctx)).toContain('first 4000')
    // A client that says "not truncated" about 100k characters cannot change that.
    expect(toClipboardContext({ text: 'x'.repeat(10), chars: 5, truncated: false })!.truncated).toBe(false)
    expect(toClipboardContext({ text: '', chars: 0 })).toBeNull()
    expect(toClipboardContext(null)).toBeNull()
  })

  it('leaves a short clipboard alone', async () => {
    clipboardInspect.mockResolvedValue({ kind: 'text', text: 'https://example.com/x' })
    const use = await clipboardForRequest('what did I copy')
    expect(use).toMatchObject({ kind: 'text', text: 'https://example.com/x', truncated: false, chars: 21 })
    if (use.kind !== 'text') return
    expect(clipboardPromptBlock(clipboardContext(use)!)).toContain('[The user\'s clipboard — 21 characters]')
    expect(log()[0].outcome).toBe('Used 21 characters of clipboard text as context for this answer.')
  })
})

describe('non-text and unreadable clipboards', () => {
  const CASES: [unknown, string, string][] = [
    [
      { kind: 'image' },
      "I can't read that from the clipboard yet — I can only use text you've copied, not images.",
      'An image was on the clipboard. I said I cannot read that yet; nothing was sent.',
    ],
    [
      { kind: 'file' },
      "I can't read a file from the clipboard yet — copy its text and ask me again.",
      'A file was on the clipboard. I said I cannot read that yet; nothing was sent.',
    ],
    [
      { kind: 'other' },
      "I can't read what's on the clipboard right now — it isn't text.",
      'The clipboard held something that is not text. Nothing was sent.',
    ],
    [
      { kind: 'unavailable' },
      "I couldn't read your clipboard just now.",
      'The clipboard could not be read. Nothing was sent.',
    ],
  ]

  it.each(CASES)('for %o it says so in words and sends nothing', async (snapshot, reply, outcome) => {
    clipboardInspect.mockResolvedValue(snapshot)

    const use = await clipboardForRequest('what is in my clipboard')
    expect(use).toMatchObject({ kind: (snapshot as { kind: string }).kind, reference: 'clipboard' })
    // Nothing is handed to the model to make sense of.
    expect(clipboardContext(use)).toBeNull()
    expect(clipboardReply(use)).toBe(reply)

    const entry = log()[0]
    expect(entry.status).toBe('failed')
    expect(entry.outcome).toBe(outcome)
    expect(entry.target).toMatch(/\(not read\)$/)
    expect(history()[0].outcome).toBe((snapshot as { kind: string }).kind)
    expect(history()[0].preview).toBe('')
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('answers the same way whatever was behind the request', async () => {
    clipboardInspect.mockResolvedValue({ kind: 'image' })
    for (const phrase of ['what is in my clipboard', 'what did I just copy', 'explain this']) {
      expect(clipboardReply(await clipboardForRequest(phrase))).toMatch(/can't read that from the clipboard yet/)
    }
    expect(clipboardInspect).toHaveBeenCalledTimes(3)
  })

  it('never crashes when the bridge is missing or breaks', async () => {
    vi.stubGlobal('window', {})
    expect(clipboardReply(await clipboardForRequest('read my clipboard'))).toBe(
      "I couldn't read your clipboard just now."
    )

    stubBridge()
    clipboardInspect.mockRejectedValueOnce(new Error('clipboard busy'))
    expect(clipboardReply(await clipboardForRequest('read my clipboard'))).toBe(
      "I couldn't read your clipboard just now."
    )
    // A malformed answer is treated the same way, never trusted as text.
    stubBridge()
    clipboardInspect.mockResolvedValueOnce('not an object')
    expect(clipboardReply(await clipboardForRequest('read my clipboard'))).toBe(
      "I couldn't read your clipboard just now."
    )
  })
})

describe('an empty clipboard', () => {
  beforeEach(() => clipboardInspect.mockResolvedValue({ kind: 'empty' }))

  it('says so when the clipboard itself was asked about', async () => {
    for (const phrase of ['what is in my clipboard', 'what did I just copy']) {
      const use = await clipboardForRequest(phrase)
      expect(clipboardReply(use)).toBe(EMPTY_CLIPBOARD_REPLY)
      expect(clipboardContext(use)).toBeNull()
    }
    expect(log()[0].outcome).toBe('Read the clipboard for this answer — it was empty, so nothing was used.')
    expect(history()[0].outcome).toBe('empty')
  })

  it('falls through to the model for a bare "this", rather than arguing about an empty clipboard', async () => {
    const use = await clipboardForRequest('what does this mean')
    expect(clipboardReply(use)).toBeNull()
    expect(clipboardContext(use)).toBeNull()
    // It was still read, and still shown to have been read.
    expect(clipboardInspect).toHaveBeenCalledTimes(1)
    expect(log()).toHaveLength(1)
  })
})

describe('handing it to the model', () => {
  beforeEach(() => {
    apiMock.mockResolvedValue({ ok: true, status: 200, data: { reply: 'It is a KeyError.' } })
  })

  it('sends the capped text as its own field, and nothing when there was none', async () => {
    const { askSenti } = await import('../assistantService')
    const turns = [{ role: 'user' as const, content: 'what does this say' }]
    const ctx = { text: 'const x = 1', chars: 11, truncated: false }

    const first = await askSenti(turns, 'en-US', null, undefined, false, undefined, ctx)
    expect(first.text).toBe('It is a KeyError.')
    expect(apiMock.mock.calls[0][1].body.clipboard).toEqual(ctx)
    expect(apiMock.mock.calls[0][1].body.screenContext).toBeUndefined()

    await askSenti(turns, 'en-US', null, undefined, false, undefined, null)
    expect(apiMock.mock.calls[1][1].body.clipboard).toBeUndefined()
    expect(apiMock).toHaveBeenCalledTimes(2)
  })
})