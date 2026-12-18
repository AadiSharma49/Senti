import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from '../../dashboard/app/api/device/chat/route'
import { POST as conversationSearchPost } from '../../dashboard/app/api/device/conversation-search/route'
import { POST as vision } from '../../dashboard/app/api/device/vision/route'

/**
 * The server half of "the model is unreachable": the real chat route, with
 * only its I/O replaced. When no model answers it must say so as a flag — not
 * only as a sentence the desktop would otherwise read out as if it were the
 * answer — and it must not spend more of the wait voicing the apology.
 */
const { model, speech, web, describeImage } = vi.hoisted(() => ({
  model: vi.fn(), speech: vi.fn(), web: vi.fn(), describeImage: vi.fn(),
}))
vi.mock('next/server', () => ({ NextResponse: Response }))
vi.mock('@/lib/deviceAuth', () => ({ authenticateDevice: async () => ({ ok: true, device: { id: 'pc', userId: 'u' } }), NO_STORE: {} }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: async () => null }, device: { findMany: async () => [] } } }))
vi.mock('@/lib/llm', () => ({ llmChatRich: model, llmEnabled: true }))
vi.mock('@/lib/tts', () => ({ generateSpeech: speech }))
vi.mock('@/lib/websearch', () => ({ webSearchEnabled: true, answerFromWeb: web }))
vi.mock('@/lib/vision', () => ({ describeImage, describeScreenContext: vi.fn() }))
vi.mock('@/lib/ratelimit', () => ({ rateLimit: () => ({ ok: true }) }))
vi.mock('@/lib/editorChatTools', () => import('../../dashboard/lib/editorChatTools'))
vi.mock('@/lib/http', () => import('../../dashboard/lib/http'))
vi.mock('@/lib/deadline', () => import('../../dashboard/lib/deadline'))

async function chat(content = 'what should I have for dinner', context?: Record<string, unknown>) {
  const res = await POST(new Request('http://localhost/api/device/chat', {
    method: 'POST', body: JSON.stringify({ ...context, messages: [{ role: 'user', content }] }),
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

const privateText = 'private content in the model prompt'
it.each([
  ['clipboard', { clipboard: { text: privateText, chars: privateText.length, truncated: false } }],
  ['screen context', { screenContext: { summary: privateText } }],
  ['system vitals', { system: privateText }],
])('does not synthesize a reply that can quote %s', async (_label, context) => {
  model.mockResolvedValue({ text: privateText, toolCall: null })

  const { status, body } = await chat('what did I ask about', context)

  expect(status).toBe(200)
  expect(model.mock.lastCall?.[0].system).toContain(privateText)
  expect(body).toMatchObject({ reply: privateText, audio: null })
  expect(speech).not.toHaveBeenCalled()
})

it('also leaves a web answer text-only when the input included private context', async () => {
  model.mockResolvedValue({ text: '', toolCall: { name: 'ask_web', args: { question: 'what is the weather?' } } })
  web.mockResolvedValue('Sunny.')

  const { body } = await chat('how is the weather', { screenContext: { summary: privateText } })

  expect(web).toHaveBeenCalledOnce()
  expect(body).toMatchObject({ reply: 'Sunny.', audio: null })
  expect(speech).not.toHaveBeenCalled()
})

it('keeps the vision answer text-only because it may quote the screen', async () => {
  describeImage.mockResolvedValue(privateText)

  const res = await vision(new Request('http://localhost/api/device/vision', {
    method: 'POST', body: JSON.stringify({ image: 'data:image/jpeg;base64,AAAA' }),
  }))

  expect(res.status).toBe(200)
  expect(describeImage).toHaveBeenCalledOnce()
  expect(await res.json()).toMatchObject({ reply: privateText, audio: null })
  expect(speech).not.toHaveBeenCalled()
})

it('forwards bounded recent_changes tool arguments from the model to the desktop client', async () => {
  model.mockResolvedValue({
    text: '',
    toolCall: {
      name: 'recent_changes',
      args: { window: 'today', full_list: true, unexpected: 'dropped' },
    },
  })

  const { status, body } = await chat('what did we set up today, give me the full list')
  expect(status).toBe(200)
  expect(body.reply).toBe('Checking what changed recently.')
  expect(body.action).toEqual({
    name: 'recent_changes',
    args: { window: 'today', full_list: true },
  })
})

it('forwards daily_briefing tool calls and yesterday recent_changes windows to the desktop client', async () => {
  model.mockResolvedValueOnce({
    text: '',
    toolCall: {
      name: 'daily_briefing',
      args: { ignored: true },
    },
  })

  const briefing = await chat('give me a rundown of my morning')
  expect(briefing.status).toBe(200)
  expect(briefing.body.reply).toBe('Putting together your daily briefing.')
  expect(briefing.body.action).toEqual({
    name: 'daily_briefing',
    args: {},
  })

  model.mockResolvedValueOnce({
    text: '',
    toolCall: {
      name: 'recent_changes',
      args: { window: 'yesterday', full_list: false },
    },
  })

  const yesterday = await chat('what changed yesterday')
  expect(yesterday.status).toBe(200)
  expect(yesterday.body.action).toEqual({
    name: 'recent_changes',
    args: { window: 'yesterday', full_list: false },
  })
})

it('forwards bounded search_conversations tool calls and caps conversation-search ranking requests', async () => {
  model.mockResolvedValueOnce({
    text: '',
    toolCall: {
      name: 'search_conversations',
      args: { query: 'auto-updater', limit: 99, ignored: 'nope' },
    },
  })

  const chatRes = await chat('when did I ask about the auto-updater?')
  expect(chatRes.status).toBe(200)
  expect(chatRes.body.reply).toBe('Searching your past conversations.')
  expect(chatRes.body.action).toEqual({
    name: 'search_conversations',
    args: { query: 'auto-updater', limit: 8 },
  })

  model.mockResolvedValueOnce({
    text: '{"ids":["c-2","hallucinated","c-1","c-2","c-3"]}',
    toolCall: null,
  })
  const candidates = Array.from({ length: 25 }, (_, i) => ({
    id: `c-${i + 1}`,
    role: 'user',
    date: 'Dec 12, 2026',
    text: `Excerpt ${i + 1} ${'a'.repeat(300)}`,
  }))
  const rankRes = await conversationSearchPost(
    new Request('http://localhost/api/device/conversation-search', {
      method: 'POST',
      body: JSON.stringify({ query: 'auto-updater', candidates, limit: 2 }),
    }),
  )
  expect(rankRes.status).toBe(200)
  expect(await rankRes.json()).toEqual({ ids: ['c-2', 'c-1'], usedLlm: true })
  // Total character budget (3,600 chars) caps 240-char candidates at 15 items.
  const sentPrompt = String(model.mock.calls.at(-1)?.[0]?.messages?.[0]?.content ?? '')
  expect(sentPrompt).toContain('"c-15"')
  expect(sentPrompt).not.toContain('"c-16"')

  // Short candidates still hit the 16-candidate count cap.
  model.mockResolvedValueOnce({ text: '{"ids":["s-16"]}', toolCall: null })
  const shortCandidates = Array.from({ length: 20 }, (_, i) => ({
    id: `s-${i + 1}`,
    role: 'user',
    date: 'Dec 12, 2026',
    text: `Short excerpt ${i + 1}`,
  }))
  const shortRes = await conversationSearchPost(
    new Request('http://localhost/api/device/conversation-search', {
      method: 'POST',
      body: JSON.stringify({ query: 'auto-updater', candidates: shortCandidates, limit: 5 }),
    }),
  )
  expect(shortRes.status).toBe(200)
  expect(await shortRes.json()).toEqual({ ids: ['s-16'], usedLlm: true })
  const shortPrompt = String(model.mock.calls.at(-1)?.[0]?.messages?.[0]?.content ?? '')
  expect(shortPrompt).toContain('"s-16"')
  expect(shortPrompt).not.toContain('"s-17"')
})
