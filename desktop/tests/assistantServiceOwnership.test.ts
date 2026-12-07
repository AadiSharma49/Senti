import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CODE_BRIDGE_VERSION } from '../../shared/codeBridgeActions'
import { api } from '../src/services/api'
import { askSenti } from '../src/services/assistantService'
import { useSettingsStore } from '../src/state/settingsStore'

vi.mock('../src/services/api', () => ({ api: vi.fn() }))

const initialPermissions = useSettingsStore.getState().permissions
beforeEach(() => {
  useSettingsStore.setState({ permissions: { ...initialPermissions, watchScreen: true, seeScreen: true } })
})
afterEach(() => {
  useSettingsStore.setState({ permissions: initialPermissions })
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const messages = [{ role: 'user' as const, content: 'Private question' }]
const screen = { title: 'Private window' }

function deferMemoryList() {
  let finishRecall!: (memories: { text: string }[]) => void
  const memoryList = vi.fn(() => new Promise<{ text: string }[]>(resolve => { finishRecall = resolve }))
  vi.stubGlobal('window', { senti: { memoryList, codeBridgeRequest: vi.fn() } })
  return { memoryList, finish: (memories: { text: string }[]) => finishRecall(memories) }
}

it('never submits a turn that loses ownership while memoryList is pending', async () => {
  const recall = deferMemoryList()
  let ownsTurn = true
  const reply = askSenti(messages, 'en', null, screen, () => ownsTurn)
  expect(recall.memoryList).toHaveBeenCalledOnce()
  ownsTurn = false
  recall.finish([{ text: 'Private memory' }])
  await expect(reply).rejects.toMatchObject({ name: 'AbortError' })
  expect(api).not.toHaveBeenCalled()
})

it.each(['watchScreen', 'seeScreen'] as const)('sends only the authorized question when %s is revoked during recall', async (permission) => {
  const recall = deferMemoryList()
  vi.mocked(api).mockResolvedValue({ ok: true, status: 200, data: { reply: 'OK' } })
  const reply = askSenti(messages, 'en', null, screen, () => true)
  expect(recall.memoryList).toHaveBeenCalledOnce()
  useSettingsStore.getState().setPermissions({ [permission]: false })
  recall.finish([])

  await expect(reply).resolves.toMatchObject({ text: 'OK' })
  expect(api).toHaveBeenCalledOnce()
  expect(api).toHaveBeenCalledWith('/api/device/chat', {
    method: 'POST', body: expect.objectContaining({ messages }),
  })
  expect(vi.mocked(api).mock.calls[0][1]?.body).not.toHaveProperty('screenContext')
})

it.each(['watchScreen', 'seeScreen'] as const)('does not revive the pending snapshot when %s is turned off and back on during recall', async (permission) => {
  const recall = deferMemoryList()
  vi.mocked(api).mockResolvedValue({ ok: true, status: 200, data: { reply: 'OK' } })
  const reply = askSenti(messages, 'en', null, screen, () => true)
  expect(recall.memoryList).toHaveBeenCalledOnce()
  const { setPermissions } = useSettingsStore.getState()
  setPermissions({ [permission]: false })
  setPermissions({ [permission]: true })
  expect(api).not.toHaveBeenCalled()
  recall.finish([])

  await expect(reply).resolves.toMatchObject({ text: 'OK' })
  expect(api).toHaveBeenCalledOnce()
  const body = vi.mocked(api).mock.calls[0][1]?.body
  expect(body).toHaveProperty('messages', messages)
  expect(body).not.toHaveProperty('screenContext')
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
