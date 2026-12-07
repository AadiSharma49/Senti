import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../../dashboard/app/api/device/chat/route'

const { model, speech } = vi.hoisted(() => ({ model: vi.fn(), speech: vi.fn() }))
vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'content-type': 'application/json', ...(init?.headers as Record<string, string>) },
      }),
  },
}))
vi.mock('@/lib/deviceAuth', () => ({
  authenticateDevice: async () => ({ ok: true, device: { id: 'pc', userId: 'u' } }),
  NO_STORE: {},
}))
vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null }, device: { findMany: async () => [] } },
}))
vi.mock('@/lib/llm', () => ({ llmChatRich: model }))
vi.mock('@/lib/tts', () => ({ generateSpeech: speech }))
vi.mock('@/lib/websearch', () => ({ webSearchEnabled: false }))
vi.mock('@/lib/editorChatTools', () => import('../../dashboard/lib/editorChatTools'))
vi.mock('@/lib/http', () => import('../../dashboard/lib/http'))

describe('/api/device/chat on-screen question contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    model.mockResolvedValue({ text: 'Grounded answer about your screen.', toolCall: null })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('rejects screenQuestion: true with HTTP 400 when screenContext is missing or empty', async () => {
    const res = await POST(
      new Request('http://localhost/api/device/chat', {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: "What's on my screen right now?" }],
          screenQuestion: true,
        }),
      })
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/screen context/i) })
    expect(model).not.toHaveBeenCalled()
  })

  it('frames screenQuestion: true distinctly from a generic chat message and includes capturedAt', async () => {
    const shared = {
      summary: 'Editing screenQuestion.ts in VS Code with 2 passing test suites',
      apps: ['VS Code', 'Terminal'],
      activity: 'coding',
      label: 'VS Code — screenQuestion.ts',
      capturedAt: '2026-12-07T15:00:00.000Z',
    }

    // 1) Explicit on-screen question
    const screenRes = await POST(
      new Request('http://localhost/api/device/chat', {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'What am I working on?' }],
          screenContext: shared,
          screenQuestion: true,
        }),
      })
    )
    expect(screenRes.status).toBe(200)
    const screenSystemPrompt = model.mock.calls[0][0].system as string
    expect(screenSystemPrompt).toContain('EXPLICIT ON-SCREEN QUESTION')
    expect(screenSystemPrompt).toContain('Captured at: 2026-12-07T15:00:00.000Z')
    expect(screenSystemPrompt).toContain('Editing screenQuestion.ts in VS Code')

    // 2) Generic chat message (no screenQuestion flag)
    const genericRes = await POST(
      new Request('http://localhost/api/device/chat', {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'Hello Sentinel' }],
        }),
      })
    )
    expect(genericRes.status).toBe(200)
    const genericSystemPrompt = model.mock.calls[1][0].system as string
    expect(genericSystemPrompt).not.toContain('EXPLICIT ON-SCREEN QUESTION')
    expect(genericSystemPrompt).not.toContain('WHAT SENTI SEES ON SCREEN RIGHT NOW')
  })
})
