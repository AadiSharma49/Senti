import { NextResponse } from 'next/server'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { isImageDataUri, readJson } from '@/lib/http'
import { rateLimit, type RateLimit } from '@/lib/ratelimit'
import { describeImage, describeScreenContext } from '@/lib/vision'
import { generateSpeech } from '@/lib/tts'

/**
 * "Look at my screen and help me with this."
 *
 * Two modes:
 *  1. USER ASKED: desktop grabs one frame, sends it here, gets a text answer.
 *     The image is used for this answer and never stored.
 *  2. BACKGROUND WATCH: every 3s the desktop sends a frame with `context: true`
 *     in the body. We return structured JSON (apps, activity, label) instead
 *     of a spoken reply — no TTS needed, the desktop just stores the context.
 */
export const runtime = 'nodejs'

/** A downscaled screenshot is ~200-600KB as base64; this leaves headroom. */
const MAX_IMAGE_CHARS = 4_000_000
/** Image cap plus the data-URI prefix and JSON envelope. */
const MAX_BODY = 5_000_000

/**
 * Interactive "look at my screen" runs a 1200-token vision call + paid TTS,
 * so cap it tighter than the overall 15/min vision bucket in deviceAuth.ts.
 */
const VISION_ASK_LIMIT: RateLimit = { limit: 6, windowMs: 60_000 }

/**
 * Sustained per-device cap across both modes so a stuck background watcher
 * or compromised device cannot burn external vision/LLM spend all day.
 */
const VISION_HOURLY_LIMIT: RateLimit = { limit: 120, windowMs: 60 * 60_000 }

function tooMany(retryAfter: number) {
  return NextResponse.json(
    { error: 'Too many requests' },
    { status: 429, headers: { ...NO_STORE, 'Retry-After': String(retryAfter) } }
  )
}

export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'vision')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const image = typeof body.image === 'string' ? body.image : ''
  const question = typeof body.question === 'string' ? body.question.slice(0, 400) : ''
  const language = typeof body.language === 'string' ? body.language.slice(0, 20) : 'en-US'
  const isContext = body.context === true
  const wantTts = body.tts !== false

  if (!isImageDataUri(image) || image.length > MAX_IMAGE_CHARS)
    return NextResponse.json({ error: 'Bad image' }, { status: 400, headers: NO_STORE })

  // Check interactive burst before hourly so a rejected ask doesn't burn hourly budget.
  if (!isContext) {
    const askRl = rateLimit(`vision:ask:${auth.device.id}`, VISION_ASK_LIMIT)
    if (!askRl.ok) return tooMany(askRl.retryAfter)
  }

  const hourRl = rateLimit(`vision:hour:${auth.device.id}`, VISION_HOURLY_LIMIT)
  if (!hourRl.ok) return tooMany(hourRl.retryAfter)

  // Background watcher: return structured context, no TTS.
  if (isContext) {
    const ctx = await describeScreenContext(image)
    if (!ctx) {
      return NextResponse.json({ error: 'Vision busy' }, { status: 503, headers: NO_STORE })
    }
    return NextResponse.json({ context: ctx }, { headers: NO_STORE })
  }

  // User asked: get a text answer and voice it.
  const answer = await describeImage(image, question || 'What am I looking at, and what should I do?', language)
  if (!answer) {
    const spoken = "I couldn't get a look at your screen just now — my eyes are busy. Try me again in a moment."
    return NextResponse.json(
      { reply: spoken, audio: wantTts ? await generateSpeech(spoken) : null },
      { headers: NO_STORE }
    )
  }

  return NextResponse.json(
    { reply: answer, audio: wantTts ? await generateSpeech(answer) : null },
    { headers: NO_STORE }
  )
}
