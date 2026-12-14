import { afterEach, expect, it, vi } from 'vitest'
import { startCommandPolling, stopCommandPolling } from '../src/services/commandPoller'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../src/services/api', () => ({ api }))

afterEach(() => {
  stopCommandPolling()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('reports a real OS failure as failed, and retries its acknowledgement without repeating the action', async () => {
  vi.useFakeTimers()
  const openApp = vi.fn().mockResolvedValue({ ok: false, error: 'launch-failed' })
  vi.stubGlobal('window', { senti: { openApp }, setInterval })
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, confirmActions: false })
  useActionLogStore.setState({ entries: [] })

  const command = { id: 'cmd-1', action: 'open_app', args: { name: 'calculator' } }
  let acknowledgements = 0
  api.mockImplementation(async (_path, options) => {
    if (options?.method === 'PATCH') return { ok: ++acknowledgements > 1 }
    return { ok: true, data: { commands: acknowledgements > 1 ? [] : [command] } }
  })
  const ack = ['/api/device/commands', { method: 'PATCH', body: { id: 'cmd-1', ok: false, result: "I couldn't open calculator." } }]

  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(openApp).toHaveBeenCalledOnce()
  expect(api).toHaveBeenLastCalledWith(...ack)
  expect(useActionLogStore.getState().entries[0]).toMatchObject({ source: 'remote', status: 'failed' })

  await vi.advanceTimersByTimeAsync(6_000)
  expect(acknowledgements).toBe(2)
  expect(api).toHaveBeenNthCalledWith(3, ...ack)
  expect(openApp).toHaveBeenCalledOnce()
  expect(useActionLogStore.getState().entries).toHaveLength(1)
})

it('acknowledges an executed remote app operation with the same outcome as the desktop audit', async () => {
  vi.useFakeTimers()
  const openApp = vi.fn().mockResolvedValue({ ok: true, label: 'Calculator' })
  vi.stubGlobal('window', { senti: { openApp }, setInterval })
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, confirmActions: false })
  useActionLogStore.setState({ entries: [] })
  api.mockImplementation(async (_path, options) => options?.method === 'PATCH'
    ? { ok: true }
    : { ok: true, data: { commands: [{ id: 'cmd-2', action: 'open_app', args: { name: 'calculator' } }] } })

  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(openApp).toHaveBeenCalledOnce()
  expect(api).toHaveBeenLastCalledWith('/api/device/commands', {
    method: 'PATCH', body: { id: 'cmd-2', ok: true, result: 'Opening Calculator.' },
  })
  expect(useActionLogStore.getState().entries).toMatchObject([
    { source: 'remote', status: 'executed', outcome: 'Opening Calculator.' },
  ])
})
