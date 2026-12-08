import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const greeting = { text: 'Welcome back.', audio: null }
const lang = 'en-US'

function mockSpeech(ready = true) {
  const synth = Object.assign(new EventTarget(), {
    getVoices: vi.fn(() => ready ? [{ name: 'Local', lang, localService: true }] : []),
    speak: vi.fn((_utterance: SpeechSynthesisUtterance) => {}),
    cancel: vi.fn(),
  })
  vi.stubGlobal('window', { speechSynthesis: synth })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(readonly text: string) {} })
  return synth
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules() // isolated voice cache and current utterance
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('resolves on abort during voice loading and ignores later voiceschanged', async () => {
  const synth = mockSpeech(false)
  const { say } = await import('../greetingService')
  const controller = new AbortController()
  const remove = vi.spyOn(synth, 'removeEventListener')
  const started = vi.fn()
  const result = say(greeting, lang, controller.signal, undefined, started)
  controller.abort()
  await result
  synth.dispatchEvent(new Event('voiceschanged'))
  expect(started).not.toHaveBeenCalled()
  expect(remove).toHaveBeenCalledWith('voiceschanged', expect.any(Function))
  expect(synth.speak).not.toHaveBeenCalled()
  expect(synth.cancel).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([true, false])('reports TTS start only after speak succeeds (accepted: %s)', async accepted => {
  const synth = mockSpeech()
  const { say } = await import('../greetingService')
  const events: string[] = []
  synth.speak.mockImplementation(() => {
    events.push('speak')
    if (!accepted) throw new Error('No voice')
  })
  const controller = new AbortController()
  const result = say(greeting, lang, controller.signal, undefined, () => events.push('started'))
  expect(events).toEqual([])
  await Promise.resolve()
  controller.abort()
  await result
  expect(events).toEqual(accepted ? ['speak', 'started'] : ['speak'])
})

it.each(['live', 'aborted', 'timed out'])('reports audio start only if play resolves while live (%s)', async state => {
  const { say } = await import('../greetingService')
  let accept!: () => void
  vi.stubGlobal('Audio', class {
    play() { return new Promise<void>(resolve => { accept = resolve }) }
    pause() {}
  })
  const controller = new AbortController()
  const started = vi.fn()
  const result = say({ ...greeting, audio: 'data:audio/mock' }, lang, controller.signal, undefined, started)
  if (state === 'aborted') controller.abort()
  if (state === 'timed out') vi.advanceTimersByTime(12000)
  expect(started).not.toHaveBeenCalled()
  accept()
  await Promise.resolve()
  controller.abort()
  await result
  expect(started).toHaveBeenCalledTimes(state === 'live' ? 1 : 0)
})

it('rechecks permission when voices become available', async () => {
  const synth = mockSpeech(false)
  const { say } = await import('../greetingService')
  let allowed = true
  const result = say(greeting, lang, undefined, () => allowed)
  allowed = false
  synth.dispatchEvent(new Event('voiceschanged'))
  await result
  expect(synth.speak).not.toHaveBeenCalled()
  expect(synth.cancel).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['abort', 'timeout'])('stops its browser utterance on %s', async reason => {
  const synth = mockSpeech()
  const { say } = await import('../greetingService')
  const controller = new AbortController()
  const result = say(greeting, lang, controller.signal)
  await Promise.resolve() // first-use voice lookup
  expect(synth.speak).toHaveBeenCalledTimes(1)
  synth.cancel.mockClear() // ignore the initial queue reset
  if (reason === 'abort') controller.abort()
  else vi.advanceTimersByTime(9000)
  await result
  expect(synth.cancel).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('never cancels a later user reply when the replaced greeting aborts or times out', async () => {
  const synth = mockSpeech()
  const { say } = await import('../greetingService')
  const controller = new AbortController()
  const first = say(greeting, lang, controller.signal)
  await Promise.resolve()
  vi.advanceTimersByTime(1000)
  const reply = say({ text: 'Your reply.', audio: null }, lang)
  await first
  expect(synth.speak).toHaveBeenCalledTimes(2)
  expect(synth.cancel).toHaveBeenCalledTimes(2) // one queue reset per new utterance
  controller.abort()
  vi.advanceTimersByTime(8000) // original greeting's deadline
  expect(synth.cancel).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(1)
  const utterance = synth.speak.mock.calls[1][0]
  utterance.onend?.call(utterance, {} as SpeechSynthesisEvent)
  await reply
  expect(vi.getTimerCount()).toBe(0)
})

it('lets a long manual utterance continue after the wait, until a new utterance replaces it', async () => {
  const synth = mockSpeech()
  const { say } = await import('../greetingService')
  const playback: string[] = []
  synth.cancel.mockImplementation(() => { playback.push('cancel') })
  synth.speak.mockImplementation(u => { playback.push(u.text) })
  const reply = say({ text: 'Long reply', audio: null }, lang)
  await vi.advanceTimersByTimeAsync(9000)
  await reply
  expect(playback).toEqual(['cancel', 'Long reply'])
  expect(vi.getTimerCount()).toBe(0)

  const next = say({ text: 'New reply', audio: null }, lang)
  expect(playback).toEqual(['cancel', 'Long reply', 'cancel', 'New reply'])
  await vi.advanceTimersByTimeAsync(9000)
  await next
})

it.each(['audio', 'tts'])('protects long manual %s from either kind of automatic playback, then releases it', async kind => {
  const synth = mockSpeech()
  const { say, isManualSpeechActive } = await import('../greetingService')
  let clip!: AudioStub
  class AudioStub {
    play = vi.fn(async () => {})
    pause = vi.fn()
    onerror: (() => void) | null = null
    constructor() { clip = this }
  }
  vi.stubGlobal('Audio', AudioStub)
  const audio = { ...greeting, audio: 'data:audio/mock' }
  const reply = say(kind === 'audio' ? audio : greeting, lang)
  await vi.advanceTimersByTimeAsync(60_000) // beyond either wait + conversation idle timeout
  await reply
  const manualClip = clip
  const manualUtterance = synth.speak.mock.calls[0]?.[0]
  expect(isManualSpeechActive()).toBe(true)
  synth.cancel.mockClear()
  synth.speak.mockClear()
  await say(greeting, lang, new AbortController().signal)
  await say(audio, lang, undefined, () => true)
  expect(synth.speak).not.toHaveBeenCalled()
  expect(synth.cancel).not.toHaveBeenCalled()
  expect(clip).toBe(manualClip) // no automatic Audio constructed or queued
  if (kind === 'audio') {
    expect(manualClip.pause).not.toHaveBeenCalled()
    manualClip.onerror!()
    expect(manualClip.onerror).toBe(null)
  } else {
    manualUtterance.onend!.call(manualUtterance, {} as SpeechSynthesisEvent)
    expect(manualUtterance.onend).toBe(null)
  }
  expect(isManualSpeechActive()).toBe(false)
  const allowed = say(greeting, lang, undefined, () => true)
  await vi.advanceTimersByTimeAsync(9000)
  await allowed
  expect(synth.speak).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('supersedes a long audio reply with a manual utterance; late clip events cannot release it', async () => {
  const synth = mockSpeech()
  const { say, isManualSpeechActive } = await import('../greetingService')
  let ended!: () => void
  const pause = vi.fn()
  vi.stubGlobal('Audio', class {
    onended!: () => void
    play() { ended = this.onended; return Promise.resolve() }
    pause = pause
  })
  const old = say({ ...greeting, audio: 'data:audio/mock' }, lang)
  await vi.advanceTimersByTimeAsync(60_000)
  await old
  const next = say(greeting, lang)
  await Promise.resolve()
  expect(pause).toHaveBeenCalledOnce()
  ended()
  expect(isManualSpeechActive()).toBe(true)
  const utterance = synth.speak.mock.calls[0][0]
  utterance.onend!.call(utterance, {} as SpeechSynthesisEvent)
  await next
  expect(isManualSpeechActive()).toBe(false)
})

it('still cancels a private manual reply at its longer deadline', async () => {
  const synth = mockSpeech()
  const { say } = await import('../greetingService')
  const reply = say({ ...greeting, localOnly: true }, lang)
  await vi.advanceTimersByTimeAsync(34_999)
  expect(synth.cancel).toHaveBeenCalledTimes(1) // initial queue reset only
  vi.advanceTimersByTime(1)
  await reply
  expect(synth.cancel).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('lets long manual audio continue after its wait expires', async () => {
  const { say } = await import('../greetingService')
  const play = vi.fn(async () => {})
  const pause = vi.fn()
  vi.stubGlobal('Audio', class { play = play; pause = pause })
  const reply = say({ ...greeting, audio: 'data:audio/mock' }, lang)
  vi.advanceTimersByTime(12000)
  await reply
  expect(play).toHaveBeenCalledTimes(1)
  expect(pause).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('rechecks permission immediately before audio.play()', async () => {
  const { say } = await import('../greetingService')
  let allowed = true
  const play = vi.fn()
  vi.stubGlobal('Audio', class {
    play = play
    constructor() { allowed = false }
  })
  await say({ ...greeting, audio: 'data:audio/mock' }, lang, undefined, () => allowed)
  expect(play).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('pauses only its own audio on abort and stops remaining playback on timeout', async () => {
  const { say } = await import('../greetingService')
  const instances: AudioStub[] = []
  class AudioStub {
    play = vi.fn(async () => {})
    pause = vi.fn()
    constructor() { instances.push(this) }
  }
  vi.stubGlobal('Audio', AudioStub)
  const controller = new AbortController()
  const clip = { ...greeting, audio: 'data:audio/mock' }
  const first = say(clip, lang, controller.signal)
  const second = say(clip, lang, undefined, () => true)
  expect(instances.every(instance => instance.play.mock.calls.length === 1)).toBe(true)
  controller.abort()
  await first
  expect(instances[0].pause).toHaveBeenCalledTimes(1)
  expect(instances[1].pause).not.toHaveBeenCalled()
  vi.advanceTimersByTime(12000)
  await second
  expect(instances[1].pause).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
