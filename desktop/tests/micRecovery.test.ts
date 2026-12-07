import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AudioCapture, audioCapture } from '../src/services/audioCapture'
import { useWakeStore } from '../src/state/wakeStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

// Keep capture, recorder, VAD, hot-plug listeners and the conversation real.
// Replace browser hardware at getUserMedia / Web Audio, not the store callbacks.
const { transcribe, loadModel, ask, startScreen, stopScreen } = vi.hoisted(() => ({
  transcribe: vi.fn(), loadModel: vi.fn(), ask: vi.fn(), startScreen: vi.fn(), stopScreen: vi.fn(),
}))
vi.mock('../src/services/screenContext', () => ({ startScreenContext: startScreen, stopScreenContext: stopScreen }))
vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: loadModel, transcribeRaw: transcribe }))
vi.mock('../src/services/assistantService', () => ({ askSenti: ask }))
vi.mock('../src/services/greetingService', () => ({ say: async () => {}, deviceLang: () => 'en-US' }))
vi.mock('../src/services/actions', () => ({ runAction: async () => 'Private editor text' }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity() {} }))

const labels = { usb: 'USB headset', laptop: 'Laptop microphone', webcam: 'Webcam mic' }
type Id = keyof typeof labels
let inputs: Id[]
let rejections: Partial<Record<Id, string>>
class Track {
  onended: (() => void) | null = null
  onmute: (() => void) | null = null
  onunmute: (() => void) | null = null
  muted = false
  readyState = 'live'
  label: string
  constructor(readonly id: Id, readonly routeId = String(id)) { this.label = labels[id] }
  getSettings() { return { deviceId: this.routeId } }
  setMuted(value: boolean) { this.muted = value; if (value) this.onmute?.(); else this.onunmute?.() }
  stop() { this.readyState = 'ended' }
  disconnect() { this.readyState = 'ended'; this.onended?.() }
}
let tracks: Track[]
let openGate: Promise<void> | undefined
const media = Object.assign(new EventTarget(), {
  enumerateDevices: async () => [
    ...(inputs.length ? [{ deviceId: 'default', kind: 'audioinput', label: `Default - ${labels[inputs[0]]}` }] : []),
    ...inputs.map(id => ({ deviceId: id, kind: 'audioinput', label: labels[id] })),
  ],
  getUserMedia: vi.fn(async ({ audio }: { audio: true | { deviceId: { exact: Id } } }) => {
    const id = audio === true ? inputs[0] : audio.deviceId.exact
    if (!inputs.includes(id)) throw new DOMException('Device unavailable', 'NotFoundError')
    if (rejections[id]) throw new DOMException('Failed opening input', rejections[id])
    await openGate
    const track = new Track(id, audio === true ? 'default' : id)
    tracks.push(track)
    return { getTracks: () => [track], getAudioTracks: () => [track] }
  }),
})
function deviceChange() { media.dispatchEvent(new Event('devicechange')) }
const latest = () => tracks[tracks.length - 1]

let processor: { onaudioprocess: ((e: unknown) => void) | null }
class Context {
  sampleRate = 44100
  state = 'running'
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createScriptProcessor() {
    const node = { connect() {}, disconnect() {}, onaudioprocess: null }
    processor = node
    return node
  }
  async close() {}
}
function feed(level: number, frames: number) {
  const data = new Float32Array(2048).fill(level)
  for (let i = 0; i < frames; i++) {
    processor.onaudioprocess?.({ inputBuffer: { length: data.length, getChannelData: () => data } })
  }
}
async function hear(text: string) {
  transcribe.mockResolvedValueOnce(text)
  feed(0.4, 18)
  feed(0, 25)
  await vi.advanceTimersByTimeAsync(0)
  expect(wake().lastHeard).toBe(text)
}
const wake = useWakeStore.getState
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) })
  vi.stubGlobal('navigator', { mediaDevices: media })
  vi.stubGlobal('window', { setTimeout, senti: { hudShow: vi.fn(), restoreWindow: vi.fn() } })
  vi.stubGlobal('AudioContext', Context)
  inputs = ['laptop', 'usb'] // laptop is the Windows default
  rejections = {}
  tracks = []
  startScreen.mockClear(); stopScreen.mockClear()
  openGate = undefined
  media.getUserMedia.mockClear()
  ask.mockReset().mockResolvedValue({ text: 'Answer.', audio: null, action: null })
  transcribe.mockReset()
  loadModel.mockReset().mockResolvedValue(undefined)
  useWakeStore.setState({ hidden: false })
  useSettingsStore.setState({ permissions: DEFAULT_PERMISSIONS })
  AudioCapture.chooseMic('usb', labels.usb)
})
afterEach(() => { wake().stop(); vi.useRealTimers(); vi.unstubAllGlobals() })

it.each(['devicechange', 'ended', 'stalled'])('recovers from %s; fallback hears follow-ups, then yields to the saved mic when idle', async signal => {
  await wake().start()
  wake().engage()
  await hear('first question')
  const usb = latest()
  expect(usb.id).toBe('usb')
  inputs = ['laptop']
  if (signal === 'ended') usb.disconnect()
  if (signal === 'stalled') {
    // No ended or devicechange notification: the old track simply stops delivering frames.
    await vi.advanceTimersByTimeAsync(5500)
  } else {
    deviceChange(); deviceChange()
    await vi.advanceTimersByTimeAsync(850)
  }
  expect(tracks.map(t => t.id)).toEqual(['usb', 'laptop'])
  expect(usb.readyState).toBe('ended')
  expect(wake()).toMatchObject({ talking: true, enabled: true })
  expect(wake().status).toContain(labels.laptop)
  expect(wake().status).toContain(labels.usb)

  inputs.push('usb'); deviceChange()
  await vi.advanceTimersByTimeAsync(850)
  expect(latest().id).toBe('laptop')
  await hear('follow-up without a wake word')
  expect(ask.mock.calls[1][0]).toEqual([
    { role: 'user', content: 'first question' }, { role: 'assistant', content: 'Answer.' },
    { role: 'user', content: 'follow-up without a wake word' },
  ])
  await hear('stop')
  await vi.advanceTimersByTimeAsync(850)
  expect(tracks.map(t => t.id)).toEqual(['usb', 'laptop', 'usb'])
  expect(wake()).toMatchObject({ talking: false, state: 'listening', status: 'Listening.' })
})

it.each(['usb', ''] as const)('recovers from a still-listed broken Windows default with saved choice %j', async choice => {
  inputs = ['usb', 'laptop'] // default aliases the failed USB, not the working alternate
  AudioCapture.chooseMic(choice, labels.usb)
  const saved = AudioCapture.savedMic()
  await wake().start()
  wake().engage()
  await hear('first question')
  await vi.advanceTimersByTimeAsync(10_050) // retry the USB once; both opens stall
  expect(tracks.map(t => t.id)).toEqual(['usb', 'usb', 'laptop'])
  expect(media.getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'laptop' } } })
  expect(wake()).toMatchObject({ talking: true, enabled: true, micNotice: { kind: 'fallback', label: labels.laptop } })
  expect(AudioCapture.savedMic()).toEqual(saved)
  await hear('what about tomorrow')
  expect(ask.mock.calls[1][0]).toEqual([
    { role: 'user', content: 'first question' }, { role: 'assistant', content: 'Answer.' },
    { role: 'user', content: 'what about tomorrow' },
  ])
  await hear('stop')
  inputs.push('webcam'); deviceChange() // unrelated hot-plug must not restore quarantined USB
  await vi.advanceTimersByTimeAsync(850)
  expect(tracks).toHaveLength(3)
  inputs = ['laptop']; deviceChange()
  await vi.advanceTimersByTimeAsync(850)
  inputs = ['usb', 'laptop']; deviceChange()
  await vi.advanceTimersByTimeAsync(850)
  expect(latest().id).toBe('usb')
  expect(wake().micNotice).toBeNull()
})

it('bounds recovery across inputs even if each reopen produces one setup buffer then stalls', async () => {
  inputs = ['usb', 'laptop']
  await wake().start()
  for (const opened of ['usb', 'usb', 'laptop']) {
    expect(latest().id).toBe(opened)
    feed(0, 1)
    await vi.advanceTimersByTimeAsync(5100)
  }
  expect(wake()).toMatchObject({ state: 'off', enabled: false, micNotice: { kind: 'paused' }, status: expect.stringMatching(/paused.*reselect/i) })
  expect(tracks.every(t => t.readyState === 'ended')).toBe(true)
  deviceChange(); await vi.advanceTimersByTimeAsync(20_000)
  expect(tracks.map(t => t.id)).toEqual(['usb', 'usb', 'laptop'])
  await wake().switchMic() // explicit reselection, even of the same device, clears quarantine
  expect(latest().id).toBe('usb')
  expect(wake()).toMatchObject({ enabled: true, micNotice: null })
  await hear('ordinary room noise')
})

it.each([true, false])('continues past rejected exact opens, pausing only if exhausted (last works: %s)', async lastWorks => {
  inputs = ['usb', 'laptop', 'webcam']
  await wake().start()
  rejections = { usb: 'NotReadableError', laptop: 'NotReadableError', webcam: lastWorks ? undefined : 'NotFoundError' }
  latest().disconnect()
  await vi.advanceTimersByTimeAsync(0)
  expect(media.getUserMedia.mock.calls.slice(1).map(([c]) => c.audio)).toEqual(
    inputs.map(exact => ({ deviceId: { exact } })),
  )
  expect(wake()).toMatchObject(lastWorks ? { enabled: true, micNotice: { kind: 'fallback', label: labels.webcam } }
    : { enabled: false, micNotice: { kind: 'paused' } })
  expect(AudioCapture.preferredDeviceId()).toBe('usb')
})

it('bounds a hung recovery inventory; a late enumeration cannot revive a stopped listener', async () => {
  await wake().start()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const inventory = media.enumerateDevices.bind(media)
  const scan = vi.spyOn(media, 'enumerateDevices').mockImplementationOnce(async () => { await gate; return inventory() })
  try {
    latest().disconnect(); await vi.advanceTimersByTimeAsync(6000)
    expect(wake()).toMatchObject({ enabled: false, micNotice: { kind: 'paused' } })
    wake().stop(); release(); await vi.advanceTimersByTimeAsync(0)
    expect(tracks).toHaveLength(1)
    expect(wake()).toMatchObject({ enabled: false, micNotice: null })
  } finally { scan.mockRestore() }
})

it.each([1, 18])('hotkey drops %i pre-press PCM frames but keeps every post-press speech frame', async frames => {
  await wake().start()
  feed(-0.5, frames) // one frame in pre-roll, or an already-recording room conversation
  wake().engage('hotkey')
  let reply!: (value: { text: string; audio: null }) => void
  ask.mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
  await hear('my actual question')
  expect(transcribe).toHaveBeenCalledTimes(1)
  const samples: Float32Array = transcribe.mock.calls[0][0].samples
  expect(samples.includes(-0.5)).toBe(false)
  expect(samples.filter(s => s === Math.fround(0.4))).toHaveLength(18 * 2048)
  const ownsTurn = ask.mock.calls[0][4]
  expect(ownsTurn()).toBe(true)
  wake().dismiss()
  expect(ownsTurn()).toBe(false)
  reply({ text: 'Late answer.', audio: null })
})

it.each([1, 18])('dismiss discards %i buffered speech frames and listens for a fresh wake', async frames => {
  await wake().start()
  wake().engage()
  transcribe.mockResolvedValue('hey Senti, send this stale question')
  feed(-0.5, frames)
  wake().dismiss()
  if (frames > 1) feed(0, 25) // finish any pre-dismiss utterance; no new speech
  await vi.advanceTimersByTimeAsync(0)
  expect(transcribe).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  expect(wake()).toMatchObject({ hidden: true, talking: false })

  await hear('hey Senti, answer this fresh question')
  expect(transcribe.mock.calls[0][0].samples.includes(-0.5)).toBe(false)
  expect(wake()).toMatchObject({ hidden: false, talking: true })
  expect(ask.mock.calls[0][0]).toEqual([{ role: 'user', content: 'answer this fresh question' }])
})

it.each(['failure', 'timeout'])('a passive inventory %s does not interrupt a healthy microphone', async failure => {
  await wake().start()
  const mic = latest()
  const listing = vi.spyOn(media, 'enumerateDevices')
  try {
    if (failure === 'timeout') listing.mockImplementationOnce(() => new Promise(() => {}))
    else listing.mockRejectedValueOnce(new Error('Driver busy'))
    feed(0.4, 18)
    deviceChange(); await vi.advanceTimersByTimeAsync(3900)
    transcribe.mockResolvedValueOnce('uninterrupted speech')
    feed(0, 25); await vi.advanceTimersByTimeAsync(0)
    expect(transcribe).toHaveBeenCalledOnce()
    expect(mic.readyState).toBe('live')
    expect(tracks).toHaveLength(1)
  } finally { listing.mockRestore() }
})

it('does not try other devices on permission denial during recovery', async () => {
  await wake().start()
  rejections.usb = 'NotAllowedError'
  latest().disconnect(); await vi.advanceTimersByTimeAsync(0)
  deviceChange(); await vi.advanceTimersByTimeAsync(900)
  expect(media.getUserMedia).toHaveBeenCalledTimes(2)
  expect(wake().micNotice).toEqual({ kind: 'paused' })
  wake().stop()
  expect(wake().micNotice).toBeNull()
})

it.each([false, true])('source mute and unmute keep the same live input (fallback: %s)', async fallback => {
  await wake().start()
  if (fallback) {
    inputs = ['laptop']; latest().disconnect(); await vi.advanceTimersByTimeAsync(0)
  }
  const track = latest(), count = tracks.length
  const { status, micNotice } = wake()
  track.setMuted(true); await vi.advanceTimersByTimeAsync(15_000)
  expect(wake()).toMatchObject({ enabled: true, micNotice: { kind: 'paused' }, status: expect.stringMatching(/muted.*unmute.*choose another/i) })
  track.setMuted(false)
  expect(wake()).toMatchObject({ status, micNotice })
  expect(track.readyState).toBe('live'); expect(tracks).toHaveLength(count)
  expect(AudioCapture.preferredDeviceId()).toBe('usb')
})

it.each([0, 5_500])('holds a reconnected preferred mic until a %i ms source mute ends', async elapsed => {
  inputs = ['laptop']
  await wake().start()
  const fallback = latest()
  fallback.setMuted(true)
  await vi.advanceTimersByTimeAsync(elapsed)
  inputs.push('usb'); deviceChange(); await vi.advanceTimersByTimeAsync(850)
  expect(fallback.readyState).toBe('live')
  expect(tracks).toHaveLength(1)
  wake().engage('hotkey')
  expect(wake().talking).toBe(false)
  fallback.setMuted(false)
  await vi.advanceTimersByTimeAsync(850)
  expect(tracks.map(t => t.id)).toEqual(['laptop', 'usb'])
  expect(wake().micNotice).toBeNull()
})

it('a hardware pause preserves a dismissed window and never takes ownership of screen watching', async () => {
  useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
  await wake().start()
  expect(startScreen).not.toHaveBeenCalled()
  wake().dismiss()
  expect(wake().hidden).toBe(true)
  expect(stopScreen).toHaveBeenCalledTimes(1)
  inputs = []; latest().disconnect(); await vi.advanceTimersByTimeAsync(0)
  expect(wake()).toMatchObject({ hidden: true, enabled: false, micNotice: { kind: 'paused' } })
  wake().engage('hotkey') // cannot listen until a mic is back
  expect(wake().hidden).toBe(true)
  inputs = ['laptop']; deviceChange(); await vi.advanceTimersByTimeAsync(850)
  expect(wake()).toMatchObject({ hidden: true, enabled: true, micNotice: { kind: 'fallback', label: labels.laptop } })
  wake().engage() // an unprompted conversation is not a hotkey press
  expect(window.senti?.restoreWindow).not.toHaveBeenCalled()
  expect(window.senti?.hudShow).not.toHaveBeenCalled()
  wake().engage('hotkey')
  expect(window.senti?.restoreWindow).toHaveBeenCalledOnce()
  expect(wake()).toMatchObject({ hidden: false, talking: true })
  expect(startScreen).not.toHaveBeenCalled()
  wake().dismiss()
  wake().stop(); wake().engage('hotkey')
  expect(stopScreen).toHaveBeenCalledTimes(2) // just the two dismissals
  await wake().start()
  expect(wake()).toMatchObject({ hidden: true, talking: false })
  expect(window.senti?.restoreWindow).toHaveBeenCalledOnce()
  expect(startScreen).not.toHaveBeenCalled()
})

it('does not report a speech model load failure as a microphone pause', async () => {
  loadModel.mockRejectedValue(new Error('Model missing'))
  const start = wake().start()
  await vi.advanceTimersByTimeAsync(1300); await start
  expect(wake()).toMatchObject({ enabled: false, micNotice: null, status: expect.stringMatching(/speech model/i) })
  expect(media.getUserMedia).not.toHaveBeenCalled()
})

it('keeps the open conversation and history through a brief interval with no input at all', async () => {
  useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
  await wake().start()
  wake().engage(); await hear('first question')
  inputs = []; latest().disconnect(); await vi.advanceTimersByTimeAsync(0)
  expect(wake()).toMatchObject({ talking: true, enabled: false, micNotice: { kind: 'paused' } })
  inputs = ['laptop']; deviceChange(); await vi.advanceTimersByTimeAsync(850)
  await hear('a follow-up without a wake word')
  expect(ask.mock.calls[1][0]).toEqual([
    { role: 'user', content: 'first question' }, { role: 'assistant', content: 'Answer.' },
    { role: 'user', content: 'a follow-up without a wake word' },
  ])
  inputs = []; latest().disconnect(); await vi.advanceTimersByTimeAsync(46_000)
  expect(wake()).toMatchObject({ talking: false, state: 'off', micNotice: { kind: 'paused' } })
  expect(startScreen).not.toHaveBeenCalled(); expect(stopScreen).not.toHaveBeenCalled()
})

it('visibly pauses without inputs, resumes on reconnect, and honors permission off', async () => {
  await wake().start()
  inputs = []; deviceChange()
  await vi.advanceTimersByTimeAsync(850)
  expect(wake()).toMatchObject({ state: 'off', enabled: false, status: expect.stringMatching(/paused/i) })
  expect(audioCapture.isRecording()).toBe(false)
  inputs = ['laptop']; deviceChange()
  await vi.advanceTimersByTimeAsync(850)
  expect(wake()).toMatchObject({ state: 'listening', enabled: true })
  expect(latest().id).toBe('laptop')
  inputs = []; latest().disconnect()
  await vi.advanceTimersByTimeAsync(0)
  inputs = ['usb']; deviceChange()
  useSettingsStore.getState().setPermissions({ alwaysListening: false })
  await vi.advanceTimersByTimeAsync(850)
  expect(wake()).toMatchObject({ state: 'off', enabled: false, status: 'Not listening.' })
  expect(tracks.map(t => t.id)).toEqual(['usb', 'laptop'])
})

it.each(['initial open', 'reopen'])('stop during %s releases a late stream and cannot be undone by a delayed event', async phase => {
  if (phase === 'reopen') await wake().start()
  let complete!: () => void
  openGate = new Promise<void>(resolve => { complete = resolve })
  const pending = phase === 'initial open' ? wake().start() : wake().switchMic()
  await vi.advanceTimersByTimeAsync(0)
  expect(audioCapture.getStatus().state).toBe('requesting')
  deviceChange()
  wake().stop()
  complete()
  await pending
  await wake().switchMic()
  deviceChange()
  await vi.advanceTimersByTimeAsync(1500)
  expect(tracks.length).toBe(phase === 'initial open' ? 1 : 2)
  expect(tracks.every(t => t.readyState === 'ended')).toBe(true)
  expect(wake()).toMatchObject({ state: 'off', enabled: false, status: 'Not listening.' })
})

it('a fresh start after stop owns the only live stream even if the obsolete acquisition resolves later', async () => {
  let complete!: () => void
  openGate = new Promise<void>(resolve => { complete = resolve })
  const old = wake().start()
  await vi.advanceTimersByTimeAsync(0)
  wake().stop()
  openGate = undefined
  const fresh = wake().start()
  const duplicate = wake().start()
  await Promise.all([old, fresh, duplicate])
  const owned = latest()
  complete()
  await vi.advanceTimersByTimeAsync(0)
  expect(tracks).toHaveLength(2)
  expect(tracks.filter(t => t.readyState === 'live')).toEqual([owned])
  expect(wake().enabled).toBe(true)
})

it('coalesces picker changes during acquisition and applies the latest choice', async () => {
  await wake().start()
  AudioCapture.chooseMic('laptop', labels.laptop)
  let complete!: () => void
  openGate = new Promise<void>(resolve => { complete = resolve })
  const first = wake().switchMic()
  await vi.advanceTimersByTimeAsync(0)
  expect(audioCapture.getStatus().state).toBe('requesting')
  AudioCapture.chooseMic('usb', labels.usb)
  const second = wake().switchMic()
  const duplicate = wake().switchMic()
  complete()
  await Promise.all([first, second, duplicate])
  expect(tracks.map(t => t.id)).toEqual(['usb', 'laptop', 'usb'])
  expect(tracks.filter(t => t.readyState === 'live')).toEqual([latest()])
})

it('never feeds private editor speech into the recorder when recovering mid-reply', async () => {
  await wake().start()
  wake().engage()
  ask.mockResolvedValueOnce({ text: 'Working.', action: { name: 'get_active_file', args: {} } })
  await hear('read my file')
  expect(wake()).toMatchObject({ state: 'speaking', detail: 'Private editor text' })
  inputs = ['laptop']; latest().disconnect()
  await vi.advanceTimersByTimeAsync(0)
  expect(latest().id).toBe('laptop')
  feed(0.4, 18) // loudspeaker playback on the fallback mic while private speech is active
  await vi.advanceTimersByTimeAsync(2201)
  feed(0, 25) // would finalize and transcribe the leaked speech if recording resumed early
  await vi.advanceTimersByTimeAsync(0)
  expect(transcribe).toHaveBeenCalledTimes(1)
  await hear('real next turn')
})
