import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../api', () => ({ api: vi.fn(async () => ({ ok: true })) }))
let share: typeof import('../screenShare')
const lowResourceMode = vi.fn()

class Track {
  applyConstraints(_constraints?: MediaTrackConstraints): Promise<void> { return Promise.resolve() }
  getSettings(): MediaTrackSettings { return {} }
  getConstraints(): MediaTrackConstraints { return {} }
  addEventListener = vi.fn()
  stop = vi.fn()
}
const track = new Track()
const stream = { getTracks: () => [track], getVideoTracks: () => [track] }
const display = vi.fn(async (_options: DisplayMediaStreamOptions) => stream)
const videoAt = (fps: number) => expect.objectContaining({ frameRate: { ideal: fps, max: fps } })

beforeEach(async () => {
  vi.resetModules() // each case starts with a fresh renderer profile
  share = await import('../screenShare')
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('senti', { lowResourceMode: lowResourceMode.mockReset().mockResolvedValue(true) })
  vi.stubGlobal('MediaStreamTrack', Track)
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: display } })
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'canvas'
    ? { getContext: () => ({ drawImage: vi.fn() }), toDataURL: () => 'jpeg' }
    : { videoWidth: 1280, videoHeight: 720, play: async () => {} } })
})
afterEach(async () => {
  await share.stopScreenShare()
  await share.setQuality('balanced')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('uses one low-rate source for stills and restores the selected preset for RTC and manual shares', async () => {
  const apply = vi.spyOn(track, 'applyConstraints')
  const indicator = vi.fn()
  const unsubscribe = share.onScreenCaptureChange(indicator)
  try {
    expect(await share.contextStill()).toBeNull()
    expect(display).not.toHaveBeenCalled()
    share.setContextCapture(true)
    expect(await share.contextStill()).toBe('jpeg')
    expect(display).toHaveBeenCalledWith({ video: videoAt(1), audio: true })
    expect(indicator).toHaveBeenLastCalledWith(true)

    await share.setQuality('smooth')
    expect(apply).toHaveBeenLastCalledWith(videoAt(1))
    expect(await share.getScreenStream()).toBe(stream)
    expect(apply).toHaveBeenLastCalledWith({ width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 60, max: 60 } })
    share.releaseRemoteScreen()
    await vi.advanceTimersByTimeAsync(0)
    expect(apply).toHaveBeenLastCalledWith(videoAt(1))
    expect(indicator).toHaveBeenLastCalledWith(true)

    expect(await share.startScreenShare()).toBe(true)
    expect(apply).toHaveBeenLastCalledWith(videoAt(60))
    await share.getScreenStream()
    share.releaseRemoteScreen()
    await share.contextStill()
    expect(apply).toHaveBeenLastCalledWith(videoAt(60)) // manual owner remains
    expect(display).toHaveBeenCalledTimes(1)
    await share.stopScreenShare()
    expect(indicator).toHaveBeenLastCalledWith(false)
  } finally { unsubscribe() }
})

it('reconciles a pending low-rate grant, and serializes an in-flight downgrade before a new owner', async () => {
  let grant!: () => void
  display.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(stream) }))
  const apply = vi.spyOn(track, 'applyConstraints')
  share.setContextCapture(true)
  const still = share.contextStill()
  await vi.advanceTimersByTimeAsync(0)
  expect(display).toHaveBeenCalledWith({ video: videoAt(1), audio: true })
  const rtc = share.getScreenStream()
  await share.setQuality('sharp')
  grant()
  expect(await rtc).toBe(stream)
  expect(await still).toBeNull()
  expect(apply).toHaveBeenLastCalledWith(videoAt(60))

  let finish!: () => void
  apply.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  share.releaseRemoteScreen()
  await vi.advanceTimersByTimeAsync(0)
  expect(apply).toHaveBeenLastCalledWith(videoAt(1))
  const manual = share.startScreenShare()
  await vi.advanceTimersByTimeAsync(0)
  expect(apply).toHaveBeenCalledTimes(2)
  finish()
  expect(await manual).toBe(true)
  expect(apply).toHaveBeenLastCalledWith(videoAt(60))
  expect(display).toHaveBeenCalledTimes(1)
})

it('does not open for a stale still across stop/start while the profile is pending', async () => {
  let decide!: (low: boolean) => void
  lowResourceMode.mockImplementationOnce(() => new Promise(resolve => { decide = resolve }))
  share.setContextCapture(true)
  const stale = share.contextStill()
  await share.stopScreenShare()
  share.setContextCapture(true)
  decide(false)
  expect(await stale).toBeNull()
  expect(display).not.toHaveBeenCalled()
  expect(await share.contextStill()).toBe('jpeg')
  expect(display).toHaveBeenCalledWith({ video: videoAt(30), audio: true }) // normal profile
})

it('tries to clear the still cap if the source rejects the interactive preset', async () => {
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValueOnce(new Error('unsupported preset'))
  share.setContextCapture(true)
  await share.contextStill()
  expect(await share.getScreenStream()).toBe(stream)
  expect(apply).toHaveBeenNthCalledWith(1, videoAt(30))
  expect(apply).toHaveBeenNthCalledWith(2)
  expect(display).toHaveBeenCalledTimes(1)
})

it.each(['manual', 'remote'] as const)('keeps the context owner and retries failed %s promotion without a picker', async kind => {
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValue(new Error('locked'))
  const sharing = vi.fn()
  share.onScreenShareChange(sharing)
  const claim = () => kind === 'remote' ? share.getScreenStream() : share.startScreenShare()
  share.setContextCapture(true)
  expect(await share.contextStill()).toBe('jpeg')

  expect(await claim()).toBe(kind === 'remote' ? null : false)
  expect(apply).toHaveBeenNthCalledWith(1, videoAt(30))
  expect(apply).toHaveBeenNthCalledWith(2)
  expect(sharing).not.toHaveBeenCalledWith(true)
  await vi.advanceTimersByTimeAsync(2000)
  expect((await import('../api')).api).not.toHaveBeenCalled()
  expect(await share.contextStill()).toBe('jpeg')
  expect(track.stop).not.toHaveBeenCalled()

  apply.mockResolvedValue(undefined)
  vi.spyOn(track, 'getSettings').mockReturnValue({ frameRate: 15 }) // a negotiated hardware limit
  expect(await claim()).toBe(kind === 'remote' ? stream : true)
  expect(apply).toHaveBeenNthCalledWith(3, videoAt(30))
  expect(sharing).toHaveBeenLastCalledWith(true)
  expect(display).toHaveBeenCalledTimes(1)
})

it.each(['settings', 'constraints'] as const)('does not promote a track while its %s still report the background cap', async readback => {
  const apply = vi.spyOn(track, 'applyConstraints') // resolves, but initially has no effect
  const settings = vi.spyOn(track, 'getSettings')
  const constraints = vi.spyOn(track, 'getConstraints')
  if (readback === 'settings') settings.mockReturnValue({ frameRate: 1 })
  else constraints.mockReturnValue({ frameRate: { max: 1 } })
  share.setContextCapture(true)
  await share.contextStill()
  expect(await share.getScreenStream()).toBeNull()
  expect(apply).toHaveBeenNthCalledWith(2) // tried clearing the cap too

  settings.mockReturnValue({ frameRate: 24 })
  constraints.mockReturnValue({})
  expect(await share.getScreenStream()).toBe(stream)
  expect(apply).toHaveBeenNthCalledWith(3, videoAt(30))
  expect(display).toHaveBeenCalledTimes(1)
})

it('does not let a released claim cancel a new owner when its promotion fails late', async () => {
  share.setContextCapture(true)
  await share.contextStill()
  let reject!: () => void
  const apply = vi.spyOn(track, 'applyConstraints')
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    .mockRejectedValueOnce(new Error('cannot clear'))
  const stale = share.getScreenStream()
  await vi.advanceTimersByTimeAsync(0)
  share.releaseRemoteScreen()
  const next = share.getScreenStream()
  reject()
  expect(await stale).toBeNull()
  expect(await next).toBe(stream)
  expect(apply).toHaveBeenNthCalledWith(3, videoAt(30))
  expect(display).toHaveBeenCalledTimes(1)
})

it('keeps an interactive share when a quality change is rejected', async () => {
  vi.spyOn(track, 'getSettings').mockReturnValue({ frameRate: 1 }) // not an imposed context cap
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValue(new Error('fixed source'))
  expect(await share.startScreenShare()).toBe(true)
  await share.setQuality('sharp')
  expect(await share.getScreenStream()).toBe(stream)
  expect(apply).not.toHaveBeenCalledWith() // no reason to clear existing settings
  share.releaseRemoteScreen()
  await vi.advanceTimersByTimeAsync(1000)
  expect((await import('../api')).api).toHaveBeenCalledWith('/api/device/screen', expect.objectContaining({ method: 'POST' }))
  expect(display).toHaveBeenCalledTimes(1)
})

it('keeps a share usable when live track constraints are unavailable', async () => {
  vi.stubGlobal('MediaStreamTrack', class {})
  Object.defineProperty(track, 'applyConstraints', { configurable: true, value: undefined })
  try {
    share.setContextCapture(true)
    expect(await share.contextStill()).toBe('jpeg')
    expect(display).toHaveBeenCalledWith({ video: videoAt(30), audio: true })
    expect(await share.getScreenStream()).toBe(stream)
    expect(display).toHaveBeenCalledTimes(1)
  } finally { Reflect.deleteProperty(track, 'applyConstraints') }
})
