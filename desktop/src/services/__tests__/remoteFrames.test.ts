import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as share from '../screenShare'
import { startScreenContext, stopScreenContext } from '../screenContext'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'

const request = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: request }))
const stop = vi.fn()
const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }), toDataURL: vi.fn(() => 'data:image/jpeg;base64,frame') }
const stream = { getVideoTracks: () => [{ addEventListener: vi.fn(), applyConstraints: vi.fn(async () => {}) }], getTracks: () => [{ stop }] }
const display = vi.fn(async () => stream)
const id = 'verified-session'
const manualPath = '/api/device/screen'
const relayPath = `/api/device/remote/screen?id=${id}`
const posts = (path: string) => request.mock.calls.filter(([url, opts]) => url === path && opts?.method === 'POST')

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  request.mockResolvedValue({ ok: true })
  // These tests simulate an active, PIN-verified remote session — the screen
  // gate requires the remote-control permission to be granted for that.
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, remoteControl: true } })
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: display } })
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'canvas' ? canvas : {
    videoWidth: 1920, videoHeight: 1080, play: async () => {},
  } })
})
afterEach(async () => {
  stopScreenContext()
  await share.stopScreenShare()
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('remote video capture and JPEG fallback pacing', () => {
  it('runs manual and session feeds independently on one capture and only pauses the relay during RTC', async () => {
    await Promise.all([share.startScreenShare(), share.getScreenStream(id)])
    expect(display).toHaveBeenCalledTimes(1)
    expect(display).toHaveBeenCalledWith(expect.objectContaining({ video: expect.objectContaining({ frameRate: { ideal: 30, max: 30 } }) }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(posts(relayPath)).toHaveLength(5)
    expect(posts(manualPath)).toHaveLength(1)
    expect(canvas.width).toBe(1280)
    share.pauseRemoteFrameUpload(true)
    await vi.advanceTimersByTimeAsync(8000)
    expect(posts(manualPath)).toHaveLength(9)
    expect(canvas.toDataURL).toHaveBeenCalledTimes(14) // no wasted relay encode
    share.pauseRemoteFrameUpload(false)
    await vi.advanceTimersByTimeAsync(400)
    expect(posts(relayPath)).toHaveLength(7)
    share.releaseRemoteScreen()
    await vi.advanceTimersByTimeAsync(1000)
    expect(posts(relayPath)).toHaveLength(7)
    expect(posts(manualPath)).toHaveLength(10)
    expect(stop).not.toHaveBeenCalled()
  })

  it('sends remote-only frames only to the verified session, dropping samples under backpressure', async () => {
    useSettingsStore.getState().setPermissions({ screenShare: false })
    let landed!: () => void
    request.mockImplementationOnce(() => new Promise(resolve => { landed = () => resolve({ ok: true }) }))
    expect(await share.getScreenStream(id)).toBe(stream)
    await vi.advanceTimersByTimeAsync(2000)
    expect(posts(relayPath)).toHaveLength(1)
    landed()
    await vi.advanceTimersByTimeAsync(200)
    expect(posts(relayPath)).toHaveLength(2)
    share.releaseRemoteScreen()
    await vi.advanceTimersByTimeAsync(1000)
    expect(stop).toHaveBeenCalledOnce()
    expect(request.mock.calls.some(([path]) => path === manualPath)).toBe(false)
  })

  it('a late display permission result cannot revive a stopped capture', async () => {
    let grant!: () => void
    display.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(stream) }))
    const pending = share.getScreenStream(id)
    share.releaseRemoteScreen()
    grant()
    expect(await pending).toBeNull()
    expect(stop).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2000)
    expect(posts(relayPath)).toHaveLength(0)
    expect(posts(manualPath)).toHaveLength(0)
  })

  it('an unchanged screen has one vision timer and does not compete with a remote session', async () => {
    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
    startScreenContext()
    await vi.advanceTimersByTimeAsync(18_000)
    expect(canvas.toDataURL).toHaveBeenCalledTimes(6)
    expect(posts(relayPath)).toHaveLength(0)
    expect(posts(manualPath)).toHaveLength(0)
    await share.getScreenStream(id)
    share.pauseRemoteFrameUpload(true)
    await vi.advanceTimersByTimeAsync(18_000)
    expect(canvas.toDataURL).toHaveBeenCalledTimes(6)
    expect(display).toHaveBeenCalledTimes(1)
    share.releaseRemoteScreen()
    stopScreenContext()
    expect(stop).toHaveBeenCalledOnce()
  })
})
