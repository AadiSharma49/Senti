/**
 * voiceChoice — which voice Sentinel speaks with, decided explicitly.
 *
 * Pure logic, no DOM: everything here runs (and is tested) without a browser.
 * Follows the same separation as `micChoice.ts` — missing voices are reported
 * honestly with a fallback notice rather than silently failing or guessing.
 */

export const VOICE_SETTINGS_KEY = 'senti:voiceSettings'

export const DEFAULT_VOICE_RATE = 0.96
export const DEFAULT_VOICE_PITCH = 0.9
export const MIN_VOICE_RATE = 0.5
export const MAX_VOICE_RATE = 2.0
export const MIN_VOICE_PITCH = 0.5
export const MAX_VOICE_PITCH = 1.5
export const MAX_CUSTOM_LABEL_LEN = 60

export const PREVIEW_SAMPLE_TEXT =
  "Hello, I'm Sentinel. This is how I'll sound when we talk."

/** Minimal shape of `SpeechSynthesisVoice`, testable without a browser. */
export interface VoiceLike {
  voiceURI?: string
  name: string
  lang: string
  localService: boolean
  default?: boolean
}

/**
 * A user-defined custom voice slot.
 *
 * The desktop TTS backend is the OS/Chromium SpeechSynthesis engine (which
 * exposes installed system voices and rate/pitch controls, not audio-sample
 * voice cloning), so a custom voice slot pairs a user-supplied label with any
 * installed system voice and optional speed/pitch tuning.
 */
export interface CustomVoiceSlot {
  label: string
  voiceURI: string
  voiceName: string
  lang: string
  rate: number
  pitch: number
}

export type VoiceSelection =
  | { kind: 'auto' }
  | { kind: 'system'; voiceURI: string; voiceName: string; lang: string }
  | { kind: 'custom' }

export interface StoredVoiceSettings {
  selection: VoiceSelection
  customVoice: CustomVoiceSlot | null
}

export interface VoiceNotice {
  kind: 'fallback'
  missingLabel: string
  fallbackLabel: string
  message: string
}

export interface ResolvedSpeechVoice<V extends VoiceLike = VoiceLike> {
  voice: V | null
  rate: number
  pitch: number
  fellBack: boolean
  notice: VoiceNotice | null
  /** True when `localOnly` was requested and no offline voice exists at all. */
  noOfflineVoice: boolean
}

export const DEFAULT_VOICE_SETTINGS: StoredVoiceSettings = {
  selection: { kind: 'auto' },
  customVoice: null,
}

export function voiceIdOf(v: VoiceLike): string {
  return (v.voiceURI || v.name || '').trim()
}

export function clampRate(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_VOICE_RATE
  return Math.round(Math.min(MAX_VOICE_RATE, Math.max(MIN_VOICE_RATE, n)) * 100) / 100
}

export function clampPitch(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_VOICE_PITCH
  return Math.round(Math.min(MAX_VOICE_PITCH, Math.max(MIN_VOICE_PITCH, n)) * 100) / 100
}

export function sanitizeVoiceLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CUSTOM_LABEL_LEN)
}

export function normalizeCustomVoice(raw: unknown): CustomVoiceSlot | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const label = sanitizeVoiceLabel(o.label)
  const voiceURI = typeof o.voiceURI === 'string' ? o.voiceURI.trim().slice(0, 240) : ''
  if (!label || !voiceURI) return null
  const voiceName =
    typeof o.voiceName === 'string' && o.voiceName.trim()
      ? o.voiceName.trim().slice(0, 200)
      : voiceURI
  const lang = typeof o.lang === 'string' ? o.lang.trim().slice(0, 32) : ''
  return {
    label,
    voiceURI,
    voiceName,
    lang,
    rate: clampRate(o.rate),
    pitch: clampPitch(o.pitch),
  }
}

/** Safely coerce any persisted JSON into a valid `StoredVoiceSettings`. Never throws. */
export function normalizeVoiceSettings(raw: unknown): StoredVoiceSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_VOICE_SETTINGS }
  const o = raw as Record<string, unknown>
  const customVoice = normalizeCustomVoice(o.customVoice)
  const sel = o.selection

  if (sel && typeof sel === 'object') {
    const s = sel as Record<string, unknown>
    if (s.kind === 'system') {
      const voiceURI = typeof s.voiceURI === 'string' ? s.voiceURI.trim().slice(0, 240) : ''
      const voiceName =
        typeof s.voiceName === 'string' && s.voiceName.trim()
          ? s.voiceName.trim().slice(0, 200)
          : voiceURI
      const lang = typeof s.lang === 'string' ? s.lang.trim().slice(0, 32) : ''
      if (voiceURI) {
        return {
          selection: { kind: 'system', voiceURI, voiceName, lang },
          customVoice,
        }
      }
    } else if (s.kind === 'custom') {
      // Preserve `kind: 'custom'` even if `customVoice` is missing/corrupted so
      // `resolveVoice` surfaces a clear fallback notice instead of silently resetting.
      return {
        selection: { kind: 'custom' },
        customVoice,
      }
    }
  }

  return { selection: { kind: 'auto' }, customVoice }
}

/**
 * Whether the desktop wants server-rendered human audio (ElevenLabs).
 * When the user picked a specific system or custom voice, skip server TTS so
 * the server doesn't burn credits generating audio the desktop won't play.
 */
export function wantsServerAudio(settings: StoredVoiceSettings): boolean {
  return settings.selection.kind === 'auto'
}

// Preferred voice names for a calm, deep "assistant" feel (Windows/Edge neural).
const PREFERRED_DEFAULT_NAMES = [
  'guy',
  'ryan',
  'davis',
  'tony',
  'christopher',
  'brian',
  'george',
  'david',
]

function defaultVoiceScore(v: VoiceLike, lang: string): number {
  let s = 0
  const name = v.name.toLowerCase()
  const vlang = v.lang.toLowerCase()
  const target = lang.toLowerCase()
  const base = target.split('-')[0]
  if (vlang.startsWith(target)) s += 100
  else if (vlang.startsWith(base)) s += 60
  if (/natural|neural|online/.test(name)) s += 40
  if (PREFERRED_DEFAULT_NAMES.some((n) => name.includes(n))) s += 25
  if (!v.localService) s += 5 // cloud voices are usually higher quality
  return s
}

/** Score voices to prefer natural/neural, assistant-like ones matching the language. */
export function pickDefaultVoice<V extends VoiceLike>(
  voices: readonly V[],
  lang: string
): V | null {
  if (!voices.length) return null
  const base = lang.split('-')[0].toLowerCase()
  const ranked = [...voices].sort(
    (a, b) => defaultVoiceScore(b, lang) - defaultVoiceScore(a, lang)
  )
  const top = ranked[0]
  return top && top.lang.toLowerCase().startsWith(base)
    ? top
    : ranked.find((v) => v.lang.toLowerCase().startsWith('en')) || top
}

/** Deduplicate and order system voices for display: language matches first, then natural, then A–Z. */
export function sortSystemVoices<V extends VoiceLike>(
  voices: readonly V[],
  lang: string
): V[] {
  const seen = new Set<string>()
  const unique: V[] = []
  for (const v of voices) {
    const id = voiceIdOf(v)
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(v)
  }
  const target = lang.toLowerCase()
  const base = target.split('-')[0]
  const rankLang = (v: VoiceLike) => {
    const vl = v.lang.toLowerCase()
    if (vl === target || vl.startsWith(target)) return 0
    if (vl.startsWith(base)) return 1
    return 2
  }
  return unique.sort((a, b) => {
    const la = rankLang(a)
    const lb = rankLang(b)
    if (la !== lb) return la - lb
    const na = /natural|neural|online/i.test(a.name) ? 0 : 1
    const nb = /natural|neural|online/i.test(b.name) ? 0 : 1
    if (na !== nb) return na - nb
    return a.name.localeCompare(b.name)
  })
}

/**
 * Find a saved system voice among currently installed voices.
 * Matches by exact `voiceURI` first; falls back to an unambiguous `name` (+ `lang`)
 * match in case an OS update changed the URI prefix.
 */
export function findInstalledVoice<V extends VoiceLike>(
  voices: readonly V[],
  voiceURI: string,
  voiceName = '',
  lang = ''
): V | null {
  if (!voices.length) return null
  const targetUri = voiceURI.trim()
  if (targetUri) {
    const byUri = voices.find((v) => voiceIdOf(v) === targetUri)
    if (byUri) return byUri
  }
  const name = voiceName.trim()
  if (name) {
    const normLang = lang.trim().toLowerCase()
    if (normLang) {
      const sameNameAndLang = voices.filter(
        (v) => v.name === name && v.lang.toLowerCase() === normLang
      )
      if (sameNameAndLang.length === 1) return sameNameAndLang[0]
    }
    const sameName = voices.filter((v) => v.name === name)
    if (sameName.length === 1) return sameName[0]
  }
  return null
}

function makeFallbackNotice(
  missingLabel: string,
  fallbackVoice: VoiceLike | null,
  detail?: string
): VoiceNotice {
  const fallbackLabel = fallbackVoice ? fallbackVoice.name : 'the system default voice'
  const suffix = detail ? ` (${detail})` : ''
  return {
    kind: 'fallback',
    missingLabel,
    fallbackLabel,
    message: `${missingLabel}${suffix} isn't available right now — fell back to ${fallbackLabel}.`,
  }
}

/**
 * Resolve which concrete system voice, rate, and pitch to use for an utterance.
 *
 * Guarantees:
 *  - Never throws.
 *  - `localOnly` NEVER returns a non-local (cloud) voice.
 *  - Missing saved system/custom voices cleanly fall back to `pickDefaultVoice`
 *    and produce a visible `VoiceNotice`.
 */
export function resolveVoice<V extends VoiceLike>(
  settings: StoredVoiceSettings,
  voices: readonly V[],
  lang: string,
  localOnly = false
): ResolvedSpeechVoice<V> {
  const offlineVoices = voices.filter((v) => v.localService)
  const fallbackPool = localOnly ? offlineVoices : voices
  const fallbackVoice = pickDefaultVoice(fallbackPool, lang)

  if (settings.selection.kind === 'auto') {
    return {
      voice: fallbackVoice,
      rate: DEFAULT_VOICE_RATE,
      pitch: DEFAULT_VOICE_PITCH,
      fellBack: false,
      notice: null,
      noOfflineVoice: localOnly && !fallbackVoice,
    }
  }

  if (settings.selection.kind === 'system') {
    const { voiceURI, voiceName, lang: savedLang } = settings.selection
    const matched = findInstalledVoice(voices, voiceURI, voiceName, savedLang)
    if (matched) {
      if (localOnly && !matched.localService) {
        // Privacy boundary: keep private VS Code output on an offline voice.
        return {
          voice: fallbackVoice,
          rate: DEFAULT_VOICE_RATE,
          pitch: DEFAULT_VOICE_PITCH,
          fellBack: false,
          notice: null,
          noOfflineVoice: !fallbackVoice,
        }
      }
      return {
        voice: matched,
        rate: DEFAULT_VOICE_RATE,
        pitch: DEFAULT_VOICE_PITCH,
        fellBack: false,
        notice: null,
        noOfflineVoice: false,
      }
    }

    const missingLabel = `Saved voice "${voiceName || voiceURI}"`
    return {
      voice: fallbackVoice,
      rate: DEFAULT_VOICE_RATE,
      pitch: DEFAULT_VOICE_PITCH,
      fellBack: true,
      notice: makeFallbackNotice(missingLabel, fallbackVoice),
      noOfflineVoice: localOnly && !fallbackVoice,
    }
  }

  // selection.kind === 'custom'
  const custom = settings.customVoice
  if (!custom) {
    return {
      voice: fallbackVoice,
      rate: DEFAULT_VOICE_RATE,
      pitch: DEFAULT_VOICE_PITCH,
      fellBack: true,
      notice: makeFallbackNotice('Your saved custom voice', fallbackVoice),
      noOfflineVoice: localOnly && !fallbackVoice,
    }
  }

  const matched = findInstalledVoice(voices, custom.voiceURI, custom.voiceName, custom.lang)
  if (matched) {
    if (localOnly && !matched.localService) {
      return {
        voice: fallbackVoice,
        rate: custom.rate,
        pitch: custom.pitch,
        fellBack: false,
        notice: null,
        noOfflineVoice: !fallbackVoice,
      }
    }
    return {
      voice: matched,
      rate: custom.rate,
      pitch: custom.pitch,
      fellBack: false,
      notice: null,
      noOfflineVoice: false,
    }
  }

  return {
    voice: fallbackVoice,
    rate: DEFAULT_VOICE_RATE,
    pitch: DEFAULT_VOICE_PITCH,
    fellBack: true,
    notice: makeFallbackNotice(
      `Custom voice "${custom.label}"`,
      fallbackVoice,
      custom.voiceName || custom.voiceURI
    ),
    noOfflineVoice: localOnly && !fallbackVoice,
  }
}

/**
 * Check whether the currently saved voice is available in `voices`.
 * Returns a `VoiceNotice` when missing, or `null` when healthy (or on `auto`).
 */
export function checkSavedVoiceAvailability<V extends VoiceLike>(
  settings: StoredVoiceSettings,
  voices: readonly V[],
  lang: string
): VoiceNotice | null {
  return resolveVoice(settings, voices, lang, false).notice
}
