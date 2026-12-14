import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'
import * as share from '../screenShare'

const request = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: request }))

const SCREEN_PATH = '/api/device/screen'
const OK = { ok: true, status: 200, data: null }
const FRAME = 'data:image/jpeg;base64,frame'
const track = { stop: vi.fn(), addEventListener: vi.fn() }
const audio = { stop: vi.fn() }
const stream = { getVideoTracks: () => [track], getTracks: () => [track, audio] }
const display = vi.fn(async () => stream)
const jpeg = vi.fn(() => FRAME)
const keepAwake = vi.fn()
const tick = (ms = 1000) => vi.advanceTimersByTimeAsync(ms)
const setPermission = (screenShare: boolean) => useSettingsStore.getState().setPermissions({ screenShare })
const methods = () => request.mock.calls.filter(([path]) => path === SCREEN_PATH).map(([, opts]) => opts.method)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  request.mockReset().mockResolvedValue(OK)
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('senti', { keepAwake })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: display } })
  vi.stubGlobal('document', {
    createElement: (tag: string) => tag === 'canvas'
      ? { getContext: () => ({ drawImage: vi.fn() }), toDataURL: jpeg }
      : { videoWidth: 1920, videoHeight: 1080, play: async () => {} },
  })
})

afterEach(async () => {
  await share.stopScreenShare()
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('live manual screen sharing permission', () => {
  it('does not open display capture without permission', async () => {
    setPermission(false)
    expect(await share.startScreenShare()).toBe(false)
    await tick(3000)
    expect(display).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('stops locally at once and marks the feed cold after a dispatched POST settles', async () => {
    const auth = deferred<void>()
    const onShare = vi.fn()
    const onCapture = vi.fn()
    const unshare = share.onScreenShareChange(onShare)
    const uncapture = share.onScreenCaptureChange(onCapture)
    let viewerLive = false
    request.mockImplementation(async (_path, { method }) => {
      if (method === 'POST') await auth.promise
      viewerLive = method === 'POST'
      return OK
    })
    try {
      expect(await share.startScreenShare()).toBe(true)
      await tick()
      expect(methods()).toEqual(['POST'])
      setPermission(false)
      expect(track.stop).toHaveBeenCalledOnce()
      expect(audio.stop).toHaveBeenCalledOnce()
      expect(keepAwake).toHaveBeenLastCalledWith(false, 'screenShare')
      expect(onShare).toHaveBeenLastCalledWith(false)
      expect(onCapture).toHaveBeenLastCalledWith(false)

      setPermission(true) // permission alone must not resume sharing
      await tick(3000)
      expect(jpeg).toHaveBeenCalledOnce()
      expect(display).toHaveBeenCalledOnce()
      expect(methods()).toEqual(['POST'])
      auth.resolve(undefined)
      await tick(0)
      expect(methods()).toEqual(['POST', 'DELETE'])
      expect(viewerLive).toBe(false)
    } finally {
      auth.resolve(undefined)
      unshare()
      uncapture()
    }
  })

  it('stops capture even when cleanup is unconfirmed and retries the cleanup once', async () => {
    request.mockImplementation(async (_path, { method }) => method === 'DELETE' ? { ok: false, status: 503 } : OK)
    expect(await share.startScreenShare()).toBe(true)
    await tick()
    expect(await share.stopManualScreenShare()).toBe(false)
    expect(track.stop).toHaveBeenCalledOnce()
    expect(methods()).toEqual(['POST', 'DELETE', 'DELETE'])
    await tick(3000)
    expect(methods()).toEqual(['POST', 'DELETE', 'DELETE'])
  })

  it('does not let a pending cleanup mark a newly started share cold', async () => {
    const oldPost = deferred<typeof OK>()
    const cleanup = deferred<typeof OK>()
    request.mockReturnValueOnce(oldPost.promise).mockReturnValueOnce(cleanup.promise)
    expect(await share.startScreenShare()).toBe(true)
    try {
      await tick()
      setPermission(false)
      setPermission(true)
      expect(await share.startScreenShare()).toBe(true)
      oldPost.resolve(OK)
      await tick(3000)
      expect(methods()).toEqual(['POST', 'DELETE'])
      cleanup.resolve(OK)
      await tick()
      expect(methods()).toEqual(['POST', 'DELETE', 'POST'])
    } finally {
      oldPost.resolve(OK)
      cleanup.resolve(OK)
    }
  })

  it.each(['granted', 'denied'])('discards a late %s display result even if permission comes back', async (result) => {
    const picker = deferred<typeof stream>()
    display.mockReturnValueOnce(picker.promise)
    const starting = share.startScreenShare()
    expect(display).toHaveBeenCalledOnce()
    setPermission(false)
    setPermission(true)
    if (result === 'granted') picker.resolve(stream)
    else picker.reject(new Error('Display unavailable'))
    expect(await starting).toBe(false)
    expect(display).toHaveBeenCalledOnce() // no fallback picker after a denial
    expect(track.stop).toHaveBeenCalledTimes(result === 'granted' ? 1 : 0)
    expect(audio.stop).toHaveBeenCalledTimes(result === 'granted' ? 1 : 0)
    expect(keepAwake).not.toHaveBeenCalled()
    await tick(3000)
    expect(methods()).not.toContain('POST')
  })

  it('revokes the account-wide feed during a verified session, even with a manual frame in flight', async () => {
    useSettingsStore.getState().setPermissions({ remoteControl: true })
    const pending = deferred<typeof OK>()
    request.mockImplementation((url, opts) =>
      url === SCREEN_PATH && opts.method === 'POST' ? pending.promise : Promise.resolve(OK))
    expect(await share.startScreenShare()).toBe(true)
    await tick()
    expect(methods()).toEqual(['POST'])
    expect(await share.getScreenStream('verified-session')).toBe(stream)
    setPermission(false)
    setPermission(true) // still requires a new explicit manual start
    await tick(2000)
    expect(display).toHaveBeenCalledOnce()
    expect(track.stop).not.toHaveBeenCalled()
    expect(methods()).toEqual(['POST'])
    expect(request).toHaveBeenCalledWith('/api/device/remote/screen?id=verified-session', { method: 'POST', body: { data: FRAME } })
    pending.resolve(OK)
    await tick(0)
    expect(methods()).toEqual(['POST', 'DELETE'])

    share.releaseRemoteScreen()
    expect(track.stop).toHaveBeenCalledOnce()
    await tick(3000)
    expect(methods()).toEqual(['POST', 'DELETE'])
  })

  it('keeps an independent vision capture and rejects a stale manual start on that capture', async () => {
    const picker = deferred<typeof stream>()
    display.mockReturnValueOnce(picker.promise)
    share.setContextCapture(() => true)
    const still = share.contextStill()
    const revoked = share.startScreenShare()
    setPermission(false)
    setPermission(true)
    const fresh = share.startScreenShare()
    picker.resolve(stream)
    expect(await still).toBe(FRAME)
    expect(await revoked).toBe(false)
    expect(await fresh).toBe(true)
    await tick()
    expect(methods()).toContain('POST')

    setPermission(false)
    expect(track.stop).not.toHaveBeenCalled()
    expect(await share.contextStill()).toBe(FRAME)
    expect(display).toHaveBeenCalledOnce()
    await tick(3000)
    expect(methods().filter(method => method === 'POST')).toHaveLength(1)
  })
})
