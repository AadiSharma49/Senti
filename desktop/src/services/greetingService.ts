import { api } from './api'
import { connectivityMode } from './connectivity'

/**
 * greetingService - fetches the AI greeting to play on unlock and speaks it
 * aloud with the browser's built-in text-to-speech, choosing the best
 * available natural voice (a calmer, deeper "assistant" delivery). The
 * greeting is composed server-side (dashboard) in the device's language when
 * linked; otherwise a varied local greeting is used. No API key on the device.
 */
const GREETING_PATH = '/api/device/greeting'
/** A greeting that arrives late is worse than the local one that is ready now. */
const GREETING_TIMEOUT_MS = 8_000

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
  // Known to be offline: greet from here, at once, rather than spend the
  // wait finding out again.
  if (connectivityMode() === 'offline') return { text: localGreeting(), audio: null }
  const res = await api<{ greeting?: string; audio?: string }>(
    `${GREETING_PATH}?lang=${encodeURIComponent(lang)}`, { proactive: true, timeoutMs: GREETING_TIMEOUT_MS }
  )
  // Unlinked, offline, or rate limited — never block an unlock on the network.
  if (!res.ok) return { text: localGreeting(), audio: null }

  const data = res.data || {}
  const text =
    typeof data.greeting === 'string' && data.greeting.trim() ? data.greeting.trim() : localGreeting()
  const audio = typeof data.audio === 'string' && data.audio.startsWith('data:audio') ? data.audio : null
  return { text, audio }
}

interface PlaybackRequest { manual: boolean }
interface OutputDevice {
  synth?: SpeechSynthesis
  start: (finish: () => void, started: () => void) => void
  detach: () => void
  stop: () => void
}

// One request may be loading voices while the previous output is still audible.
// Neither a wait timeout nor an idle wake store means that output has ended.
let preparing: PlaybackRequest | undefined
let playing: (PlaybackRequest & { stop: () => void; synth?: SpeechSynthesis }) | undefined
export function isManualSpeechActive(): boolean {
  return !!(preparing?.manual || playing?.manual)
}

function playOutput(
  request: PlaybackRequest, device: OutputDevice, waitMs: number, stopAtDeadline: boolean,
  signal?: AbortSignal, allowed?: () => boolean, onStarted?: () => void,
): Promise<void> {
  return new Promise(resolve => {
    const permitted = () => (!allowed || allowed()) && !signal?.aborted
    const ready = () => permitted() && preparing === request
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      device.detach()
      if (playing?.stop === stop) playing = undefined
      resolve()
    }
    const stop = () => {
      const owns = playing?.stop === stop
      finish()
      if (owns) device.stop()
    }
    // For ordinary manual replies only the wait expires. The single owner's
    // end/error handlers remain until playback finishes or a new reply stops it.
    const timer = setTimeout(stopAtDeadline ? stop : resolve, waitMs)
    signal?.addEventListener('abort', stop)
    try {
      if (!ready()) return finish()
      const previous = playing
      previous?.stop()
      // Stopping a previous utterance already reset this synth's shared queue.
      if (device.synth && device.synth !== previous?.synth) {
        if (!ready()) return finish()
        device.synth.cancel()
      }
      if (!ready()) return finish()
      playing = { manual: request.manual, stop, synth: device.synth }
      device.start(finish, () => {
        try { if (playing?.stop === stop && permitted()) onStarted?.() } catch { /* optional reporting */ }
      })
    } catch {
      stop()
    }
  })
}

// --- Voice selection ------------------------------------------------

let cachedVoices: SpeechSynthesisVoice[] | null = null

function loadVoices(synth: SpeechSynthesis, signal?: AbortSignal): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    const now = synth.getVoices()
    if (now.length || signal?.aborted) return resolve(now)
    // Voices load asynchronously on first use.
    const finish = () => {
      clearTimeout(timer)
      synth.removeEventListener('voiceschanged', finish)
      signal?.removeEventListener('abort', finish)
      resolve(signal?.aborted ? [] : synth.getVoices())
    }
    const timer = setTimeout(finish, 1500)
    synth.addEventListener('voiceschanged', finish)
    signal?.addEventListener('abort', finish)
  })
}

/** Score voices to prefer natural/neural, assistant-like ones matching the language. */
function pickVoice(voices: SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice | null {
  if (!voices.length) return null
  const base = lang.split('-')[0].toLowerCase()
  // Preferred voice names for a calm, deep "Jarvis" feel (Windows/Edge neural).
  const preferredNames = ['guy', 'ryan', 'davis', 'tony', 'christopher', 'brian', 'george', 'david']

  const score = (v: SpeechSynthesisVoice): number => {
    let s = 0
    const name = v.name.toLowerCase()
    const vlang = v.lang.toLowerCase()
    if (vlang.startsWith(lang.toLowerCase())) s += 100
    else if (vlang.startsWith(base)) s += 60
    if (/natural|neural|online/.test(name)) s += 40
    if (preferredNames.some((n) => name.includes(n))) s += 25
    if (!v.localService) s += 5 // cloud voices are usually higher quality
    return s
  }

  const ranked = [...voices].sort((a, b) => score(b) - score(a))
  // Only accept if it at least matches the language family; else null (fallback to default).
  const top = ranked[0]
  return top && top.lang.toLowerCase().startsWith(base) ? top : ranked.find((v) => v.lang.toLowerCase().startsWith('en')) || top
}

/**
 * The voices worth choosing from right now. Private text only ever goes to an
 * on-device voice. Offline, an online voice would simply say nothing — so
 * when this machine has on-device voices they are used instead, and "I'm
 * offline right now" is actually heard.
 */
function speakable(voices: SpeechSynthesisVoice[], localOnly: boolean): SpeechSynthesisVoice[] {
  const onDevice = voices.filter(v => v.localService)
  if (localOnly) return onDevice
  return connectivityMode() === 'offline' && onDevice.length ? onDevice : voices
}

/**
 * Speak a greeting: play the human-voice audio when available, otherwise
 * fall back to the browser's built-in voice. onStarted reports accepted playback.
 */
export async function say(greeting: Greeting, lang: string, signal?: AbortSignal, allowed?: () => boolean, onStarted?: () => void): Promise<void> {
  // Automatic callers always carry a signal or permission guard; manual replies
  // don't. Reject an automatic request before it can supersede a manual one.
  const manual = !signal && !allowed
  if (signal?.aborted || allowed?.() === false || (!manual && isManualSpeechActive())) return
  const request = preparing = { manual }
  const { localOnly, audio } = greeting
  try {
    if (!localOnly && audio) {
      const clip = new Audio(audio)
      return playOutput(request, {
        start: (finish, started) => {
          clip.onended = clip.onerror = finish
          clip.play().then(started, finish)
        },
        detach: () => { clip.onended = clip.onerror = null },
        stop: () => clip.pause(),
      }, 12_000, !manual, signal, allowed, onStarted)
    }
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (!synth) return
    if (!cachedVoices?.length) {
      const voices = await loadVoices(synth, signal)
      if (preparing !== request || signal?.aborted || allowed?.() === false) return
      cachedVoices = voices
    }
    // A full source file or test log is not useful as a minutes-long utterance.
    // Keep the actual result on the HUD and voice a clearly bounded preview.
    const text = localOnly && greeting.text.length > 320
      ? `${greeting.text.slice(0, 320)}… End of preview.` : greeting.text
    const voice = pickVoice(speakable(cachedVoices, !!localOnly), lang)
    // An unspecified/default voice can also be online. When there is no offline
    // voice, speak only this non-sensitive notice and leave the result on screen.
    const utter = new SpeechSynthesisUtterance(localOnly && !voice ? 'The editor result is on screen. No offline voice is available.' : text)
    if (voice) utter.voice = voice
    utter.lang = voice?.lang || lang
    utter.rate = 0.96
    utter.pitch = 0.9
    utter.volume = 1
    return playOutput(request, {
      synth,
      start: (finish, started) => {
        utter.onend = utter.onerror = finish
        synth.speak(utter)
        started()
      },
      detach: () => { utter.onend = utter.onerror = null },
      stop: () => synth.cancel(),
    }, localOnly ? 35_000 : 9000, !!localOnly || !manual, signal, allowed, onStarted)
  } catch {
    // No audio device/voice — the outcome is still shown locally.
  } finally {
    if (preparing === request) preparing = undefined
  }
}

/** Speak text aloud with the browser voice. Resolves when speech ends (or times out). */
export function speak(text: string, lang: string, localOnly = false, signal?: AbortSignal, allowed?: () => boolean, onStarted?: () => void): Promise<void> {
  return say({ text, audio: null, localOnly }, lang, signal, allowed, onStarted)
}

