import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../api', () => ({ api: vi.fn(async () => ({ ok: true })) }))
let share: typeof import('../screenShare')
const lowResourceMode = vi.fn()

const maxFps = (rate: MediaTrackConstraints['frameRate']) => typeof rate === 'number' ? rate : rate?.max
class Track {
  fps = 30
  applyConstraints(constraints?: MediaTrackConstraints): Promise<void> {
    this.fps = maxFps(constraints?.frameRate) ?? 30
    return Promise.resolve()
  }
  getSettings(): MediaTrackSettings { return { frameRate: this.fps } }
  getConstraints(): MediaTrackConstraints { return {} }
  addEventListener = vi.fn()
  stop = vi.fn()
}
const track = new Track()
const stream = { getTracks: () => [track], getVideoTracks: () => [track] }
const display = vi.fn(async (options: DisplayMediaStreamOptions) => {
  if (typeof options.video === 'object') track.fps = maxFps(options.video.frameRate) ?? 30
  return stream
})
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
    expect(display).toHaveBeenCalledWith({ video: videoAt(30), audio: true })
    expect(track.fps).toBe(1)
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

it('reconciles a pending context grant, and serializes an in-flight downgrade before a new owner', async () => {
  let grant!: () => void
  display.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(stream) }))
  const apply = vi.spyOn(track, 'applyConstraints')
  share.setContextCapture(true)
  const still = share.contextStill()
  await vi.advanceTimersByTimeAsync(0)
  expect(display).toHaveBeenCalledWith({ video: videoAt(30), audio: true })
  const rtc = share.getScreenStream()
  await share.setQuality('sharp')
  grant()
  expect(await rtc).toBe(stream)
  expect(await still).toBeNull()
  expect(apply).toHaveBeenLastCalledWith(videoAt(60))

  let finish!: () => void
  apply.mockImplementationOnce(() => new Promise(resolve => { finish = () => { track.fps = 1; resolve() } }))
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
  share.setContextCapture(true)
  await share.contextStill()
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValueOnce(new Error('unsupported preset'))
  expect(await share.getScreenStream()).toBe(stream)
  expect(apply).toHaveBeenNthCalledWith(1, videoAt(30))
  expect(apply).toHaveBeenNthCalledWith(2)
  expect(display).toHaveBeenCalledTimes(1)
})

it.each(['manual', 'remote'] as const)('keeps the context owner and retries failed %s promotion without a picker', async kind => {
  const sharing = vi.fn()
  share.onScreenShareChange(sharing)
  const claim = () => kind === 'remote' ? share.getScreenStream() : share.startScreenShare()
  share.setContextCapture(true)
  expect(await share.contextStill()).toBe('jpeg')
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValue(new Error('locked'))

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
  share.setContextCapture(true)
  await share.contextStill()
  const apply = vi.spyOn(track, 'applyConstraints').mockResolvedValue(undefined) // resolves but has no effect
  const settings = vi.spyOn(track, 'getSettings').mockReturnValue({})
  const constraints = vi.spyOn(track, 'getConstraints')
  if (readback === 'settings') settings.mockReturnValue({ frameRate: 1 })
  else constraints.mockReturnValue({ frameRate: { max: 1 } })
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

it('does not retry a viewer’s rejected sharp preset on manual-share context stills', async () => {
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValue(new Error('fixed at open'))
  expect(await share.startScreenShare()).toBe(true)
  share.setContextCapture(true)
  expect(await share.contextStill()).toBe('jpeg')
  expect(await share.getScreenStream()).toBe(stream)
  await share.setQuality('sharp')
  expect(apply).toHaveBeenCalledWith(videoAt(60))
  share.releaseRemoteScreen()

  expect(await share.contextStill()).toBe('jpeg')
  expect(await share.contextStill()).toBe('jpeg')
  await share.setQuality('sharp') // re-announcing the same selection isn't a retry
  expect(apply).toHaveBeenCalledTimes(1)
  expect(track.fps).toBe(30)
  expect(display).toHaveBeenCalledTimes(1)

  await share.setQuality('balanced') // already the track’s opening mode
  await share.setQuality('sharp')
  expect(apply).toHaveBeenNthCalledWith(2, videoAt(60))
  expect(await share.contextStill()).toBe('jpeg')
  expect(apply).toHaveBeenCalledTimes(2)
})

it('still attempts promotion when a real background cap follows a rejected quality change', async () => {
  expect(await share.getScreenStream()).toBe(stream)
  share.setContextCapture(true)
  const apply = vi.spyOn(track, 'applyConstraints').mockRejectedValueOnce(new Error('unsupported sharp preset'))
  await share.setQuality('sharp')
  share.releaseRemoteScreen()
  expect(await share.contextStill()).toBe('jpeg')
  expect(track.fps).toBe(1)

  apply.mockRejectedValue(new Error('locked at 1 fps'))
  expect(await share.getScreenStream()).toBeNull()
  expect(apply).toHaveBeenNthCalledWith(3, videoAt(60))
  expect(apply).toHaveBeenNthCalledWith(4) // also tried clearing the cap
  expect(await share.contextStill()).toBe('jpeg')
  expect(display).toHaveBeenCalledTimes(1)
})

it.each(['reject', 'ignore', 'echo'] as const)('keeps sampling without renegotiating a fixed-at-open source (%s)', async behavior => {
  const apply = vi.spyOn(track, 'applyConstraints')
  if (behavior === 'reject') apply.mockRejectedValue(new Error('fixed at open'))
  else apply.mockResolvedValue(undefined)
  if (behavior === 'echo') vi.spyOn(track, 'getConstraints').mockImplementation(() => apply.mock.lastCall?.[0] ?? {})
  await share.setQuality('sharp')
  share.setContextCapture(true)
  expect(await share.contextStill()).toBe('jpeg')
  expect(await share.contextStill()).toBe('jpeg')
  expect(apply).toHaveBeenCalledWith(videoAt(1))
  expect(track.getSettings().frameRate).toBe(60)
  expect(await share.getScreenStream()).toBe(stream)
  share.releaseRemoteScreen()
  expect(await share.contextStill()).toBe('jpeg')
  expect(await share.startScreenShare()).toBe(true)
  expect(apply).toHaveBeenCalledTimes(1) // neither another cap nor a spurious promotion
  expect(display).toHaveBeenCalledTimes(1)
})

async function lockContextSource(initialCalls = 1): Promise<void> {
  share.setContextCapture(true)
  expect(await share.contextStill()).toBe('jpeg')
  expect(track.fps).toBe(1)
  vi.spyOn(track, 'applyConstraints').mockRejectedValue(new Error('rate locked after downgrade'))
  expect(await share.getScreenStream()).toBeNull()
  expect(await share.contextStill()).toBe('jpeg')
  expect(display).toHaveBeenCalledTimes(initialCalls) // no background picker, even after failed promotion
}

it.each([true, false])('retains the original on denial and recovers with its successful audio flag (%s)', async audio => {
  if (!audio) display.mockRejectedValueOnce(new DOMException('Audio unsupported', 'NotSupportedError'))
  const initialCalls = audio ? 1 : 2
  await lockContextSource(initialCalls)
  expect(display).toHaveBeenLastCalledWith({ video: videoAt(30), audio })
  const ended = track.addEventListener.mock.calls[0][1]
  display.mockRejectedValueOnce(new DOMException('Picker canceled', 'NotAllowedError'))
  expect(await share.startScreenShare()).toBe(false)
  expect(display).toHaveBeenCalledTimes(initialCalls + 1) // never retry a denial
  expect(track.stop).not.toHaveBeenCalled()
  expect(await share.contextStill()).toBe('jpeg')

  const freshTrack = new Track()
  const fresh = { getTracks: () => [freshTrack], getVideoTracks: () => [freshTrack] }
  display.mockResolvedValueOnce(fresh)
  const [rtc, manual] = await Promise.all([share.getScreenStream(), share.startScreenShare()])
  expect(rtc).toBe(fresh)
  expect(manual).toBe(true)
  expect(display).toHaveBeenLastCalledWith({ video: videoAt(30), audio })
  expect(display).toHaveBeenCalledTimes(initialCalls + 2)
  expect(track.stop).toHaveBeenCalledOnce()
  ended() // stale OS event cannot end the newly authorized session
  expect(freshTrack.stop).not.toHaveBeenCalled()
})

it('rejects a fresh but still hard-capped grant without retiring the context source', async () => {
  await lockContextSource()
  const fresh = new Track()
  vi.spyOn(fresh, 'getConstraints').mockReturnValue({ frameRate: { max: 1 } })
  display.mockResolvedValueOnce({ getTracks: () => [fresh], getVideoTracks: () => [fresh] })
  expect(await share.getScreenStream()).toBeNull()
  expect(fresh.stop).toHaveBeenCalledOnce()
  expect(track.stop).not.toHaveBeenCalled()
  expect(await share.contextStill()).toBe('jpeg')
  expect(display).toHaveBeenCalledTimes(2)
})

it.each(['stop', 'release', 'retain manual'] as const)('handles a late recovery grant after %s', async action => {
  await lockContextSource()
  const fresh = new Track()
  let grant!: () => void
  display.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve({ getTracks: () => [fresh], getVideoTracks: () => [fresh] }) }))
  const pending = share.getScreenStream()
  await vi.advanceTimersByTimeAsync(0)
  const manual = action === 'retain manual' ? share.startScreenShare() : false
  if (action === 'stop') await share.stopScreenShare()
  else share.releaseRemoteScreen()
  grant()
  expect(await pending).toBeNull()
  expect(await manual).toBe(action === 'retain manual')
  expect(fresh.stop).toHaveBeenCalledTimes(action === 'retain manual' ? 0 : 1)
  expect(track.stop).toHaveBeenCalledTimes(action === 'release' ? 0 : 1)
  expect(await share.contextStill()).toBe(action === 'stop' ? null : 'jpeg')
  expect(display).toHaveBeenCalledTimes(2)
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
