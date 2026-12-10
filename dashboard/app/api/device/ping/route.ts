import { NextResponse } from 'next/server'
import { NO_STORE } from '@/lib/http'
import { clientIp, rateLimit } from '@/lib/ratelimit'

/**
 * "Are you there?" — the question the desktop asks while it believes it is
 * offline, so it can come back on its own when the connection returns.
 *
 * It does nothing and knows nothing: no token is read, no database is touched,
 * no model is called, and the answer says only that this server was reached.
 * (Whether the *model* is reachable is something only a real question can
 * establish, and the chat route reports that itself.)
 *
 * Like every /api/device route it is for the desktop's main process, not a web
 * page — a request carrying an Origin header is refused — and it is rate
 * limited per address, so being unauthenticated does not make it free to hammer.
 */
export const runtime = 'nodejs'

const BUDGET = { limit: 60, windowMs: 60_000 }

export async function GET(req: Request) {
  if (req.headers.get('origin')) {
    return NextResponse.json({ error: 'Not callable from a browser' }, { status: 403, headers: NO_STORE })
  }
  const rl = rateLimit(`ping:${clientIp(req)}`, BUDGET)
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfter) } }
    )
  }
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
