import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startCommandPolling, stopCommandPolling } from '../src/services/commandPoller'
import { watchLinkedCommandPolling } from '../src/services/commandPollingLifecycle'
import { requestActionConfirmation, useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useDeviceStore } from '../src/state/deviceStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import type { ServerConfigResult } from '../src/vite-env'

const { api, clearToken, isLinked, saveToken } = vi.hoisted(() => ({
  api: vi.fn(),
  clearToken: vi.fn(),
  isLinked: vi.fn().mockResolvedValue(false),
  saveToken: vi.fn().mockResolvedValue(true),
}))
vi.mock('../src/services/api', () => ({ api, clearToken, isLinked, saveToken }))

const openApp = vi.fn()
const hudShow = vi.fn()
const hudHide = vi.fn()
const command = { id: 'remote-command', action: 'open_app', args: { name: 'calculator' } }
const getResult = { ok: true, data: { commands: [command] } }
const emptyResult = { ok: true, data: { commands: [] } }

function hold<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let unwatch: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  openApp.mockReset().mockResolvedValue({ ok: true, label: 'Calculator' })
  hudShow.mockReset()
  hudHide.mockReset()
  api.mockReset().mockResolvedValue(emptyResult)
  clearToken.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('window', { senti: { openApp, hudShow, hudHide }, setInterval })
  useSettingsStore.setState({ setupCompleted: true, permissions: { ...DEFAULT_PERMISSIONS }, confirmActions: false })
  useDeviceStore.setState({ linked: true, loading: false })
  useActionLogStore.setState({ entries: [] })
})

afterEach(() => {
  unwatch?.()
  unwatch = undefined
  stopCommandPolling({ discardReceipt: true })
  useActionConfirmStore.getState().resetConfirmations()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('ignores a held GET from an old polling generation even after restart', async () => {
  const response = hold<typeof getResult>()
  api.mockReturnValueOnce(response.promise)
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledOnce()

  stopCommandPolling()
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(2)

  response.resolve(getResult)
  await vi.advanceTimersByTimeAsync(0)
  expect(openApp).not.toHaveBeenCalled()
  expect(hudShow).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledTimes(2)
})

it('drops a held GET immediately on unlink, before the token IPC has returned', async () => {
  const response = hold<typeof getResult>()
  const clearing = hold<void>()
  clearToken.mockReturnValueOnce(clearing.promise)
  api.mockReturnValueOnce(response.promise)
  unwatch = watchLinkedCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledOnce()

  const unlinking = useDeviceStore.getState().unlink()
  response.resolve(getResult)
  await vi.advanceTimersByTimeAsync(6_000)
  expect(useDeviceStore.getState().linked).toBe(false)
  expect(openApp).not.toHaveBeenCalled()
  expect(hudShow).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledTimes(1)
  clearing.resolve()
  await unlinking
})

it('suspends polling before an origin change can implicitly unlink the device', async () => {
  const response = hold<typeof getResult>()
  const changing = hold<ServerConfigResult>()
  vi.stubGlobal('window', { senti: { openApp, hudShow, setApiBase: () => changing.promise }, setInterval })
  api.mockReturnValueOnce(response.promise)
  unwatch = watchLinkedCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledOnce()

  const saving = useDeviceStore.getState().changeServerOrigin('https://other.example')
  response.resolve(getResult)
  await vi.advanceTimersByTimeAsync(6_000)
  expect(openApp).not.toHaveBeenCalled()
  expect(hudShow).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledTimes(1)

  changing.resolve({ ok: true, baseUrl: 'https://other.example', override: 'https://other.example', unlinked: true })
  await saving
  expect(useDeviceStore.getState().linked).toBe(false)
  await vi.advanceTimersByTimeAsync(6_000)
  expect(api).toHaveBeenCalledTimes(1)
})

it('removes a held remote approval on unlink, leaving unrelated local prompts intact', async () => {
  const clearing = hold<void>()
  clearToken.mockReturnValueOnce(clearing.promise)
  api.mockResolvedValueOnce(getResult)
  useSettingsStore.setState({ confirmActions: true })
  unwatch = watchLinkedCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  const remote = useActionConfirmStore.getState().pending
  expect(remote).toMatchObject({ source: 'remote', action: 'open_app' })

  const voice = requestActionConfirmation({
    action: 'close_app', label: 'Close application', target: 'calculator', summary: 'Close calculator',
    source: 'voice', permissionKey: 'closeApps',
  })
  expect(useActionConfirmStore.getState().queueLength).toBe(2)

  const unlinking = useDeviceStore.getState().unlink()
  const { pending, queueLength, approveCurrent, denyCurrent } = useActionConfirmStore.getState()
  expect(pending).toMatchObject({ source: 'voice', action: 'close_app' })
  expect(queueLength).toBe(1)
  approveCurrent(remote!.id)
  expect(useActionConfirmStore.getState().pending).toEqual(pending)

  await vi.advanceTimersByTimeAsync(0)
  expect(openApp).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledOnce()
  expect(useActionLogStore.getState().entries).toMatchObject([{ source: 'remote', status: 'rejected', reason: 'remote-restricted' }])
  clearing.resolve()
  await unlinking

  denyCurrent(pending!.id)
  expect(await voice).toBe(false)
})

it('retries a stopped prompt only as a rejection when polling restarts on the same link', async () => {
  api.mockResolvedValueOnce(getResult)
  useSettingsStore.setState({ confirmActions: true })
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  const remote = useActionConfirmStore.getState().pending
  expect(remote).toMatchObject({ source: 'remote', action: 'open_app' })

  stopCommandPolling()
  expect(useActionConfirmStore.getState().pending).toBeNull()
  useActionConfirmStore.getState().approveCurrent(remote!.id)
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledOnce()

  useSettingsStore.setState({ confirmActions: false })
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenNthCalledWith(2, '/api/device/commands', {
    method: 'PATCH', body: { id: command.id, ok: false, result: expect.stringContaining('before this action could run') },
  })
  expect(openApp).not.toHaveBeenCalled()
})

it('checks the generation again at dispatch when stop lands after authorization', async () => {
  api.mockResolvedValueOnce(getResult)
  hudShow.mockImplementationOnce(() => {})
  hudShow.mockImplementationOnce(() => queueMicrotask(() => stopCommandPolling()))
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)

  expect(openApp).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledOnce()
  expect(useActionLogStore.getState().entries).toMatchObject([{ source: 'remote', status: 'rejected', reason: 'remote-restricted' }])
})

it('checks the action permission again at dispatch, even without an approval prompt', async () => {
  api.mockResolvedValueOnce(getResult)
  hudShow.mockImplementationOnce(() => {}) // The poller surfaces the action first.
  hudShow.mockImplementationOnce(() => {
    // The next HUD call comes after authorizeAction's permission check. Change
    // the permission before the waiting dispatch resumes with that decision.
    queueMicrotask(() => useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, openApps: false } }))
  })
  startCommandPolling()
  await vi.advanceTimersByTimeAsync(0)

  expect(openApp).not.toHaveBeenCalled()
  expect(useActionLogStore.getState().entries).toMatchObject([{ source: 'remote', status: 'rejected', reason: 'permission-denied' }])
  expect(api).toHaveBeenLastCalledWith('/api/device/commands', {
    method: 'PATCH', body: { id: command.id, ok: false, result: expect.stringContaining('not allowed') },
  })
})
