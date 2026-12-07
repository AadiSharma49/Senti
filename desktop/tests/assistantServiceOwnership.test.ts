import { afterEach, expect, it, vi } from 'vitest'
import { CODE_BRIDGE_VERSION } from '../../shared/codeBridgeActions'
import { api } from '../src/services/api'
import { askSenti } from '../src/services/assistantService'

vi.mock('../src/services/api', () => ({ api: vi.fn() }))

afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals() })

const messages = [{ role: 'user' as const, content: 'Private question' }]
const screen = { title: 'Private window' }

it('never submits a turn that loses ownership while memoryList is pending', async () => {
  let finishRecall!: (memories: { text: string }[]) => void
  const memoryList = vi.fn(() => new Promise<{ text: string }[]>(resolve => { finishRecall = resolve }))
  vi.stubGlobal('window', { senti: { memoryList, codeBridgeRequest: vi.fn() } })
  let ownsTurn = true
  const reply = askSenti(messages, 'en', null, screen, () => ownsTurn)
  expect(memoryList).toHaveBeenCalledOnce()
  ownsTurn = false
  finishRecall([{ text: 'Private memory' }])
  await expect(reply).rejects.toMatchObject({ name: 'AbortError' })
  expect(api).not.toHaveBeenCalled()
})

it.each([
  { voiceTurn: () => true, version: CODE_BRIDGE_VERSION },
  { voiceTurn: true, version: CODE_BRIDGE_VERSION },
  { voiceTurn: false, version: undefined },
])('submits with the expected editor capability for $voiceTurn', async ({ voiceTurn, version }) => {
  vi.stubGlobal('window', { senti: { codeBridgeRequest: vi.fn() } })
  vi.mocked(api).mockResolvedValue({ ok: true, status: 200, data: { reply: 'OK' } })
  await askSenti(messages, 'en', null, screen, voiceTurn)
  expect(api).toHaveBeenCalledWith('/api/device/chat', {
    method: 'POST', body: expect.objectContaining({ messages, screenContext: screen, codeBridgeVersion: version }),
  })
})
