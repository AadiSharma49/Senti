import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioCapture } from '../audioCapture'

function mic(id: string) {
  const track = {
    label: id, readyState: 'live', muted: false, enabled: true,
    onended: null as (() => void) | null, onmute: null as (() => void) | null, onunmute: null as (() => void) | null,
    stop: vi.fn(), getSettings: () => ({ deviceId: id }),
  }
  return { track, stream: { getTracks: () => [track], getAudioTracks: () => [track] } }
}

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const open = vi.fn()
const enumerate = vi.fn()
const resume = vi.fn()
const close = vi.fn()
const processor = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null }
const source = { connect: vi.fn(), disconnect: vi.fn() }
const silence = { inputBuffer: { length: 2048, getChannelData: () => new Float32Array(2048) } } as unknown as AudioProcessingEvent
let capture: AudioCapture

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.resetAllMocks()
  const prefs = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: prefs.get.bind(prefs), setItem: prefs.set.bind(prefs), removeItem: prefs.delete.bind(prefs) })
  enumerate.mockResolvedValue([])
  close.mockResolvedValue(undefined)
  resume.mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open, enumerateDevices: enumerate } })
  vi.stubGlobal('AudioContext', class {
    state = 'suspended'
    sampleRate = 44100
    createMediaStreamSource = () => source
    createScriptProcessor = () => processor
    resume = resume
    close = close
  })
  capture = new AudioCapture()
})
afterEach(() => {
  capture.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('microphone inventory', () => {
  it('times out a hung enumeration and returns fresh devices before the old query finishes', async () => {
    const stale = [{ kind: 'audioinput', deviceId: 'old', label: 'Old mic' }]
    const waiting = pending<typeof stale>()
    enumerate.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce([
      { kind: 'audioinput', deviceId: 'new', label: 'New mic' },
    ])
    const settled = vi.fn()
    void AudioCapture.inventory().then(settled)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled.mock.calls).toEqual([[{ inputs: [], windowsDefault: null, unavailable: true }]])

    const fresh = await AudioCapture.inventory()
    expect(vi.getTimerCount()).toBe(0)
    waiting.resolve(stale)
    await vi.advanceTimersByTimeAsync(0)
    expect(fresh).toEqual({ inputs: [{ id: 'new', label: 'New mic' }], windowsDefault: null })
    expect(settled.mock.calls).toEqual([[{ inputs: [], windowsDefault: null, unavailable: true }]])
  })

  it('returns an available empty inventory when no devices are listed', async () => {
    enumerate.mockResolvedValueOnce([])
    await expect(AudioCapture.inventory()).resolves.toStrictEqual({ inputs: [], windowsDefault: null })
  })

  it('clears its deadline when enumeration fails before the timeout', async () => {
    enumerate.mockRejectedValueOnce(new Error('driver reset'))
    await expect(AudioCapture.inventory()).resolves.toEqual({ inputs: [], windowsDefault: null, unavailable: true })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('live microphone loss', () => {
  it('counts silent frames as delivery, reports a stall once, and rearms for the next stream', async () => {
    const a = mic('a'), b = mic('b')
    open.mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream)
    const lost = vi.fn()
    capture.onDeviceLost(lost)
    await capture.start()
    expect(capture.getActiveDeviceId()).toBe('a')
    const staleEnded = a.track.onended!
    const staleFrame = processor.onaudioprocess!
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(4_900)
      staleFrame(silence)
    }
    await vi.advanceTimersByTimeAsync(4_999)
    expect(lost).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(lost).toHaveBeenCalledTimes(1)
    expect(a.track.stop).toHaveBeenCalledOnce()
    expect(a.track.onended).toBeNull()
    expect(capture.getActiveDeviceId()).toBeNull()

    await capture.start()
    staleEnded()
    staleFrame(silence)
    expect(lost).toHaveBeenCalledTimes(1)
    b.track.onended!()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(lost).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports only sustained source mute transitions, even while silent frames keep arriving', async () => {
    const { track, stream } = mic('desk')
    open.mockResolvedValue(stream)
    const muted = vi.fn(), lost = vi.fn()
    capture.onSourceMuted(muted)
    capture.onDeviceLost(lost)
    await capture.start()
    track.muted = true
    track.onmute!()
    await vi.advanceTimersByTimeAsync(4_999)
    track.muted = false
    track.onunmute!()
    expect(muted).not.toHaveBeenCalled()

    track.muted = true
    track.onmute!()
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      processor.onaudioprocess!(silence)
    }
    await vi.advanceTimersByTimeAsync(999)
    expect(muted).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(muted.mock.calls).toEqual([[true]])
    await vi.advanceTimersByTimeAsync(10_000) // no frames while muted is not loss either
    expect(lost).not.toHaveBeenCalled()
    track.muted = false
    track.onunmute!()
    expect(muted.mock.calls).toEqual([[true], [false]])
    expect(open).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(lost).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(lost).toHaveBeenCalledOnce()
  })

  it('treats an initially muted track ending as loss and ignores its old handlers after restart', async () => {
    const a = mic('a'), b = mic('b')
    a.track.muted = b.track.muted = true
    open.mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream)
    const muted = vi.fn(), lost = vi.fn()
    const unsubscribe = capture.onSourceMuted(muted)
    capture.onDeviceLost(lost)
    await capture.start()
    const stale = a.track.onunmute!
    await vi.advanceTimersByTimeAsync(5_000)
    expect(muted.mock.calls).toEqual([[true]])
    a.track.readyState = 'ended'
    a.track.onended!()
    expect(lost).toHaveBeenCalledOnce()
    expect(a.track.onmute).toBeNull()
    expect(a.track.onunmute).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    await capture.start()
    a.track.muted = false
    stale()
    expect(muted.mock.calls).toEqual([[true]])
    unsubscribe()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(muted.mock.calls).toEqual([[true]])
    expect(capture.getActiveDeviceId()).toBe('b')
  })

  it('does not report a frame stall or source mute for a disabled live track', async () => {
    const { track, stream } = mic('desk')
    track.enabled = false
    open.mockResolvedValue(stream)
    const muted = vi.fn(), lost = vi.fn()
    capture.onSourceMuted(muted)
    capture.onDeviceLost(lost)
    await capture.start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(lost).not.toHaveBeenCalled()
    expect(muted).not.toHaveBeenCalled()
    expect(track.enabled).toBe(false)
    track.onended!()
    expect(lost).toHaveBeenCalledOnce()
  })

  it('settles a stopped open immediately and discards its late stream', async () => {
    const late = mic('stale'), fresh = mic('fresh')
    const waiting = pending<typeof late.stream>()
    open.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(fresh.stream)
    const stopped = expect(capture.start({ deviceId: 'stale' })).rejects.toMatchObject({ name: 'AbortError' })
    capture.stop()
    await stopped
    expect(capture.getStatus().state).toBe('idle')
    await capture.start()
    waiting.resolve(late.stream)
    await vi.advanceTimersByTimeAsync(0)
    expect(late.track.stop).toHaveBeenCalledOnce()
    expect(fresh.track.stop).not.toHaveBeenCalled()
    expect(capture.getActiveDeviceId()).toBe('fresh')
  })

  it('cleans up a superseded suspended graph and ignores its eventual resume', async () => {
    const a = mic('a'), b = mic('b')
    const waiting = pending<void>()
    open.mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream)
    resume.mockReturnValueOnce(waiting.promise)
    const superseded = expect(capture.start()).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(resume).toHaveBeenCalledOnce()
    await capture.start({ deviceId: 'b' })
    await superseded
    expect(a.track.stop).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(processor.disconnect).toHaveBeenCalledOnce()
    expect(source.disconnect).toHaveBeenCalledOnce()
    waiting.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(capture.getActiveDeviceId()).toBe('b')
    expect(a.track.onended).toBeNull()
  })

  it('releases the entire graph on resume failure and permits a clean retry', async () => {
    const a = mic('a'), b = mic('b')
    open.mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream)
    resume.mockRejectedValueOnce(new Error('resume failed'))
    await expect(capture.start()).rejects.toThrow('resume failed')
    expect(a.track.stop).toHaveBeenCalledOnce()
    expect(processor.onaudioprocess).toBeNull()
    expect(processor.disconnect).toHaveBeenCalledOnce()
    expect(source.disconnect).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await capture.start()
    expect(capture.getActiveDeviceId()).toBe('b')
  })

  it('times out a stuck reopen, including a provisional fallback held during relabeling', async () => {
    AudioCapture.chooseMic('saved', 'Desk')
    const fallback = mic('default'), late = mic('new-id')
    const waiting = pending<typeof late.stream>()
    enumerate.mockResolvedValueOnce([]).mockResolvedValueOnce([{ kind: 'audioinput', deviceId: 'new-id', label: 'Desk' }])
    open.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce(fallback.stream).mockReturnValueOnce(waiting.promise)
    const result = expect(capture.start()).rejects.toThrow(/timed out/i)
    await vi.advanceTimersByTimeAsync(30_000)
    await result
    expect(fallback.track.stop).toHaveBeenCalledOnce()
    waiting.resolve(late.stream)
    await vi.advanceTimersByTimeAsync(0)
    expect(late.track.stop).toHaveBeenCalledOnce()
    expect(AudioCapture.preferredDeviceId()).toBe('saved')
    expect(capture.getStatus().state).toBe('error')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('falls back after a relabeled device fails without overwriting the saved choice', async () => {
    AudioCapture.chooseMic('saved', 'Desk')
    enumerate.mockResolvedValue([{ kind: 'audioinput', deviceId: 'new-id', label: 'Desk' }])
    open.mockRejectedValueOnce(new Error('device busy')).mockResolvedValueOnce(mic('built-in').stream)
    await capture.start()
    expect(open.mock.calls).toEqual([[{ audio: { deviceId: { exact: 'new-id' } } }], [{ audio: true }]])
    expect(capture.getStatus().fallbackFrom).toBe('Desk')
    expect(capture.getActiveDeviceId()).toBe('built-in')
    expect(AudioCapture.preferredDeviceId()).toBe('saved')
  })

  it('does not fallback after permission denial, or for an explicit exact-device test', async () => {
    AudioCapture.chooseMic('saved', 'Desk')
    open.mockRejectedValueOnce({ name: 'NotAllowedError' }).mockRejectedValueOnce(new Error('missing'))
    await expect(capture.start()).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(capture.getStatus().error).toContain('permission denied')
    await expect(capture.start({ deviceId: 'picker' })).rejects.toThrow('missing')
    expect(open.mock.calls).toEqual([[{ audio: { deviceId: { exact: 'saved' } } }], [{ audio: { deviceId: { exact: 'picker' } } }]])
    expect(vi.getTimerCount()).toBe(0)
  })
})
