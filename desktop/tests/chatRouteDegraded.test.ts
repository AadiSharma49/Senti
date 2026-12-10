import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from '../../dashboard/app/api/device/chat/route'

/**
 * The server half of "the model is unreachable": the real chat route, with
 * only its I/O replaced. When no model answers it must say so as a flag — not
 * only as a sentence the desktop would otherwise read out as if it were the
 * answer — and it must not spend more of the wait voicing the apology.
 */
const { model, speech, web } = vi.hoisted(() => ({ model: vi.fn(), speech: vi.fn(), web: vi.fn() }))
vi.mock('next/server', () => ({ NextResponse: Response }))
vi.mock('@/lib/deviceAuth', () => ({ authenticateDevice: async () => ({ ok: true, device: { id: 'pc', userId: 'u' } }), NO_STORE: {} }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: async () => null }, device: { findMany: async () => [] } } }))
vi.mock('@/lib/llm', () => ({ llmChatRich: model }))
vi.mock('@/lib/tts', () => ({ generateSpeech: speech }))
vi.mock('@/lib/websearch', () => ({ webSearchEnabled: false, answerFromWeb: web }))
vi.mock('@/lib/editorChatTools', () => import('../../dashboard/lib/editorChatTools'))
vi.mock('@/lib/http', () => import('../../dashboard/lib/http'))
vi.mock('@/lib/deadline', () => import('../../dashboard/lib/deadline'))

async function chat(content = 'what should I have for dinner') {
  const res = await POST(new Request('http://localhost/api/device/chat', {
    method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content }] }),
  }))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  vi.clearAllMocks()
  speech.mockResolvedValue('data:audio/mpeg;base64,AAAA')
})

it('flags the reply as degraded when no model answered, and still returns something sayable', async () => {
  model.mockResolvedValue(null) // every provider unreachable, failing or out of time

  const { status, body } = await chat()
  // Still a 200 with a `reply`: an older desktop speaks it and carries on.
  expect(status).toBe(200)
  expect(body.degraded).toBe(true)
  expect(body.reply).toEqual(expect.any(String))
  expect(body.reply).not.toMatch(/error|undefined|null/i)
  expect(body.action).toBeNull()
  // No provider call is spent on voicing an apology.
  expect(body.audio).toBeNull()
  expect(speech).not.toHaveBeenCalled()
})

it('does not flag an ordinary answer', async () => {
  model.mockResolvedValue({ text: 'Pasta.', toolCall: null })

  const { body } = await chat()
  expect(body).not.toHaveProperty('degraded')
  expect(body.reply).toBe('Pasta.')
  expect(body.audio).toBe('data:audio/mpeg;base64,AAAA')
})

it('does not flag a model that answered with nothing to say — that is not an outage', async () => {
  model.mockResolvedValue({ text: '', toolCall: null })
  const { body } = await chat('hello')
  expect(body).not.toHaveProperty('degraded')
  expect(body.reply).toEqual(expect.any(String))
})

it('gives every model call for one reply the same deadline, and the voice only what is left', async () => {
  model.mockResolvedValue({ text: '', toolCall: null }) // forces the second, tool-less attempt
  const before = Date.now()
  await chat('hello')

  expect(model.mock.calls.length).toBeGreaterThanOrEqual(2)
  const deadlines = model.mock.calls.map(([opts]) => (opts as { deadline: number }).deadline)
  expect(new Set(deadlines).size).toBe(1)
  expect(deadlines[0]).toBeGreaterThan(before)
  expect(deadlines[0] - before).toBeLessThanOrEqual(18_500)

  // The voice is capped to what remains of the reply's 22 seconds.
  const [, voiceBudget] = speech.mock.calls[0]
  expect(voiceBudget).toBeGreaterThan(0)
  expect(voiceBudget).toBeLessThanOrEqual(22_000)
})
