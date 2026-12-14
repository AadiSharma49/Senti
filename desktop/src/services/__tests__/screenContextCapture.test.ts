import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_QUIET_HOURS } from '../../../../shared/proactiveTypes'
import { useScreenContextStore } from '../../state/screenContextStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'
import { startScreenContext, stopScreenContext, WATCH_INTERVAL_MS } from '../screenContext'
import { getScreenStream, startScreenShare, stopScreenShare } from '../screenShare'
import { lookAtScreen } from '../vision'

const api = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api }))
const stop = vi.fn()
const stream = { getVideoTracks: () => [{ addEventListener: vi.fn() }], getTracks: () => [{ stop }] }
const display = vi.fn(async () => stream)
const jpeg = vi.fn(() => 'data:image/jpeg;base64,frame')
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const vision = () => api.mock.calls.filter(([path]) => path === '/api/device/vision')

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.setSystemTime(new Date(2026, 0, 15, 23, 59, 56))
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: display } })
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'canvas'
    ? { getContext: () => ({ drawImage: vi.fn() }), toDataURL: jpeg }
    : { videoWidth: 1920, videoHeight: 1080, play: async () => {} } })
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, remoteControl: true },
    quietHours: { enabled: true, start: '00:00', end: '00:01' } })
  api.mockResolvedValue({ ok: true, data: { summary: 'New session' } })
})
afterEach(async () => {
  stopScreenContext()
  await stopScreenShare()
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, quietHours: DEFAULT_QUIET_HOURS })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('releases watcher-only capture at quiet start despite an outstanding POST and resumes at quiet end', async () => {
  let finish!: (value: unknown) => void
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  startScreenContext()
  await tick(WATCH_INTERVAL_MS) // 23:59:59, request in flight
  expect(vision()).toHaveLength(1)
  expect(stop).not.toHaveBeenCalled()
  await tick(1000) // 00:00:00, no sampling tick due
  expect(stop).toHaveBeenCalledOnce()
  expect(useScreenContextStore.getState().watching).toBe(false)
  expect(useSettingsStore.getState().permissions.watchScreen).toBe(true)
  await tick(60_000 - 1)
  expect(display).toHaveBeenCalledOnce()
  expect(jpeg).toHaveBeenCalledOnce()
  expect(vision()).toHaveLength(1)

  await tick(1)
  expect(useScreenContextStore.getState().watching).toBe(true)
  await tick(WATCH_INTERVAL_MS)
  expect(display).toHaveBeenCalledTimes(2)
  expect(vision()).toHaveLength(2)
  finish({ ok: true, data: { summary: 'Stale session' } })
  await tick(0)
  expect(useScreenContextStore.getState().history.map(row => row.summary)).toEqual(['New session'])
})

it.each(['granted', 'denied'])('ignores a late %s display result before the quiet timer can run', async result => {
  let finish!: () => void
  display.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => result === 'granted' ? resolve(stream) : reject(new Error('Display unavailable'))
  }))
  startScreenContext()
  await tick(WATCH_INTERVAL_MS)
  vi.setSystemTime(new Date(2026, 0, 16, 0, 0)) // no timers delivered yet
  finish()
  await tick(0)
  expect(display).toHaveBeenCalledOnce() // no fallback prompt
  expect(stop).toHaveBeenCalledTimes(result === 'granted' ? 1 : 0)
  expect(jpeg).not.toHaveBeenCalled()
  expect(vision()).toHaveLength(0)
})

it.each(['manual', 'remote'])('keeps a pending %s share alive at the quiet boundary without sampling its stream', async owner => {
  let grant!: () => void
  display.mockReturnValueOnce(new Promise(resolve => { grant = () => resolve(stream) }))
  startScreenContext()
  await tick(WATCH_INTERVAL_MS)
  const pending = owner === 'manual' ? startScreenShare() : getScreenStream('verified-session')
  await tick(1000)
  grant()
  expect(await pending).toBe(owner === 'manual' ? true : stream)
  await tick(3000)
  expect(display).toHaveBeenCalledOnce()
  expect(stop).not.toHaveBeenCalled()
  expect(vision()).toHaveLength(0)
  const path = owner === 'manual' ? '/api/device/screen' : '/api/device/remote/screen?id=verified-session'
  const posts = api.mock.calls.filter(([, opts]) => opts.method === 'POST')
  expect(posts).toHaveLength(owner === 'manual' ? 3 : 15)
  expect(posts.every(([url]) => url === path)).toBe(true)
})

it('does not encode a revoked still after off→on, even when a manual share kept the acquisition alive', async () => {
  const { setQuietHours, setPermissions } = useSettingsStore.getState()
  setQuietHours({ enabled: false })
  let grant!: () => void
  display.mockReturnValueOnce(new Promise(resolve => { grant = () => resolve(stream) }))
  startScreenContext()
  await tick(WATCH_INTERVAL_MS)
  const pendingShare = startScreenShare()
  setPermissions({ proactive: false })
  setPermissions({ proactive: true })
  grant()
  expect(await pendingShare).toBe(true)
  await tick(0)
  expect(display).toHaveBeenCalledOnce()
  expect(stop).not.toHaveBeenCalled()
  expect(jpeg).not.toHaveBeenCalled()
  expect(vision()).toHaveLength(0)
  await tick(WATCH_INTERVAL_MS)
  expect(vision()).toHaveLength(1)
})

it('still allows a user-requested vision call with the master off during quiet hours', async () => {
  vi.setSystemTime(new Date(2026, 0, 16, 0, 0))
  useSettingsStore.getState().setPermissions({ proactive: false })
  vi.stubGlobal('senti', { screenshotGrab: async () => 'on-demand' })
  startScreenContext()
  await tick(WATCH_INTERVAL_MS)
  expect(display).not.toHaveBeenCalled()
  api.mockResolvedValueOnce({ ok: true, data: { reply: 'A document' } })
  expect(await lookAtScreen('What is this?')).toEqual({ ok: true, text: 'A document' })
  expect(vision()).toEqual([['/api/device/vision', {
    method: 'POST', body: { image: 'on-demand', question: 'What is this?', language: 'en-US' },
  }]])
})
