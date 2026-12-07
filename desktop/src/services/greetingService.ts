import { api } from './api'
import { useSettingsStore } from '../state/settingsStore'
import {
  DEFAULT_VOICE_PITCH,
  DEFAULT_VOICE_RATE,
  PREVIEW_SAMPLE_TEXT,
  checkSavedVoiceAvailability,
  clampPitch,
  clampRate,
  findInstalledVoice,
  pickDefaultVoice,
  resolveVoice,
  wantsServerAudio,
  type CustomVoiceSlot,
  type VoiceNotice,
} from './voiceChoice'

/**
 * greetingService - fetches the AI greeting to play on unlock and speaks all
 * assistant replies aloud using the user's chosen voice (Automatic/ElevenLabs,
 * any installed system TTS voice, or the user's custom voice slot), falling
 * back cleanly with a visible notice if a saved voice becomes unavailable.
 */
const GREETING_PATH = '/api/device/greeting'

const LANG_KEY = 'senti:language'

/**
 * The language Senti speaks and listens in.
 *
 * A saved choice wins over the OS locale, because the two often disagree:
 * plenty of people run Windows in English but would rather be spoken to in
 * their own language. Empty means "follow the system".
 */
export function deviceLang(): string {
  try {
    const saved = localStorage.getItem(LANG_KEY)
    if (saved) return saved
  } catch {
    // storage unavailable — fall through to the system locale
  }
  try {
    return navigator.language || 'en-US'
  } catch {
    return 'en-US'
  }
}

export function savedLang(): string {
  try {
    return localStorage.getItem(LANG_KEY) || ''
  } catch {
    return ''
  }
}

export function setLang(tag: string): void {
  try {
    if (tag) localStorage.setItem(LANG_KEY, tag)
    else localStorage.removeItem(LANG_KEY)
  } catch {
    // ignore — the system locale still applies
  }
}

/** Offered in the Control Center. Whisper handles all of these on-device. */
export const LANGUAGES: { tag: string; label: string }[] = [
  { tag: '', label: 'Follow system' },
  { tag: 'en-US', label: 'English' },
  { tag: 'hi-IN', label: 'हिन्दी / Hindi' },
  { tag: 'es-ES', label: 'Español' },
  { tag: 'fr-FR', label: 'Français' },
  { tag: 'de-DE', label: 'Deutsch' },
  { tag: 'pt-BR', label: 'Português' },
  { tag: 'ja-JP', label: '日本語' },
  { tag: 'zh-CN', label: '中文' },
  { tag: 'ar-SA', label: 'العربية' },
  { tag: 'ru-RU', label: 'Русский' },
]

function timeOfDay(): string {
  const h = new Date().getHours()
  return h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'
}

function localGreeting(): string {
  const cap = `Good ${timeOfDay()}`
  const options = [
    `${cap}. Systems are green and ready.`,
    `${cap}. Welcome back — everything's secure.`,
    `${cap}. You're verified. Let's get to work.`,
    `Welcome back. All systems nominal.`,
    `${cap}. Good to hear your voice again.`,
  ]
  return options[Math.floor(Math.random() * options.length)]
}

export interface Greeting {
  text: string
  /** data: URI of human-voice audio (ElevenLabs), or null → use browser TTS. */
  audio: string | null
  /** This text must never be given to a non-local voice or replaced by model audio. */
  localOnly?: boolean
}

/** Get a greeting: from the account (in the device's language) if linked, else local. */
export async function fetchGreeting(lang: string): Promise<Greeting> {
  const wantAudio = wantsServerAudio(useSettingsStore.getState().voice)
  const ttsParam = wantAudio ? '' : '&tts=0'
  const res = await api<{ greeting?: string; audio?: string }>(
    `${GREETING_PATH}?lang=${encodeURIComponent(lang)}${ttsParam}`
  )
  // Unlinked, offline, or rate limited — never block an unlock on the network.
  if (!res.ok) return { text: localGreeting(), audio: null }

  const data = res.data || {}
  const text =
    typeof data.greeting === 'string' && data.greeting.trim() ? data.greeting.trim() : localGreeting()
  const audio = typeof data.audio === 'string' && data.audio.startsWith('data:audio') ? data.audio : null
  return { text, audio }
}

// --- Voice fallback notice state -------------------------------------------

let voiceNotice: VoiceNotice | null = null
const voiceNoticeListeners = new Set<(notice: VoiceNotice | null) => void>()

export function getVoiceNotice(): VoiceNotice | null {
  return voiceNotice
}

export function onVoiceNotice(cb: (notice: VoiceNotice | null) => void): () => void {
  voiceNoticeListeners.add(cb)
  cb(voiceNotice)
  return () => voiceNoticeListeners.delete(cb)
}

export function dismissVoiceNotice(): void {
  setVoiceNotice(null)
}

function setVoiceNotice(next: VoiceNotice | null): void {
  if (
    voiceNotice?.kind === next?.kind &&
    voiceNotice?.missingLabel === next?.missingLabel &&
    voiceNotice?.fallbackLabel === next?.fallbackLabel &&
    voiceNotice?.message === next?.message
  ) {
    return
  }
  voiceNotice = next
  for (const cb of voiceNoticeListeners) cb(voiceNotice)
}

// --- Active playback tracking (safe cancellation across voice switches) -----

interface ActivePlayback {
  id: number
  cancel: () => void
}

let playbackSeq = 0
let activePlayback: ActivePlayback | null = null

/** Cleanly stop any in-progress speech or preview, resolving its Promise without error. */
export function stopSpeaking(): void {
  playbackSeq++
  const current = activePlayback
  activePlayback = null
  current?.cancel()
}

/** Play pre-generated human-voice audio. Resolves when it ends, is cancelled, or times out. */
function playAudio(dataUri: string): Promise<void> {
  const myId = ++playbackSeq
  activePlayback?.cancel()
  activePlayback = null

  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let audio: HTMLAudioElement | null = null

    const finish = (stopElement: boolean) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      if (activePlayback?.id === myId) activePlayback = null
      if (audio) {
        audio.onended = null
        audio.onerror = null
        if (stopElement) {
          try {
            audio.pause()
          } catch {
            // ignore
          }
        }
      }
      resolve()
    }

    try {
      audio = new Audio(dataUri)
      activePlayback = { id: myId, cancel: () => finish(true) }
      audio.onended = () => finish(false)
      audio.onerror = () => finish(false)
      timer = setTimeout(() => finish(true), 12000)
      const p = audio.play()
      if (p && typeof p.catch === 'function') p.catch(() => finish(false))
    } catch {
      finish(false)
    }
  })
}

// --- Live system voice discovery -------------------------------------------

function getSpeechSynthesis(): SpeechSynthesis | undefined {
  return typeof window !== 'undefined' ? window.speechSynthesis : undefined
}

/** Synchronously read whatever system TTS voices are already loaded right now. */
export function getSystemVoicesSync(): SpeechSynthesisVoice[] {
  const synth = getSpeechSynthesis()
  if (!synth || typeof synth.getVoices !== 'function') return []
  try {
    return synth.getVoices()
  } catch {
    return []
  }
}

/** Query currently installed system TTS voices (always live, never permanently stale). */
export function listSystemVoices(): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    const synth = getSpeechSynthesis()
    if (!synth || typeof synth.getVoices !== 'function') return resolve([])
    try {
      const now = synth.getVoices()
      if (now.length) return resolve(now)
    } catch {
      return resolve([])
    }
    // Voices load asynchronously on first use in Chromium/Electron.
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = () => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      try {
        resolve(synth.getVoices())
      } catch {
        resolve([])
      }
    }
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', finish, { once: true })
    }
    timer = setTimeout(finish, 1500)
  })
}

/** Subscribe to OS voice install/uninstall changes. Returns an unsubscribe function. */
export function onSystemVoicesChanged(cb: () => void): () => void {
  const synth = getSpeechSynthesis()
  if (!synth || typeof synth.addEventListener !== 'function') return () => {}
  synth.addEventListener('voiceschanged', cb)
  return () => {
    try {
      synth.removeEventListener?.('voiceschanged', cb)
    } catch {
      // ignore
    }
  }
}

/**
 * Verify the saved voice against currently installed system voices and update
 * the visible fallback notice (e.g. on boot or when voices change).
 */
export async function verifySavedVoice(lang = deviceLang()): Promise<VoiceNotice | null> {
  const settings = useSettingsStore.getState().voice
  if (settings.selection.kind === 'auto') {
    setVoiceNotice(null)
    return null
  }
  const voices = await listSystemVoices()
  const notice = checkSavedVoiceAvailability(settings, voices, lang)
  setVoiceNotice(notice)
  return notice
}

function speakUtterance(
  synth: SpeechSynthesis,
  myId: number,
  text: string,
  voice: SpeechSynthesisVoice | null,
  lang: string,
  rate: number,
  pitch: number,
  localOnly: boolean
): Promise<void> {
  if (myId !== playbackSeq) return Promise.resolve()

  return new Promise<void>((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let utter: SpeechSynthesisUtterance | null = null

    const finish = (cancelSynth: boolean) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      if (activePlayback?.id === myId) activePlayback = null
      if (utter) {
        utter.onend = null
        utter.onerror = null
      }
      if (cancelSynth) {
        try {
          synth.cancel()
        } catch {
          // ignore
        }
      }
      resolve()
    }

    try {
      utter = new SpeechSynthesisUtterance(text)
      if (voice) utter.voice = voice
      utter.lang = voice?.lang || lang
      utter.rate = clampRate(rate)
      utter.pitch = clampPitch(pitch)
      utter.volume = 1
      activePlayback = { id: myId, cancel: () => finish(true) }
      try {
        synth.cancel()
      } catch {
        // ignore
      }
      timer = setTimeout(() => finish(localOnly), localOnly ? 35_000 : 9000)
      utter.onend = () => finish(false)
      utter.onerror = () => finish(false)
      synth.speak(utter)
    } catch {
      finish(false)
    }
  })
}

/**
 * Speak a greeting or reply: play server-rendered human-voice audio only when
 * the user is on Automatic mode (and not localOnly), otherwise speak with the
 * configured system or custom voice (with automatic fallback + visible notice).
 */
export async function say(greeting: Greeting, lang: string): Promise<void> {
  const settings = useSettingsStore.getState().voice
  if (!greeting.localOnly && greeting.audio && wantsServerAudio(settings)) {
    setVoiceNotice(null)
    await playAudio(greeting.audio)
    return
  }
  // A full source file or test log is not useful as a minutes-long utterance.
  // Keep the actual result on the HUD and voice a clearly bounded preview.
  const text =
    greeting.localOnly && greeting.text.length > 320
      ? `${greeting.text.slice(0, 320)}… End of preview.`
      : greeting.text
  await speak(text, lang, greeting.localOnly)
}

/** Speak text aloud with the chosen (or fallback) system voice. Resolves when speech ends. */
export async function speak(text: string, lang: string, localOnly = false): Promise<void> {
  const synth = getSpeechSynthesis()
  if (!synth) return
  const myId = ++playbackSeq
  activePlayback?.cancel()
  activePlayback = null

  try {
    const voices = await listSystemVoices()
    if (myId !== playbackSeq) return

    const settings = useSettingsStore.getState().voice
    const resolved = resolveVoice(settings, voices, lang, localOnly)

    if (resolved.fellBack && resolved.notice) {
      setVoiceNotice(resolved.notice)
    } else if (!localOnly) {
      setVoiceNotice(null)
    }

    // An unspecified/default voice can also be online. When there is no offline
    // voice, speak only this non-sensitive notice and leave the result on screen.
    const spokenText = resolved.noOfflineVoice
      ? 'The editor result is on screen. No offline voice is available.'
      : text

    await speakUtterance(
      synth,
      myId,
      spokenText,
      resolved.voice,
      lang,
      resolved.rate,
      resolved.pitch,
      localOnly
    )
  } catch {
    // No audio device/voice — the outcome is still shown locally.
  }
}

// --- Live voice preview (used by Settings panel) ----------------------------

export type VoicePreviewTarget =
  | { kind: 'auto' }
  | { kind: 'system'; voiceURI: string; voiceName?: string; lang?: string; rate?: number; pitch?: number }
  | { kind: 'custom'; slot: CustomVoiceSlot }

/**
 * Play a short live sample in a specific voice without changing the user's
 * saved selection or mutating fallback notices.
 */
export async function previewVoice(
  target: VoicePreviewTarget,
  lang = deviceLang(),
  sampleText = PREVIEW_SAMPLE_TEXT
): Promise<{ ok: boolean; error?: string }> {
  const synth = getSpeechSynthesis()
  if (!synth) return { ok: false, error: 'System text-to-speech is unavailable on this device.' }

  const myId = ++playbackSeq
  activePlayback?.cancel()
  activePlayback = null

  try {
    const voices = await listSystemVoices()
    if (myId !== playbackSeq) return { ok: true }

    let voice: SpeechSynthesisVoice | null = null
    let rate = DEFAULT_VOICE_RATE
    let pitch = DEFAULT_VOICE_PITCH

    if (target.kind === 'auto') {
      voice = pickDefaultVoice(voices, lang)
    } else if (target.kind === 'system') {
      voice = findInstalledVoice(voices, target.voiceURI, target.voiceName, target.lang)
      if (!voice) {
        return { ok: false, error: 'That voice is no longer installed on this PC.' }
      }
      rate = clampRate(target.rate)
      pitch = clampPitch(target.pitch)
    } else {
      voice = findInstalledVoice(voices, target.slot.voiceURI, target.slot.voiceName, target.slot.lang)
      if (!voice) {
        return {
          ok: false,
          error: `Backing voice "${target.slot.voiceName}" is not installed on this PC.`,
        }
      }
      rate = clampRate(target.slot.rate)
      pitch = clampPitch(target.slot.pitch)
    }

    await speakUtterance(synth, myId, sampleText, voice, lang, rate, pitch, false)
    return { ok: true }
  } catch {
    return { ok: false, error: "Couldn't play a preview right now." }
  }
}

export function stopVoicePreview(): void {
  stopSpeaking()
}
