import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from '../../dashboard/app/api/device/chat/route'
import { EDITOR_CODE_MAX_CHARS } from '../../shared/editorContextTypes'

/**
 * The server half of "explain/review this": the desktop reads the editor and
 * sends what it read; here it is re-capped and turned into prompt context. A
 * reply that can quote that code must never be handed to a second service to
 * voice, and a payload that carries no usable code or structure must not reach
 * the prompt at all.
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

const CODE = 'export function run(input) {\n  return input.trim()\n}\n'
const SECRET_BODY = 'const apiKey = "PRIVATE_FIXTURE"'

async function chat(editor: unknown, content = 'what does this do') {
  const res = await POST(new Request('http://localhost/api/device/chat', {
    method: 'POST',
    body: JSON.stringify({ codeBridgeVersion: 1, messages: [{ role: 'user', content }], editor }),
  }))
  return { status: res.status, body: await res.json() }
}

const prompt = () => model.mock.calls[0][0].system as string

beforeEach(() => {
  vi.clearAllMocks()
  speech.mockResolvedValue('data:audio/mpeg;base64,AAAA')
  model.mockResolvedValue({ text: 'It trims the input and returns it.', toolCall: null })
})

it('grounds the answer in the code the desktop actually read, text-only', async () => {
  const { status, body } = await chat({
    v: 1,
    scope: 'selection',
    path: 'src/app.ts',
    languageId: 'typescript',
    startLine: 4,
    endLine: 6,
    lines: 3,
    chars: CODE.length,
    code: CODE,
  })

  expect(status).toBe(200)
  expect(prompt()).toContain('REAL CODE FROM THE USER\'S VS CODE EDITOR')
  expect(prompt()).toContain("the user's selection in src/app.ts, lines 4–6")
  expect(prompt()).toContain(CODE)
  expect(prompt()).toContain('Never guess at code you were not shown')
  expect(body.reply).toBe('It trims the input and returns it.')
  // A reply that can quote their code is never handed to cloud speech.
  expect(body.audio).toBeNull()
  expect(speech).not.toHaveBeenCalled()
})

it('re-applies the cap: an over-cap payload contributes structure, never a slice of code', async () => {
  const oversized = `${CODE}${SECRET_BODY}\n${'x'.repeat(EDITOR_CODE_MAX_CHARS)}`
  expect(oversized.length).toBeGreaterThan(EDITOR_CODE_MAX_CHARS)

  const { body } = await chat({
    v: 1,
    scope: 'file',
    path: 'src/big.ts',
    startLine: 1,
    endLine: 900,
    lines: 900,
    chars: oversized.length,
    code: oversized,
    outline: '1: export function run(input) {',
  })

  expect(prompt()).toContain('STRUCTURE')
  expect(prompt()).toContain('1: export function run(input) {')
  expect(prompt()).not.toContain(SECRET_BODY)
  expect(prompt()).not.toContain(oversized.slice(0, 400))
  expect(prompt()).not.toContain('x'.repeat(200))
  expect(body.audio).toBeNull()
})

it('adds nothing to the prompt when a payload carries neither usable code nor structure', async () => {
  const { status, body } = await chat({
    v: 1,
    scope: 'file',
    path: 'src/big.ts',
    startLine: 1,
    endLine: 900,
    lines: 900,
    chars: 90_000,
    code: 'y'.repeat(EDITOR_CODE_MAX_CHARS + 10),
  })

  expect(status).toBe(200)
  expect(prompt()).not.toContain('VS CODE EDITOR')
  expect(prompt()).not.toContain('y'.repeat(100))
  expect(body.reply).toBe('It trims the input and returns it.')
})

it('ignores a malformed editor payload rather than guessing at one', async () => {
  for (const editor of [null, 'code', { v: 2, scope: 'file', path: 'a.ts', code: CODE }, { v: 1, scope: 'window', path: 'a.ts', code: CODE }]) {
    model.mockClear()
    await chat(editor)
    expect(prompt()).not.toContain('VS CODE EDITOR')
    expect(prompt()).not.toContain(CODE)
  }
})
