import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from '../../dashboard/app/api/device/chat/route'
import { DOCUMENT_MAX_CHARS } from '../../shared/documentTypes'

/**
 * The server half of document reading: the real chat route, with only its I/O
 * replaced. Three promises:
 *
 *   1. What a client says it read is capped AGAIN here — a client that claims
 *      "the whole file" about 100k characters cannot change what reaches the
 *      model, and the prompt says which part of how many it is.
 *   2. A reply that can quote the document is never handed to a second service
 *      to voice, on any path.
 *   3. The read_document tool call is forwarded with only bounded, understood
 *      arguments — the desktop still owns consent and the read itself.
 */
const { model, speech, web } = vi.hoisted(() => ({ model: vi.fn(), speech: vi.fn(), web: vi.fn() }))
vi.mock('next/server', () => ({ NextResponse: Response }))
vi.mock('@/lib/deviceAuth', () => ({ authenticateDevice: async () => ({ ok: true, device: { id: 'pc', userId: 'u' } }), NO_STORE: {} }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: async () => null }, device: { findMany: async () => [] } } }))
vi.mock('@/lib/llm', () => ({ llmChatRich: model }))
vi.mock('@/lib/tts', () => ({ generateSpeech: speech }))
vi.mock('@/lib/websearch', () => ({ webSearchEnabled: true, answerFromWeb: web }))
vi.mock('@/lib/vision', () => ({ describeImage: vi.fn(), describeScreenContext: vi.fn() }))
vi.mock('@/lib/ratelimit', () => ({ rateLimit: () => ({ ok: true }) }))
vi.mock('@/lib/editorChatTools', () => import('../../dashboard/lib/editorChatTools'))
vi.mock('@/lib/http', () => import('../../dashboard/lib/http'))
vi.mock('@/lib/deadline', () => import('../../dashboard/lib/deadline'))

const docText = 'The lease ends on 30 June 2027. The deposit is 1200 pounds.'
const document = {
  name: 'lease.pdf',
  kind: 'pdf',
  root: 'documents',
  relPath: 'lease.pdf',
  bytes: 90_000,
  chars: docText.length,
  text: docText,
  chunk: 1,
  chunks: 1,
  truncated: false,
}

async function chat(content = 'summarize my lease', context?: Record<string, unknown>) {
  const res = await POST(new Request('http://localhost/api/device/chat', {
    method: 'POST', body: JSON.stringify({ ...context, messages: [{ role: 'user', content }] }),
  }))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  vi.clearAllMocks()
  speech.mockResolvedValue('data:audio/mpeg;base64,AAAA')
  model.mockResolvedValue({ text: 'The lease ends in June 2027.', toolCall: null })
})

it('puts the approved document in the prompt, with room to answer from it', async () => {
  const { status } = await chat('summarize lease.pdf', { document })
  expect(status).toBe(200)

  const system = model.mock.lastCall?.[0].system as string
  expect(system).toContain('THE DOCUMENT THE USER ASKED YOU TO READ')
  expect(system).toContain(docText)
  expect(system).toContain('"lease.pdf"')
  expect(system).toContain('the whole file')
  expect(system).toContain('Answer from this text only')
  // A summary needs more room than a one-liner.
  expect(model.mock.lastCall?.[0].maxTokens).toBe(900)
})

it('says which part of how many when the document came in chunks', async () => {
  await chat('summarize lease.pdf', { document: { ...document, chars: 24_000, chunk: 2, chunks: 3, truncated: true } })

  const system = model.mock.lastCall?.[0].system as string
  expect(system).toContain('part 2 of 3')
  expect(system).toContain('never assume what it said')
})

it('re-caps a client that hands over more than the cap and calls it whole', async () => {
  const huge = docText + 'x'.repeat(DOCUMENT_MAX_CHARS + 20_000)
  await chat('summarize lease.pdf', { document: { ...document, text: huge, chars: huge.length, truncated: false } })

  const system = model.mock.lastCall?.[0].system as string
  expect(system).toContain('never assume what it said')
  // The body after the notice line is capped, whatever the client claimed.
  const body = system.slice(system.indexOf('[The user'))
  const textPart = body.slice(body.indexOf('\n') + 1, body.indexOf('\nAnswer from this text only'))
  expect(textPart.length).toBeLessThanOrEqual(DOCUMENT_MAX_CHARS)
})

it('ignores a document payload with no usable text', async () => {
  await chat('hello', { document: { ...document, text: '   ' } })
  const system = model.mock.lastCall?.[0].system as string
  expect(system).not.toContain('THE DOCUMENT')
  expect(model.mock.lastCall?.[0].maxTokens).toBe(400)
})

it('does not synthesize a reply that can quote the document', async () => {
  model.mockResolvedValue({ text: docText, toolCall: null })
  const { body } = await chat('what does my lease say', { document })

  expect(body).toMatchObject({ reply: docText, audio: null })
  expect(speech).not.toHaveBeenCalled()
})

it('keeps the rescue answer grounded in the document too', async () => {
  // Every tool-augmented attempt comes back empty; the tool-less rescue must
  // still see the document, not answer blind.
  model.mockResolvedValue({ text: '', toolCall: null })
  await chat('summarize lease.pdf', { document })

  const rescue = model.mock.lastCall?.[0]
  expect(rescue.system).toContain(docText)
  expect(rescue.tools).toBeUndefined()
})

it('forwards read_document with only bounded, understood arguments', async () => {
  model.mockResolvedValue({
    text: '',
    toolCall: {
      name: 'read_document',
      args: { query: 'lease.pdf', root: 'documents', path: 'legal/lease.pdf', chunk: 2, unexpected: 'dropped' },
    },
  })

  const { status, body } = await chat('what does my lease say')
  expect(status).toBe(200)
  expect(body.reply).toBe('Let me read lease.pdf.')
  expect(body.action).toEqual({
    name: 'read_document',
    args: { query: 'lease.pdf', root: 'documents', path: 'legal/lease.pdf', chunk: 2 },
  })
})

it('normalizes the chunk argument instead of trusting it', async () => {
  for (const [chunk, expected] of [[2.9, 2], [0, 1], [-4, 1], ['2', undefined]] as const) {
    model.mockResolvedValue({ text: '', toolCall: { name: 'read_document', args: { query: 'lease.pdf', chunk } } })
    const { body } = await chat('keep reading')
    if (expected === undefined) expect(body.action.args).not.toHaveProperty('chunk')
    else expect(body.action.args.chunk).toBe(expected)
  }
})

it('caps over-long names and paths from the model', async () => {
  model.mockResolvedValue({
    text: '',
    toolCall: { name: 'read_document', args: { query: 'q'.repeat(500), path: 'p'.repeat(900) } },
  })
  const { body } = await chat('read that file')
  expect((body.action.args.query as string).length).toBeLessThanOrEqual(80)
  expect((body.action.args.path as string).length).toBeLessThanOrEqual(260)
})