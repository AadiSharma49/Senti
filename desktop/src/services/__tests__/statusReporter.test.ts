import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api'
import { reportActivity, startReporting, stopReporting } from '../statusReporter'

vi.mock('../api', () => ({ api: vi.fn() }))

const bridge = {
  statusVitals: vi.fn(),
  systemInfo: vi.fn(),
  activeWindow: vi.fn(),
  activityList: vi.fn(),
  keepAwake: vi.fn(),
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { senti: bridge, setInterval })
})

afterEach(() => {
  stopReporting()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.resetAllMocks()
})

it('posts RAM and disk on each heartbeat without reading window titles or the journal', async () => {
  bridge.statusVitals.mockResolvedValue({ ramUsedPct: 42, disk: { drive: 'C:', freeGB: 80 } })
  startReporting()
  await vi.advanceTimersByTimeAsync(0)
  reportActivity('Downloading', true)
  await vi.advanceTimersByTimeAsync(30_000)

  expect(bridge.statusVitals).toHaveBeenCalledTimes(3)
  expect(bridge.systemInfo).not.toHaveBeenCalled()
  expect(bridge.activeWindow).not.toHaveBeenCalled()
  expect(bridge.activityList).not.toHaveBeenCalled()
  expect(api).toHaveBeenCalledTimes(3)
  expect(api).toHaveBeenLastCalledWith('/api/device/status', {
    method: 'POST', body: { activity: 'Downloading', vitals: '42% RAM · C: 80GB free', status: 'working' },
  })
})

it('still pushes activity immediately and keeps the machine awake if vitals fail', async () => {
  bridge.statusVitals.mockRejectedValue(new Error('Unavailable'))
  reportActivity('Syncing', true)
  await vi.advanceTimersByTimeAsync(0)

  expect(bridge.keepAwake).toHaveBeenCalledWith(true, 'activity')
  expect(api).toHaveBeenCalledWith('/api/device/status', {
    method: 'POST', body: { activity: 'Syncing', vitals: undefined, status: 'working' },
  })
})
