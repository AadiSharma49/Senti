import { NextResponse } from 'next/server'
import { dbEnabled, prisma } from './prisma'
import { hashToken } from './crypto'
import { rateLimit, clientIp, type RateLimit } from './ratelimit'
import { NO_STORE } from './http'

export { NO_STORE }

/**
 * The gate in front of every /api/device/* route.
 *
 * These endpoints serve the Sentinel desktop app, which makes its calls from the
 * Electron MAIN process (Node) — not from a web page. So:
 *
 *  - A legitimate request carries NO Origin header. Browsers always attach one
 *    on cross-origin requests, so we reject any request that has one. This is
 *    strictly stronger than the CORS `*` it replaces: instead of telling every
 *    website "help yourself", we tell every website "no".
 *  - Tokens are looked up by SHA-256, never compared in plaintext, so a stolen
 *    database yields no working credentials.
 *  - Everything is rate limited, so a guessed or stolen token can't be hammered.
 */

/** Per-route budgets. Vision and chat hit paid external LLM/TTS APIs, so they are tight. */
export const LIMITS = {
  chat: { limit: 20, windowMs: 60_000 },
  greeting: { limit: 20, windowMs: 60_000 },
  policy: { limit: 60, windowMs: 60_000 },
  /**
   * High-frequency feeds: screen frames (1/s), watching a sibling's screen,
   * clipboard sync. These MUST NOT share the policy bucket — a screen share
   * alone is 60 req/min, which would starve command polling and heartbeats
   * sharing that budget, and "remote control goes flaky while sharing" is
   * exactly the kind of bug nobody can diagnose from the outside.
   */
  stream: { limit: 300, windowMs: 60_000 },
  // Separate, bounded budgets: JPEG fallback must not spend the requests ICE
  // needs to escape that fallback, or interrupt the host's session checks.
  rtcSignal: { limit: 240, windowMs: 60_000 }, // 350ms negotiation polling + trickle ICE
  remoteInput: { limit: 300, windowMs: 60_000 },
  remoteSession: { limit: 90, windowMs: 60_000 },
  /** Setting or clearing a machine's remote PIN (runs 32 MiB scrypt). */
  remotePin: { limit: 5, windowMs: 60_000 },
  /** Reading whether a remote PIN is set when Control Center opens. */
  remotePinRead: { limit: 20, windowMs: 60_000 },
  /** Starting a remote session or submitting its PIN / one-time email code. */
  remoteAuth: { limit: 10, windowMs: 60_000 },
  frameWrite: { limit: 300, windowMs: 60_000 },
  frameRead: { limit: 300, windowMs: 60_000 },
  remoteFrameWrite: { limit: 310, windowMs: 60_000 }, // 200ms cadence
  remoteFrameRead: { limit: 300, windowMs: 60_000 },
  frameStop: { limit: 60, windowMs: 60_000 }, // Frame traffic cannot spend the stop budget.
  /** Screen vision: paid multimodal LLM (Groq/Gemini). */
  vision: { limit: 15, windowMs: 60_000 },
  /** Crash reports: a human-confirmed, occasional event — never an automatic feed. */
  crashReport: { limit: 5, windowMs: 60_000 },
  /** Unauthenticated attempts (bad/absent token) — brute-force defence. */
  reject: { limit: 30, windowMs: 60_000 },
} satisfies Record<string, RateLimit>

function deny(error: string, status: number, extra?: Record<string, string>) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store', ...extra } })
}

function bearer(req: Request): string | null {
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}

export type DeviceAuth =
  | { ok: true; device: { id: string; userId: string; name: string } }
  | { ok: false; response: NextResponse }

/**
 * Authenticate a device request. `route` selects the rate-limit budget.
 * Returns the device, or the response to send back.
 */
export async function authenticateDevice(req: Request, route: keyof typeof LIMITS): Promise<DeviceAuth> {
  // Not callable from a web page. The desktop speaks from Node, so it has no Origin.
  if (req.headers.get('origin')) {
    return { ok: false, response: deny('Not callable from a browser', 403) }
  }

  const ip = clientIp(req)
  const token = bearer(req)

  if (!token) {
    const rl = rateLimit(`noauth:${ip}`, LIMITS.reject)
    if (!rl.ok) return { ok: false, response: deny('Too many requests', 429, { 'Retry-After': String(rl.retryAfter) }) }
    if (!dbEnabled) return { ok: false, response: deny('Accounts not configured', 503) }
    return { ok: false, response: deny('Missing device token', 401) }
  }

  // Rate limit on the token's HASH — never key a cache on a raw credential.
  const tokenHash = hashToken(token)
  const rl = rateLimit(`dev:${tokenHash}:${route}`, LIMITS[route])
  if (!rl.ok) {
    return { ok: false, response: deny('Too many requests', 429, { 'Retry-After': String(rl.retryAfter) }) }
  }

  if (!dbEnabled) return { ok: false, response: deny('Accounts not configured', 503) }

  const device = await prisma.device.findUnique({ where: { tokenHash } })
  if (!device) {
    // Failed tokens are cheap to guess only if we let them be.
    const bad = rateLimit(`badtoken:${ip}`, LIMITS.reject)
    if (!bad.ok) return { ok: false, response: deny('Too many requests', 429, { 'Retry-After': String(bad.retryAfter) }) }
    return { ok: false, response: deny('Invalid device token', 401) }
  }

  return { ok: true, device: { id: device.id, userId: device.userId, name: device.name } }
}

/**
 * Responses from device routes are per-device and must never be cached.
 *
 * `NO_STORE` lives in lib/http.ts (shared with browser routes) and is
 * re-exported here so existing imports keep working.
 */
