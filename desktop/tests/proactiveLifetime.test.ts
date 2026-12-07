import { afterEach, expect, it, vi } from 'vitest'
import { askSenti, type Reply } from '../src/services/assistantService'
import { runAction } from '../src/services/actions'
import { say } from '../src/services/greetingService'
import { startProactive, stopProactive } from '../src/services/proactive'
import * as stuckSignal from '../src/services/stuckSignal'
import { useWakeStore } from '../src/state/wakeStore'

vi.mock('../src/services/assistantService', () => ({ askSenti: vi.fn() }))
vi.mock('../src/services/actions', () => ({ runAction: vi.fn() }))
vi.mock('../src/services/greetingService', () => ({ say: vi.fn(), deviceLang: () => 'en-US' }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: vi.fn(), transcribeRaw: vi.fn() }))

afterEach(() => {
  stopProactive()
  useWakeStore.setState(useWakeStore.getInitialState())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setupOffer() {
  vi.useFakeTimers()
  const hudShow = vi.fn()
  const hudHide = vi.fn()
  vi.stubGlobal('window', { setInterval, setTimeout, senti: {
    activeWindow: async () => ({ process: 'Code', title: 'main.ts' }), hudShow, hudHide,
  } })
  vi.spyOn(stuckSignal, 'looksStuck').mockReturnValue(true) // an accepted offer would call engage()
  const engage = vi.fn()
  useWakeStore.setState({ engage })
  return { engage, hudShow, hudHide }
}

it('drops a pending proactive offer when the user dismisses Sentinel', async () => {
  const { engage, hudShow } = setupOffer()
  let resolve!: (reply: Reply) => void
  vi.mocked(askSenti).mockReturnValue(new Promise(r => { resolve = r }))

  startProactive()
  await vi.advanceTimersByTimeAsync(3 * 60_000) // production warmup + interval
  expect(askSenti).toHaveBeenCalledTimes(1)
  useWakeStore.getState().dismiss()
  expect(useWakeStore.getState().hidden).toBe(true)
  // Once the window is visible and idle again, hidden alone cannot identify the stale reply.
  useWakeStore.getState().restore()
  const restored = useWakeStore.getState()
  expect(restored).toMatchObject({ hidden: false, talking: false, state: 'off' })
  hudShow.mockClear() // restore legitimately shows the HUD
  vi.mocked(say).mockClear() // dismissal itself can acknowledge the user

  resolve({ text: 'Want help with main.ts?', audio: null, action: { name: 'open_app', args: { name: 'Code' } } })
  await vi.advanceTimersByTimeAsync(0)
  expect(hudShow).not.toHaveBeenCalled()
  expect(say).not.toHaveBeenCalled()
  expect(runAction).not.toHaveBeenCalled()
  expect(engage).not.toHaveBeenCalled()
  expect(useWakeStore.getState()).toBe(restored)
})

it('leaves the new speaker alone when in-flight proactive speech finishes', async () => {
  const { engage, hudShow, hudHide } = setupOffer()
  const text = 'Want help with main.ts?'
  vi.mocked(askSenti).mockResolvedValueOnce({ text, audio: null, action: null })
  let finishSpeech!: () => void
  vi.mocked(say).mockReturnValueOnce(new Promise<void>(resolve => { finishSpeech = resolve }))

  startProactive()
  await vi.advanceTimersByTimeAsync(3 * 60_000)
  expect(say).toHaveBeenCalledWith({ text, audio: null }, 'en-US')
  useWakeStore.setState({ talking: true, state: 'speaking', detail: 'Answering the user.' })
  const newSpeaker = useWakeStore.getState()

  finishSpeech()
  await vi.advanceTimersByTimeAsync(1200) // include the normal delayed HUD hide
  expect(hudShow).toHaveBeenCalledTimes(1)
  expect(hudHide).not.toHaveBeenCalled()
  expect(engage).not.toHaveBeenCalled()
  expect(useWakeStore.getState()).toBe(newSpeaker)
})
