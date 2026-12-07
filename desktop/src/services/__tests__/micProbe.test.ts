import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeMicrophones } from '../micProbe'

type Sound = 'silence' | 'speech' | 'quiet' | 'humWithSpeech' | 'hiss' | 'hum' | 'tap' | 'clipped' | 'stalled' | 'error'
const rate = 48_000

function pcm(sound: Sound, frame: number, length: number) {
  return Float32Array.from({ length }, (_, i) => {
    const t = (frame * length + i) / rate
    const tone = Math.sin(t * 2 * Math.PI * 220)
    switch (sound) {
      case 'quiet': return Math.SQRT2 * tone * (frame % 8 < 4 ? 0.035 : 0.001)
      case 'humWithSpeech': return Math.SQRT2 * (0.08 * Math.sin(t * 2 * Math.PI * 60) + (frame % 8 < 4 ? Math.sqrt(0.16 ** 2 - 0.08 ** 2) * tone : 0))
      case 'speech': return tone * (0.035 + 0.025 * Math.sin(t * 2 * Math.PI * 3))
      case 'hiss': return (i % 2 ? -1 : 1) * (0.15 + 0.1 * Math.sin(t * 2 * Math.PI * 3))
      case 'hum': return 0.15 * Math.sin(t * 2 * Math.PI * 60)
      case 'tap': return frame === 5 ? 0.9 * tone : 0
      case 'clipped': return Math.max(-1, Math.min(1, tone * 2))
      default: return 0
    }
  })
}

function streamFor(id: string) {
  const track = { stop: vi.fn() }
  return { id, getTracks: () => [track] }
}

function media(inputs: Record<string, Sound>) {
  const streams: ReturnType<typeof streamFor>[] = []
  const contexts: MockContext[] = []
  const getUserMedia = vi.fn(async ({ audio }: { audio: true | { deviceId: { exact: string } } }) => {
    const stream = streamFor(audio === true ? 'grant' : audio.deviceId.exact)
    streams.push(stream)
    return stream
  })
  const ids = Object.keys(inputs)
  const enumerateDevices = vi.fn(async () => ['default', 'communications', ...ids, ids[0]].map(id => ({
    kind: 'audioinput', deviceId: id, label: id === 'default' ? `Default - ${ids[0]}` : id,
  })))
  class MockContext {
    state = 'running'
    sampleRate = rate
    destination = {}
    sound!: Sound
    timer?: ReturnType<typeof setInterval>
    frame = 0
    source = { connect: vi.fn(), disconnect: vi.fn() }
    processor = {
      onaudioprocess: null as ((e: unknown) => void) | null,
      connect: vi.fn(), disconnect: vi.fn(),
    }
    constructor() { contexts.push(this) }
    createMediaStreamSource(stream: ReturnType<typeof streamFor>) {
      this.sound = inputs[stream.id]
      return this.source
    }
    createScriptProcessor(length: number) {
      if (this.sound === 'error') throw new Error('driver error')
      if (this.sound !== 'stalled') {
        this.timer = setInterval(() => this.processor.onaudioprocess?.({
          inputBuffer: { getChannelData: () => pcm(this.sound, this.frame++, length) },
        }), length / rate * 1000)
      }
      return this.processor
    }
    close = vi.fn(async () => { clearInterval(this.timer) })
  }
  vi.stubGlobal('AudioContext', MockContext)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices } })
  const expectCleanup = () => {
    for (const stream of streams) expect(stream.getTracks()[0].stop).toHaveBeenCalledTimes(1)
    for (const ctx of contexts) {
      expect(ctx.close).toHaveBeenCalledTimes(1)
      expect(ctx.source.disconnect).toHaveBeenCalledTimes(1)
      expect(ctx.processor.onaudioprocess).toBeNull()
    }
    expect(vi.getTimerCount()).toBe(0)
  }
  return { getUserMedia, enumerateDevices, streams, contexts, expectCleanup }
}

function pendingStream() {
  let grant!: (s: ReturnType<typeof streamFor>) => void
  const pending = new Promise<ReturnType<typeof streamFor>>(resolve => { grant = resolve })
  return { pending, grant }
}

describe('probeMicrophones', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('measures each physical id once, sequentially, and prefers sustained clean audio over louder noise and peaks', async () => {
    const m = media({ builtin: 'silence', fan: 'hum', hiss: 'hiss', tap: 'tap', usb: 'speech', overload: 'clipped' })
    const progress = vi.fn((_label: string) => {
      // Each new device starts only after the grant/previous capture has stopped.
      for (const stream of m.streams) expect(stream.getTracks()[0].stop).toHaveBeenCalledTimes(1)
      for (const ctx of m.contexts) expect(ctx.close).toHaveBeenCalledTimes(1)
    })
    const result = probeMicrophones(new AbortController().signal, progress)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await result).toEqual({ id: 'usb', label: 'usb' })
    const ids = ['builtin', 'fan', 'hiss', 'tap', 'usb', 'overload']
    expect(progress.mock.calls.flat()).toEqual(ids)
    expect(m.getUserMedia.mock.calls.flat()).toEqual([
      { audio: true }, ...ids.map(id => ({ audio: { deviceId: { exact: id } } })),
    ])
    expect(m.contexts.every(c => c.frame * 2048 >= rate)).toBe(true)
    m.expectCleanup()
  })

  it('returns null for noise, transient, clipped, or silent inputs alone', async () => {
    const m = media({ hiss: 'hiss', flat: 'hum', noisy: 'humWithSpeech', tap: 'tap', overload: 'clipped', mute: 'silence' })
    const result = probeMicrophones(new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await result).toBeNull()
    m.expectCleanup()
  })

  it.each([
    ['speech', 'speech', null],
    ['quiet', 'humWithSpeech', 'one'],
    ['humWithSpeech', 'quiet', 'two'],
  ] as const)('ranks %s then %s by usable speech, leaving ties unresolved', async (one, two, winner) => {
    const m = media({ one, two })
    const result = probeMicrophones(new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await result).toEqual(winner && { id: winner, label: winner })
    m.expectCleanup()
  })

  it('recovers from a stalled context and a setup failure to test the next mic', async () => {
    const m = media({ frozen: 'stalled', broken: 'error', last: 'speech' })
    const result = probeMicrophones(new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await result).toEqual({ id: 'last', label: 'last' })
    m.expectCleanup()
  })

  it.each(['NotReadableError', 'NotFoundError'])('tests physical inputs when the default raises %s', async name => {
    const m = media({ builtin: 'silence', usb: 'speech' })
    const unavailable = new DOMException('Default unavailable', name)
    m.getUserMedia.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable)
    const result = probeMicrophones(new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await result).toEqual({ id: 'usb', label: 'usb' })
    expect(m.getUserMedia.mock.calls.flat()).toEqual([
      { audio: true }, { audio: { deviceId: { exact: 'builtin' } } }, { audio: { deviceId: { exact: 'usb' } } },
    ])
    m.expectCleanup()
  })

  it.each(['NotAllowedError', 'SecurityError', 'AbortError'])('does not reprompt after an initial %s', async name => {
    const m = media({ usb: 'speech' })
    m.getUserMedia.mockRejectedValueOnce(new DOMException('No access', name))
    expect(await probeMicrophones(new AbortController().signal, vi.fn())).toBeNull()
    expect(m.enumerateDevices).not.toHaveBeenCalled()
    expect(m.getUserMedia).toHaveBeenCalledTimes(1)
    m.expectCleanup()
  })

  it.each(['NotAllowedError', 'SecurityError', 'AbortError'])('stops without a partial result after an exact-device %s', async name => {
    const m = media({ first: 'speech', second: 'speech', third: 'speech' })
    const result = probeMicrophones(new AbortController().signal, label => {
      if (label === 'second') m.getUserMedia.mockRejectedValueOnce(new DOMException('No access', name))
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await result).toBeNull()
    expect(m.getUserMedia).toHaveBeenCalledTimes(3) // grant, first, second
    m.expectCleanup()
  })

  it('bounds the initial prompt and releases a late permission grant without enumerating', async () => {
    const m = media({ usb: 'speech' })
    const { pending, grant } = pendingStream()
    m.getUserMedia.mockReturnValueOnce(pending)
    const result = probeMicrophones(new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await result).toBeNull()
    const late = streamFor('late')
    grant(late)
    await vi.advanceTimersByTimeAsync(0)
    expect(late.getTracks()[0].stop).toHaveBeenCalledTimes(1)
    expect(m.enumerateDevices).not.toHaveBeenCalled()
    m.expectCleanup()
  })

  it.each(['cancellation', 'timeout'])('releases a late exact-device grant after %s without reprompting', async reason => {
    const m = media({ first: 'speech', second: 'speech' })
    const { pending, grant } = pendingStream()
    const controller = new AbortController()
    const progress = vi.fn(() => { m.getUserMedia.mockReturnValueOnce(pending) })
    const result = probeMicrophones(controller.signal, progress)
    await vi.advanceTimersByTimeAsync(0)
    if (reason === 'cancellation') controller.abort()
    else await vi.advanceTimersByTimeAsync(5_000)
    expect(await result).toBeNull()
    const late = streamFor('first')
    grant(late)
    await vi.advanceTimersByTimeAsync(0)
    expect(progress).toHaveBeenCalledTimes(1)
    expect(late.getTracks()[0].stop).toHaveBeenCalledTimes(1)
    expect(m.contexts).toHaveLength(0)
    m.expectCleanup()
  })

  it('cancels mid-sampling without opening the next input or recommending a partial result', async () => {
    const m = media({ one: 'speech', two: 'speech', three: 'speech' })
    const controller = new AbortController()
    const result = probeMicrophones(controller.signal, vi.fn())
    await vi.advanceTimersByTimeAsync(1_400)
    controller.abort()
    expect(await result).toBeNull()
    expect(m.streams.map(s => s.id)).toEqual(['grant', 'one', 'two'])
    m.expectCleanup()
  })
})
