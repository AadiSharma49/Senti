import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useGreetingStore } from '../../state/greetingStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'
import { fetchGreeting, say, type Greeting } from '../greetingService'
import { startProactive, stopProactive, withProactivePermission } from '../proactive'

vi.mock('../greetingService', async importOriginal => ({
  ...await importOriginal<typeof import('../greetingService')>(), deviceLang: () => 'en-US', fetchGreeting: vi.fn(), say: vi.fn(),
}))
vi.mock('../../state/wakeStore', async () => {
  const { create } = await import('zustand')
  return { useWakeStore: create(() => ({ state: 'off', talking: false, hidden: false })) }
})

const greeting = { text: 'Welcome back, Alex.', audio: null }
const empty = { text: '', speaking: false }
const startup = () => withProactivePermission(useGreetingStore.getState().greet)
const settings = useSettingsStore.getState
const log = () => useProactiveLogStore.getState().entries

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 0, 15, 23, 0))
  vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: () => null })
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval })
  vi.mocked(fetchGreeting).mockReset().mockResolvedValue(greeting)
  vi.mocked(say).mockReset().mockImplementation(async (_greeting, _lang, _signal, _allowed, onStarted) => { onStarted?.() })
  settings().setPermissions({ proactive: true })
  settings().setQuietHours({ enabled: false, start: '22:00', end: '07:00' })
  useWakeStore.setState({ state: 'off', talking: false, hidden: false })
  useProactiveLogStore.setState({ entries: [] })
})

afterEach(() => {
  stopProactive()
  useGreetingStore.getState().reset()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each(['disabled', 'quiet'])('skips a %s startup without a catch-up greeting', async mode => {
  if (mode === 'disabled') settings().setPermissions({ proactive: false })
  else settings().setQuietHours({ enabled: true })
  startProactive()
  await startup()
  settings().setPermissions({ proactive: true })
  settings().setQuietHours({ enabled: false })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fetchGreeting).not.toHaveBeenCalled()
  expect(say).not.toHaveBeenCalled()
  expect(log()).toEqual([])
  expect(useGreetingStore.getState()).toMatchObject(empty)
})

it.each(['permission', 'conversation'])('drops a delayed greeting after a transient %s change', async mode => {
  const fetch = pending<Greeting>()
  vi.mocked(fetchGreeting).mockReturnValueOnce(fetch.promise)
  startProactive()
  const run = startup()
  await Promise.resolve()
  expect(fetchGreeting).toHaveBeenCalledOnce()
  if (mode === 'permission') {
    settings().setPermissions({ proactive: false })
    settings().setPermissions({ proactive: true })
  } else {
    useWakeStore.setState({ state: 'speaking', talking: true })
    useWakeStore.setState({ state: 'listening', talking: false })
  }
  fetch.resolve(greeting)
  await run
  expect(say).not.toHaveBeenCalled()
  expect(log()).toEqual([])
  expect(useGreetingStore.getState()).toMatchObject(empty)
})

it('does not replace a manual utterance still playing after a turn', async () => {
  Object.assign(window, { speechSynthesis: { speaking: true } })
  startProactive()
  await startup()
  expect(say).not.toHaveBeenCalled()
  expect(log()).toEqual([])
})

it('keeps a startup greeting off screen while a long manual audio reply is still playing', async () => {
  const actual = await vi.importActual<typeof import('../greetingService')>('../greetingService')
  let end!: () => void
  vi.stubGlobal('Audio', class {
    onended!: () => void
    play() { end = this.onended; return Promise.resolve() }
  })
  const reply = actual.say({ text: 'Manual reply', audio: 'data:audio/mock' }, 'en-US')
  await vi.advanceTimersByTimeAsync(60_000)
  await reply
  startProactive()
  await startup()
  expect(fetchGreeting).not.toHaveBeenCalled()
  expect(useGreetingStore.getState()).toMatchObject(empty)
  expect(say).not.toHaveBeenCalled()
  expect(log()).toEqual([])
  end()
})

it('logs and speaks only the surviving StrictMode startup greeting', async () => {
  startProactive()
  const trial = startup()
  stopProactive()
  useGreetingStore.getState().reset()
  startProactive()
  await Promise.all([trial, startup()])
  expect(fetchGreeting).toHaveBeenCalledOnce()
  expect(say).toHaveBeenCalledOnce()
  expect(say).toHaveBeenCalledWith(greeting, 'en-US', expect.any(AbortSignal), expect.any(Function), expect.any(Function))
  expect(log()).toEqual([expect.objectContaining({ text: greeting.text, reason: 'Sentinel started' })])
  expect(useGreetingStore.getState()).toMatchObject({ text: greeting.text, speaking: false })
})

it('never logs a greeting cancelled while waiting for voices', async () => {
  const actual = await vi.importActual<typeof import('../greetingService')>('../greetingService')
  vi.mocked(say).mockImplementationOnce(actual.say)
  const synth = Object.assign(new EventTarget(), { getVoices: vi.fn(() => []), speak: vi.fn() })
  Object.assign(window, { speechSynthesis: synth })
  startProactive()
  const run = startup()
  await vi.advanceTimersByTimeAsync(0)
  expect(synth.getVoices).toHaveBeenCalled()
  expect(log()).toEqual([])
  settings().setPermissions({ proactive: false })
  settings().setPermissions({ proactive: true })
  synth.dispatchEvent(new Event('voiceschanged'))
  await run
  expect(synth.speak).not.toHaveBeenCalled()
  expect(log()).toEqual([])
  expect(useGreetingStore.getState()).toMatchObject(empty)
})

it('aborts its playback immediately; late settlement cannot clear a later startup', async () => {
  const first = pending<void>(), next = pending<void>()
  vi.mocked(say).mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
  startProactive()
  const old = startup()
  await vi.advanceTimersByTimeAsync(0)
  const [, , signal, allowed] = vi.mocked(say).mock.calls[0]
  expect(allowed?.()).toBe(true)
  stopProactive()
  expect(signal?.aborted).toBe(true)
  expect(allowed?.()).toBe(false)
  expect(useGreetingStore.getState()).toMatchObject(empty)
  useGreetingStore.getState().reset()
  startProactive()
  const current = startup()
  await vi.advanceTimersByTimeAsync(0)
  first.resolve()
  await old
  expect(useGreetingStore.getState()).toMatchObject({ text: greeting.text, speaking: true })
  next.resolve()
  await current
})
