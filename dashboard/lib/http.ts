import { NextResponse } from 'next/server'

/**
 * Shared request hardening for the dashboard's API routes.
 *
 * `readJson` enforces a byte ceiling WHILE reading the stream. Checking
 * `Content-Length` alone is not enough: a chunked request omits it, so
 * `await req.json()` would happily buffer an unbounded body into memory.
 *
 * The shape/format validators live in ./validation (no framework imports) and
 * are re-exported here so routes have one import for both.
 */
export * from './validation'

export const NO_STORE = { 'Cache-Control': 'no-store' } as const

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE })
}

export type BodyRead =
  | { ok: true; text: string }
  | { ok: false; response: NextResponse }

export type JsonRead =
  | { ok: true; body: unknown }
  | { ok: false; response: NextResponse }

/** Read the request body, refusing anything over `maxBytes` on the way in. */
export async function readBody(req: Request, maxBytes: number): Promise<BodyRead> {
  const declared = Number(req.headers.get('content-length') || '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, response: fail('Payload too large', 413) }
  }
  if (!req.body) return { ok: true, text: '' }

  const reader = req.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, response: fail('Payload too large', 413) }
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } catch {
    return { ok: false, response: fail('Invalid body', 400) }
  }
  return { ok: true, text }
}

/**
 * Parse a JSON body with a size cap. An empty body is `{}` (several routes take
 * an optional body); malformed JSON is a 400 rather than a silent fallthrough.
 */
export async function readJson(req: Request, maxBytes: number): Promise<JsonRead> {
  const read = await readBody(req, maxBytes)
  if (!read.ok) return read
  const raw = read.text.trim()
  if (!raw) return { ok: true, body: {} }
  try {
    return { ok: true, body: JSON.parse(raw) }
  } catch {
    return { ok: false, response: fail('Invalid JSON', 400) }
  }
}
