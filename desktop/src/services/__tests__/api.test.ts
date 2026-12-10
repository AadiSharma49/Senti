import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api'
import { connectivityMode, resetConnectivityForTests, useConnectivityStore } from '../connectivity'

/**
 * The renderer's one route to the backend must always come back — even when
 * the main process on the other side of the bridge never answers at all.
 */

const bridge = vi.fn()
const pending = () => new Promise<never>(() => {})

beforeEach(() => {
  vi.useFakeTimers()
  bridge.mockReset()
  vi.stubGlobal('window', { senti: { api: bridge } })
  resetConnectivityForTests()
})

afterEach(() => {
  resetConnectivityForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('passes the request to main, including a shorter deadline when one is asked for', async () => {
  bridge.mockResolvedValue({ ok: true, status: 200, data: { greeting: 'Hello' }, net: 'reached' })

  expect(await api('/api/device/greeting?lang=en-US', { proactive: true, timeoutMs: 8_000 })).toEqual({
    ok: true, status: 200, data: { greeting: 'Hello' }, net: 'reached',
  })
  expect(bridge.mock.calls[0][0]).toMatchObject({
    path: '/api/device/greeting?lang=en-US', method: 'GET', proactive: true, timeoutMs: 8_000,
  })
  // No stray timer left behind by a call that finished.
  expect(vi.getTimerCount()).toBe(0)
})

it.each([
  ['/api/device/chat', 25_000],
  ['/api/device/status', 15_000],
  ['/api/device/vision', 30_000],
])('resolves a call to %s that main never answers, shortly after its %i ms deadline', async (path, deadline) => {
  bridge.mockReturnValue(pending())
  let result: unknown
  void api(path, { method: 'POST', body: {} }).then((res) => { result = res })

  await vi.advanceTimersByTimeAsync(deadline + 1_999)
  expect(result).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)

  expect(result).toEqual({
    ok: false, status: 0, net: 'timeout',
    data: { error: 'The Sentinel server took too long to answer.', reason: 'timeout' },
  })
  expect(connectivityMode()).toBe('offline')
  expect(useConnectivityStore.getState().cause).toBe('timeout')
})

it('honours a shorter deadline of its own', async () => {
  bridge.mockReturnValue(pending())
  let done = false
  void api('/api/device/greeting', { timeoutMs: 3_000 }).then(() => { done = true })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(done).toBe(true)
})

it('tells the connectivity monitor how every call went', async () => {
  bridge.mockResolvedValue({ ok: false, status: 0, data: { error: "Can't reach the Sentinel server." }, net: 'unreachable' })
  expect((await api('/api/device/status')).status).toBe(0)
  expect(connectivityMode()).toBe('offline')

  // A failing server is still a reachable one.
  bridge.mockResolvedValue({ ok: false, status: 500, data: null, net: 'reached' })
  await api('/api/device/status')
  expect(connectivityMode()).toBe('online')
})

it('does not read a refusal made locally as news about the network', async () => {
  bridge.mockResolvedValue({ ok: false, status: 0, data: null, net: 'unreachable' })
  await api('/api/device/status')
  expect(connectivityMode()).toBe('offline')

  // Unlinked / paused: main sent nothing. Still offline — this proves nothing.
  bridge.mockResolvedValue({ ok: false, status: 401, data: { error: 'This device is not linked' }, net: 'none' })
  await api('/api/device/status')
  expect(connectivityMode()).toBe('offline')
})

it('understands a main process from before the outcome was reported', async () => {
  bridge.mockResolvedValue({ ok: false, status: 0, data: { error: 'Network error' } })
  await api('/api/device/status')
  expect(connectivityMode()).toBe('offline')

  bridge.mockResolvedValue({ ok: true, status: 200, data: {} })
  await api('/api/device/status')
  expect(connectivityMode()).toBe('online')
})

it('answers without a bridge at all, and learns nothing from it', async () => {
  vi.stubGlobal('window', {})
  expect(await api('/api/device/status')).toEqual({
    ok: false, status: 0, data: { error: 'Senti bridge unavailable' }, net: 'none',
  })
  expect(connectivityMode()).toBe('online')
})

it('passes on a bridge failure, and leaves no timer running behind it', async () => {
  const failure = new Error('IPC unavailable')
  bridge.mockRejectedValue(failure)
  await expect(api('/api/device/status')).rejects.toBe(failure)
  expect(vi.getTimerCount()).toBe(0)
  expect(connectivityMode()).toBe('online')
})
