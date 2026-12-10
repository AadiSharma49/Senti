/**
 * Human text-to-speech via ElevenLabs. When ELEVENLABS_API_KEY is set, Sentinel
 * speaks in a real, natural human voice (multilingual). Without a key, the
 * desktop falls back to the browser's built-in voice.
 *
 * Runs server-side only — the key never reaches the desktop; the desktop
 * receives finished audio.
 */
import { MIN_USEFUL_MS, TTS_TIMEOUT_MS } from './deadline'

const KEY = process.env.ELEVENLABS_API_KEY
export const humanVoiceEnabled = !!KEY

/**
 * Default: "Brian" — a natural, grounded male voice (free premade). Other
 * free-plan voices: Will bIHbv24MWmeRgasZH58o, Chris iP95p4xoKVk53GoZ742B,
 * Eric cjVigY5qzO86Huf0OWal, Adam pNInz6obpgDQGcFmaJgB (deep).
 * Note: Voice Library voices need a paid ElevenLabs plan; premade ones are free.
 */
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID || 'nPczCjzI2devNBz1zQrb'

/**
 * Turbo v2.5 — multilingual, and much lower latency than multilingual_v2,
 * which matters for back-and-forth conversation.
 */
const MODEL_ID = process.env.ELEVENLABS_MODEL || 'eleven_turbo_v2_5'

/**
 * Generate speech audio for text. Returns a data: URI (audio/mpeg) or null.
 *
 * The voice is a nicety: with null the desktop speaks the text itself. So it
 * is never allowed to hold a finished reply back — it gets `timeoutMs` at
 * most, and is skipped outright when there is no time left to spend on it.
 */
export async function generateSpeech(text: string, timeoutMs: number = TTS_TIMEOUT_MS): Promise<string | null> {
  if (!KEY || !text.trim()) return null
  if (!(timeoutMs >= MIN_USEFUL_MS)) return null
  try {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}`, {
      method: 'POST',
      signal: AbortSignal.timeout(Math.min(TTS_TIMEOUT_MS, timeoutMs)),
      headers: {
        'xi-api-key': KEY,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        text,
        model_id: MODEL_ID,
        // Tuned for a natural, human delivery: some variation (lower stability)
        // and no style exaggeration, which is what makes TTS sound synthetic.
        voice_settings: {
          stability: 0.4,
          similarity_boost: 0.75,
          style: 0,
          use_speaker_boost: true,
        },
      }),
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    return `data:audio/mpeg;base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}
