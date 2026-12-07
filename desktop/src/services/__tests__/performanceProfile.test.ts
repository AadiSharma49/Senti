import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api }))
vi.mock('../actions', () => ({ runAction: vi.fn() }))
vi.mock('../../state/wakeStore', () => ({ useWakeStore: { setState: vi.fn() } }))

const encode = vi.fn()
const mode = vi.fn()
const requests = (path: string) => api.mock.calls.filter(([url]) => url === path)

async function loadServices() {
  const commands = await import('../commandPoller')
  const screen = await import('../screenContext')
  const { useSettingsStore } = await import('../../state/settingsStore')
  useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
  return { ...commands, ...screen }
}
let services: Awaited<ReturnType<typeof loadServices>>

beforeEach(async () => {
  vi.resetModules() // each test is a fresh renderer startup
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('senti', { lowResourceMode: mode.mockReset() })
  api.mockReset().mockResolvedValue({ ok: true, data: {} })
  let frame = 0
  encode.mockReset().mockImplementation(() => `data:image/jpeg;base64,${((frame++ % 2) ? 'A' : 'B').repeat(500)}`)
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => ({
    getVideoTracks: () => [{ addEventListener: vi.fn() }], getTracks: () => [{ stop: vi.fn() }],
  }) } })
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'canvas'
    ? { getContext: () => ({ drawImage: vi.fn() }), toDataURL: encode }
    : { videoWidth: 1280, videoHeight: 720, play: async () => {} } })
  services = await loadServices()
})

afterEach(() => {
  services.stopCommandPolling()
  services.stopScreenContext()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('renderer background work', () => {
  it.each([
    { low: false, polls: 7, samples: 12 },
    { low: true, polls: 3, samples: 3 },
  ])('low=$low: counts command requests, JPEG encodes and vision requests over 36 seconds', async ({ low, polls, samples }) => {
    let decide!: (low: boolean) => void
    mode.mockImplementation(() => new Promise<boolean>(resolve => { decide = resolve }))
    services.startCommandPolling()
    services.startScreenContext()
    await vi.advanceTimersByTimeAsync(36_000)
    expect(api).not.toHaveBeenCalled()
    expect(encode).not.toHaveBeenCalled()

    // Simulate a StrictMode stop/restart during the IPC. Only the surviving
    // session may start, using that same pending decision (never a normal timer first).
    services.stopCommandPolling()
    services.stopScreenContext()
    services.startCommandPolling()
    services.startScreenContext()
    expect(mode).toHaveBeenCalledTimes(1)
    decide(low)
    await vi.advanceTimersByTimeAsync(36_000)
    expect(requests('/api/device/commands')).toHaveLength(polls) // includes immediate poll
    expect(encode).toHaveBeenCalledTimes(samples)
    expect(requests('/api/device/vision')).toHaveLength(samples)
    services.stopCommandPolling()
    services.stopScreenContext()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('backs off to 24 seconds after a low-mode vision failure and recovers to 12 seconds', async () => {
    mode.mockResolvedValue(true)
    api.mockResolvedValueOnce({ ok: false })
    services.startScreenContext()
    await vi.advanceTimersByTimeAsync(35_999)
    expect(encode).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests('/api/device/vision')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(requests('/api/device/vision')).toHaveLength(3)
  })

  it('falls back to normal polling if the startup bridge fails', async () => {
    mode.mockRejectedValue(new Error('IPC unavailable'))
    services.startCommandPolling()
    await vi.advanceTimersByTimeAsync(6000)
    expect(requests('/api/device/commands')).toHaveLength(2)
  })
})
