import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_VOICE_PITCH,
  DEFAULT_VOICE_RATE,
  DEFAULT_VOICE_SETTINGS,
  VOICE_SETTINGS_KEY,
  checkSavedVoiceAvailability,
  normalizeVoiceSettings,
  resolveVoice,
  sortSystemVoices,
  wantsServerAudio,
  type CustomVoiceSlot,
  type VoiceLike,
  type VoiceNotice,
} from '../voiceChoice'
import type { Utterance } from '../../types/audio'

// Drive the real wakeStore / greetingStore / greetingService / settingsStore /
// assistantService / proactive / vision paths, replacing only OS/network I/O.
const { transcribe, recording } = vi.hoisted(() => ({
  transcribe: vi.fn(),
  recording: { emit: (_u: Utterance) => {}, active: false },
}))
vi.mock('../speechRecognition', () => ({
  loadSpeechRecognition: async () => {},
  transcribeRaw: transcribe,
}))
vi.mock('../audioCapture', () => ({
  audioCapture: {
    start() {},
    stop() {},
    subscribe: () => () => {},
    onDeviceLost: () => () => {},
    getStatus: () => ({ fallbackFrom: null }),
  },
}))
vi.mock('../utteranceRecorder', () => ({
  UtteranceRecorder: class {
    onUtterance(fn: typeof recording.emit) {
      recording.emit = fn
    }
    start() {
      recording.active = true
    }
    stop() {
      recording.active = false
    }
  },
}))

class FakeUtterance {
  voice: VoiceLike | null = null
  lang = ''
  rate = 1
  pitch = 1
  volume = 1
  onend: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public text: string) {}
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => map.clear(),
    dump: () => Object.fromEntries(map.entries()),
  }
}

const VOICES: VoiceLike[] = [
  { voiceURI: 'ms-guy-online', name: 'Microsoft Guy Online (Natural)', lang: 'en-US', localService: false },
  { voiceURI: 'ms-david-local', name: 'Microsoft David Desktop', lang: 'en-US', localService: true },
  { voiceURI: 'ms-zira-local', name: 'Microsoft Zira Desktop', lang: 'en-US', localService: true },
  { voiceURI: 'ms-heera-local', name: 'Microsoft Heera Desktop', lang: 'hi-IN', localService: true },
]

function createMockSynth(initialVoices: VoiceLike[] = VOICES, opts: { manualEnd?: boolean } = {}) {
  let installed = [...initialVoices]
  const spoken: FakeUtterance[] = []
  const cancel = vi.fn()
  const listeners = new Map<string, Set<() => void>>()
  const speak = vi.fn((u: FakeUtterance) => {
    spoken.push(u)
    if (!opts.manualEnd) u.onend?.()
  })
  return {
    synth: {
      getVoices: () => installed,
      speak,
      cancel,
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set())
        listeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn)
      },
    },
    spoken,
    speak,
    cancel,
    setVoices: (next: VoiceLike[]) => {
      installed = [...next]
      for (const fn of listeners.get('voiceschanged') ?? []) fn()
    },
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Pure voice resolution, custom slot normalization, sorting
// ---------------------------------------------------------------------------
describe('voiceChoice resolution and normalization', () => {
  it('sorts installed voices with language matches first and deduplicates by voiceURI', () => {
    const dupes = [...VOICES, VOICES[1]]
    const sorted = sortSystemVoices(dupes, 'hi-IN')
    expect(sorted).toHaveLength(VOICES.length)
    expect(sorted[0].voiceURI).toBe('ms-heera-local')
  })

  it('sanitizes corrupt persisted data and clamps custom voice rate/pitch cleanly', () => {
    expect(normalizeVoiceSettings(null)).toEqual(DEFAULT_VOICE_SETTINGS)
    expect(normalizeVoiceSettings({ selection: { kind: 'bogus' } })).toEqual(DEFAULT_VOICE_SETTINGS)

    const cleaned = normalizeVoiceSettings({
      selection: { kind: 'custom' },
      customVoice: {
        label: '  My\n\tNarrator  ',
        voiceURI: 'ms-zira-local',
        voiceName: 'Microsoft Zira Desktop',
        lang: 'en-US',
        rate: 99,
        pitch: -3,
      },
    })
    expect(cleaned.selection).toEqual({ kind: 'custom' })
    expect(cleaned.customVoice).toEqual({
      label: 'My Narrator',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
      rate: 2,
      pitch: 0.5,
    })
  })

  it('requests server audio only in auto mode, never when a system or custom voice is selected', () => {
    expect(wantsServerAudio({ selection: { kind: 'auto' }, customVoice: null })).toBe(true)
    expect(
      wantsServerAudio({
        selection: { kind: 'system', voiceURI: 'ms-zira-local', voiceName: 'Microsoft Zira Desktop', lang: 'en-US' },
        customVoice: null,
      })
    ).toBe(false)
    expect(wantsServerAudio({ selection: { kind: 'custom' }, customVoice: null })).toBe(false)
  })

  it('keeps localOnly private speech on an offline voice even if the user selected an online voice', () => {
    const settings = normalizeVoiceSettings({
      selection: { kind: 'system', voiceURI: 'ms-guy-online', voiceName: 'Microsoft Guy Online (Natural)', lang: 'en-US' },
      customVoice: null,
    })
    const res = resolveVoice(settings, VOICES, 'en-US', true)
    expect(res.voice?.localService).toBe(true)
    expect(res.fellBack).toBe(false)
    expect(res.noOfflineVoice).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 2. Persistence across restart (localStorage + Electron main file boot)
// ---------------------------------------------------------------------------
describe('voice settings persistence across restarts', () => {
  it('persists a selected system voice and a labelled custom voice slot across a full module restart (localStorage)', async () => {
    vi.resetModules()
    const storage = makeMemoryStorage()
    const mock = createMockSynth(VOICES)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', { speechSynthesis: mock.synth })

    // Session 1: user picks a system voice, then configures and activates a custom voice slot.
    const { useSettingsStore } = await import('../../state/settingsStore')
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
    })
    expect(JSON.parse(storage.getItem(VOICE_SETTINGS_KEY)!).selection.voiceURI).toBe('ms-zira-local')

    const customSlot: CustomVoiceSlot = {
      label: 'Studio Zira',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
      rate: 1.15,
      pitch: 1.05,
    }
    useSettingsStore.getState().setCustomVoice(customSlot, true)

    // Simulate a full app restart: reload all modules fresh with the same localStorage.
    vi.resetModules()
    const restartedStore = (await import('../../state/settingsStore')).useSettingsStore
    const restartedSpeech = await import('../greetingService')

    expect(restartedStore.getState().voice).toEqual({
      selection: { kind: 'custom' },
      customVoice: customSlot,
    })

    await restartedSpeech.say({ text: 'Welcome back after restart.', audio: 'data:audio/mpeg;base64,IGNORED' }, 'en-US')
    expect(mock.spoken).toHaveLength(1)
    expect(mock.spoken[0].voice?.voiceURI).toBe('ms-zira-local')
    expect(mock.spoken[0].rate).toBe(1.15)
    expect(mock.spoken[0].pitch).toBe(1.05)
    expect(restartedSpeech.getVoiceNotice()).toBeNull()
  })

  it('persists via Electron main-process IPC and restores from voiceSettingsAtBoot even if localStorage is wiped (port change)', async () => {
    vi.resetModules()
    const storage1 = makeMemoryStorage()
    let savedInMainFile: unknown = null
    const persistVoiceSettings = vi.fn(async (data: unknown) => {
      savedInMainFile = structuredClone(data)
      return true
    })
    vi.stubGlobal('localStorage', storage1)
    vi.stubGlobal('window', {
      senti: { voiceSettingsAtBoot: null, persistVoiceSettings },
    })

    const { useSettingsStore } = await import('../../state/settingsStore')
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-heera-local',
      voiceName: 'Microsoft Heera Desktop',
      lang: 'hi-IN',
    })
    expect(persistVoiceSettings).toHaveBeenCalledTimes(1)
    expect(savedInMainFile).toBeTruthy()

    // Simulate restart on a brand-new localhost port (empty localStorage), reading from main's voice.json.
    vi.resetModules()
    const freshStorage = makeMemoryStorage()
    vi.stubGlobal('localStorage', freshStorage)
    vi.stubGlobal('window', {
      senti: { voiceSettingsAtBoot: savedInMainFile, persistVoiceSettings },
    })

    const restartedStore = (await import('../../state/settingsStore')).useSettingsStore
    expect(restartedStore.getState().voice.selection).toEqual({
      kind: 'system',
      voiceURI: 'ms-heera-local',
      voiceName: 'Microsoft Heera Desktop',
      lang: 'hi-IN',
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Fallback on missing voice with visible notice (never silent failure)
// ---------------------------------------------------------------------------
describe('fallback when saved voice becomes unavailable', () => {
  it('falls back cleanly to default voice and emits a visible notice when a saved system voice is uninstalled', async () => {
    vi.resetModules()
    const storage = makeMemoryStorage()
    const mock = createMockSynth(VOICES)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', { speechSynthesis: mock.synth })

    const { useSettingsStore } = await import('../../state/settingsStore')
    const speech = await import('../greetingService')

    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-aria-removed',
      voiceName: 'Microsoft Aria Natural',
      lang: 'en-US',
    })

    const notices: Array<VoiceNotice | null> = []
    const off = speech.onVoiceNotice((n) => notices.push(n))

    await speech.say({ text: 'Hello from fallback.', audio: null }, 'en-US')

    // Spoke cleanly using the sensible default (Microsoft Guy Online Natural).
    expect(mock.spoken).toHaveLength(1)
    expect(mock.spoken[0].text).toBe('Hello from fallback.')
    expect(mock.spoken[0].voice?.voiceURI).toBe('ms-guy-online')
    expect(mock.spoken[0].rate).toBe(DEFAULT_VOICE_RATE)
    expect(mock.spoken[0].pitch).toBe(DEFAULT_VOICE_PITCH)

    // Emitted a clear, visible notice naming both the missing voice and the fallback.
    const latest = notices.at(-1)
    expect(latest).not.toBeNull()
    expect(latest?.kind).toBe('fallback')
    expect(latest?.message).toContain('Microsoft Aria Natural')
    expect(latest?.message).toContain('Microsoft Guy Online (Natural)')

    // Switching to an installed voice clears the fallback notice.
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-david-local',
      voiceName: 'Microsoft David Desktop',
      lang: 'en-US',
    })
    await speech.verifySavedVoice('en-US')
    expect(speech.getVoiceNotice()).toBeNull()
    off()
  })

  it('falls back cleanly with a visible notice when a custom voice backing voice is uninstalled or missing', async () => {
    vi.resetModules()
    const storage = makeMemoryStorage()
    // Uninstall Zira while keeping Guy and David.
    const remaining = VOICES.filter((v) => v.voiceURI !== 'ms-zira-local')
    const mock = createMockSynth(remaining)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', { speechSynthesis: mock.synth })

    const { useSettingsStore } = await import('../../state/settingsStore')
    const speech = await import('../greetingService')

    useSettingsStore.getState().setCustomVoice(
      {
        label: 'Late Night',
        voiceURI: 'ms-zira-local',
        voiceName: 'Microsoft Zira Desktop',
        lang: 'en-US',
        rate: 0.85,
        pitch: 0.8,
      },
      true
    )

    await speech.say({ text: 'Testing custom fallback.', audio: null }, 'en-US')

    expect(mock.spoken).toHaveLength(1)
    expect(mock.spoken[0].voice?.voiceURI).toBe('ms-guy-online')
    expect(speech.getVoiceNotice()?.message).toContain('Late Night')
    expect(speech.getVoiceNotice()?.message).toContain('Microsoft Zira Desktop')

    // Also handle corrupted/missing custom slot while selection is still 'custom'.
    const missingSlotNotice = checkSavedVoiceAvailability(
      { selection: { kind: 'custom' }, customVoice: null },
      remaining,
      'en-US'
    )
    expect(missingSlotNotice?.message).toContain('Your saved custom voice')
  })
})

// ---------------------------------------------------------------------------
// 4. Switching voices mid-conversation does not crash an in-progress response
// ---------------------------------------------------------------------------
describe('switching voices mid-conversation', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('switching voices while a response is actively speaking does not crash it and applies immediately on the next turn', async () => {
    vi.useFakeTimers()
    const storage = makeMemoryStorage()
    // manualEnd: utterances stay in-flight until we explicitly fire onend()!
    const mock = createMockSynth(VOICES, { manualEnd: true })
    const api = vi.fn(async (req: { path: string; body?: Record<string, unknown> }) => {
      if (req.path.endsWith('/chat')) {
        return { ok: true, status: 200, data: { reply: 'First answer.', audio: null, action: null } }
      }
      return { ok: true, status: 200, data: {} }
    })

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', {
      senti: { api },
      setTimeout,
      clearTimeout,
      speechSynthesis: mock.synth,
    })

    const { useSettingsStore, DEFAULT_PERMISSIONS } = await import('../../state/settingsStore')
    const { useWakeStore } = await import('../../state/wakeStore')

    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-david-local',
      voiceName: 'Microsoft David Desktop',
      lang: 'en-US',
    })

    await useWakeStore.getState().start()

    // Turn 1: trigger wake + question; speech starts in David and stays IN-PROGRESS.
    transcribe.mockResolvedValueOnce('Hey Sentinel, what is two plus two')
    recording.emit({ duration: 1 } as Utterance)
    await vi.advanceTimersByTimeAsync(0)

    expect(useWakeStore.getState().state).toBe('speaking')
    expect(mock.spoken).toHaveLength(1)
    expect(mock.spoken[0].voice?.voiceURI).toBe('ms-david-local')

    // MID-RESPONSE: user switches to a custom voice while Turn 1 is still speaking!
    useSettingsStore.getState().setCustomVoice(
      {
        label: 'Fast Zira',
        voiceURI: 'ms-zira-local',
        voiceName: 'Microsoft Zira Desktop',
        lang: 'en-US',
        rate: 1.25,
        pitch: 1.05,
      },
      true
    )

    // In-progress utterance was NOT crashed or prematurely aborted; finish it now.
    expect(useWakeStore.getState().state).toBe('speaking')
    mock.spoken[0].onend?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(useWakeStore.getState().state).toBe('listening')
    expect(useWakeStore.getState().talking).toBe(true)

    // Turn 2 in the SAME conversation: immediately uses the newly selected custom voice!
    api.mockResolvedValueOnce({ ok: true, status: 200, data: { reply: 'Second answer.', audio: null, action: null } })
    transcribe.mockResolvedValueOnce('And what is three plus three')
    recording.emit({ duration: 1 } as Utterance)
    await vi.advanceTimersByTimeAsync(0)

    expect(mock.spoken).toHaveLength(2)
    expect(mock.spoken[1].voice?.voiceURI).toBe('ms-zira-local')
    expect(mock.spoken[1].rate).toBe(1.25)
    expect(mock.spoken[1].pitch).toBe(1.05)

    mock.spoken[1].onend?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(useWakeStore.getState().state).toBe('listening')

    useWakeStore.getState().stop()
  })

  it('previewing a voice mid-response cancels active speech cleanly without crashing or hanging the conversation', async () => {
    vi.useFakeTimers()
    const storage = makeMemoryStorage()
    const mock = createMockSynth(VOICES, { manualEnd: true })
    const api = vi.fn(async (req: { path: string }) => {
      if (req.path.endsWith('/chat')) {
        return { ok: true, status: 200, data: { reply: 'Long explanation in progress.', audio: null, action: null } }
      }
      return { ok: true, status: 200, data: {} }
    })

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', {
      senti: { api },
      setTimeout,
      clearTimeout,
      speechSynthesis: mock.synth,
    })

    const { useSettingsStore, DEFAULT_PERMISSIONS } = await import('../../state/settingsStore')
    const { useWakeStore } = await import('../../state/wakeStore')
    const { previewVoice } = await import('../greetingService')

    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-david-local',
      voiceName: 'Microsoft David Desktop',
      lang: 'en-US',
    })

    await useWakeStore.getState().start()

    transcribe.mockResolvedValueOnce('Hey Sentinel, explain gravity')
    recording.emit({ duration: 1 } as Utterance)
    await vi.advanceTimersByTimeAsync(0)

    expect(useWakeStore.getState().state).toBe('speaking')
    expect(mock.spoken).toHaveLength(1)

    // User opens Settings and clicks Preview on Zira while the assistant is mid-sentence.
    const previewPromise = previewVoice({
      kind: 'system',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
    })
    await vi.advanceTimersByTimeAsync(0)

    // The in-progress response promise resolved cleanly (no hang, no crash) and wakeStore returned to listening!
    expect(useWakeStore.getState().state).toBe('listening')
    expect(useWakeStore.getState().talking).toBe(true)
    expect(mock.spoken).toHaveLength(2)
    expect(mock.spoken[1].voice?.voiceURI).toBe('ms-zira-local')

    // Finish the preview utterance.
    mock.spoken[1].onend?.()
    await expect(previewPromise).resolves.toEqual({ ok: true })

    useWakeStore.getState().stop()
  })

  it('switching from auto (server audio) to a system voice while a reply is in-flight uses the new voice cleanly', async () => {
    const storage = makeMemoryStorage()
    const mock = createMockSynth(VOICES)
    const audioPause = vi.fn()
    const audioPlay = vi.fn(() => Promise.resolve())
    let activeAudio: { onended?: (() => void) | null; pause: () => void } | null = null
    class FakeAudio {
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      play = audioPlay
      pause = audioPause
      constructor(public src: string) {
        activeAudio = this
      }
    }

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('Audio', FakeAudio)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', { speechSynthesis: mock.synth })

    const { useSettingsStore } = await import('../../state/settingsStore')
    const speech = await import('../greetingService')

    // Start playing ElevenLabs server audio in auto mode.
    const p1 = speech.say({ text: 'Server audio.', audio: 'data:audio/mpeg;base64,AAA' }, 'en-US')
    expect(audioPlay).toHaveBeenCalledTimes(1)
    expect(activeAudio).not.toBeNull()

    // Mid-playback: user switches to a system voice and triggers a preview -> old Audio pauses & resolves cleanly.
    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-david-local',
      voiceName: 'Microsoft David Desktop',
      lang: 'en-US',
    })
    const previewRes = await speech.previewVoice({
      kind: 'system',
      voiceURI: 'ms-david-local',
      voiceName: 'Microsoft David Desktop',
      lang: 'en-US',
    })
    await p1 // must resolve immediately, not hang for 12s
    expect(audioPause).toHaveBeenCalledTimes(1)
    expect(previewRes).toEqual({ ok: true })

    // Next say() ignores server audio because user chose a system voice.
    await speech.say({ text: 'Now in David.', audio: 'data:audio/mpeg;base64,BBB' }, 'en-US')
    expect(audioPlay).toHaveBeenCalledTimes(1) // no new Audio played
    expect(mock.spoken.at(-1)?.voice?.voiceURI).toBe('ms-david-local')
  })
})

// ---------------------------------------------------------------------------
// 5. Wired across every speaking path (greeting, chat, vision, proactive)
// ---------------------------------------------------------------------------
describe('wired through every speaking code path', () => {
  it('routes unlock greeting, chat, vision, and proactive speech through the chosen voice and skips server TTS when local/custom', async () => {
    vi.resetModules()
    const storage = makeMemoryStorage()
    const mock = createMockSynth(VOICES)
    const requests: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = []
    const api = vi.fn(async (req: { path: string; method?: string; body?: Record<string, unknown> }) => {
      requests.push(structuredClone(req))
      if (req.path.startsWith('/api/device/greeting')) {
        return { ok: true, status: 200, data: { greeting: 'Good morning.', audio: null } }
      }
      if (req.path.startsWith('/api/device/vision')) {
        return { ok: true, status: 200, data: { reply: 'I see your editor.', audio: null } }
      }
      return { ok: true, status: 200, data: { reply: 'Hello there.', audio: null, action: null } }
    })

    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', {
      senti: {
        api,
        screenshotGrab: async () => 'data:image/jpeg;base64,/9j/4AAQ',
      },
      speechSynthesis: mock.synth,
    })

    const { useSettingsStore } = await import('../../state/settingsStore')
    const { useGreetingStore } = await import('../../state/greetingStore')
    const { askSenti } = await import('../assistantService')
    const { lookAtScreen } = await import('../vision')
    const { say } = await import('../greetingService')

    useSettingsStore.getState().setVoiceSelection({
      kind: 'system',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
    })

    // 1. Unlock greeting path
    await useGreetingStore.getState().greet()
    expect(requests[0].path).toContain('tts=0')
    expect(mock.spoken[0].voice?.voiceURI).toBe('ms-zira-local')

    // 2. Chat / proactive path
    const chatReply = await askSenti([{ role: 'user', content: 'Hi' }], 'en-US')
    expect(requests[1].body?.tts).toBe(false)
    await say({ text: chatReply.text, audio: chatReply.audio }, 'en-US')
    expect(mock.spoken[1].voice?.voiceURI).toBe('ms-zira-local')

    // 3. Vision path
    const visionText = await lookAtScreen('What is on screen?')
    expect(requests[2].body?.tts).toBe(false)
    await say({ text: visionText, audio: null }, 'en-US')
    expect(mock.spoken[2].voice?.voiceURI).toBe('ms-zira-local')

    // 4. Previewing an uninstalled voice returns a clear error and does not mutate the saved selection
    const { previewVoice } = await import('../greetingService')
    const badPreview = await previewVoice({
      kind: 'system',
      voiceURI: 'not-installed',
      voiceName: 'Ghost Voice',
      lang: 'en-US',
    })
    expect(badPreview.ok).toBe(false)
    expect(badPreview.error).toContain('no longer installed')
    expect(useSettingsStore.getState().voice.selection).toEqual({
      kind: 'system',
      voiceURI: 'ms-zira-local',
      voiceName: 'Microsoft Zira Desktop',
      lang: 'en-US',
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Settings panel & fallback notice UI rendering
// ---------------------------------------------------------------------------
describe('VoiceSettings and VoiceFallbackNotice UI', () => {
  it('renders Assistant voice section with Automatic, Custom slot, Preview controls, and fallback alert', async () => {
    vi.resetModules()
    const storage = makeMemoryStorage()
    storage.setItem(
      VOICE_SETTINGS_KEY,
      JSON.stringify({
        selection: { kind: 'custom' },
        customVoice: {
          label: 'My Narrator',
          voiceURI: 'ms-missing-voice',
          voiceName: 'Microsoft Removed Voice',
          lang: 'en-US',
          rate: 1.05,
          pitch: 0.95,
        },
      })
    )
    const mock = createMockSynth(VOICES)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    vi.stubGlobal('window', { speechSynthesis: mock.synth })

    const speech = await import('../greetingService')
    const VoiceSettings = (await import('../../components/common/VoiceSettings')).default
    const VoiceFallbackNotice = (await import('../../components/assistant/VoiceFallbackNotice')).default

    // Trigger runtime fallback so the floating notice is active too.
    await speech.verifySavedVoice('en-US')

    const settingsHtml = renderToStaticMarkup(React.createElement(VoiceSettings))
    expect(settingsHtml).toContain('Assistant voice')
    expect(settingsHtml).toContain('Automatic (Default)')
    expect(settingsHtml).toContain('Custom voice slot')
    expect(settingsHtml).toContain('My Narrator')
    expect(settingsHtml).toContain('Unavailable')
    expect(settingsHtml).toContain('Microsoft David Desktop')
    expect(settingsHtml).toContain('Microsoft Zira Desktop')
    expect(settingsHtml).toContain('Preview')
    expect(settingsHtml).toContain('role="alert"')
    expect(settingsHtml).toContain('Microsoft Removed Voice')

    // Floating notice renders the fallback alert when Settings is closed.
    const noticeHtml = renderToStaticMarkup(React.createElement(VoiceFallbackNotice))
    expect(noticeHtml).toContain('role="alert"')
    expect(noticeHtml).toContain('My Narrator')
    expect(noticeHtml).toContain('Microsoft Removed Voice')
    expect(noticeHtml).toContain('Voices')
  })
})
