import { NextResponse } from 'next/server'
import { dbEnabled, prisma } from '@/lib/prisma'
import { tokensMatch } from '@/lib/crypto'
import { clientIp, rateLimit } from '@/lib/ratelimit'
import { NO_STORE } from '@/lib/http'
import { REMOTE_SCREEN_SIGNAL_KIND } from '@/lib/screenFrames'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Housekeeping for remote-control tables. Nothing here is load-bearing for a
 * live session — it only clears rows that are already dead weight:
 *
 *  - Ended/abandoned RemoteSessions older than a day (cascades to their
 *    RemoteSignal/RemoteInput rows automatically — see schema.prisma).
 *  - ScreenFrame rows nobody has refreshed in over an hour (a frame that old
 *    is a stale screenshot, not a live stream).
 *  - Expired file requests and uncollected results (the file endpoint already
 *    refuses to serve these, even before cleanup runs).
 *
 * Call via Vercel Cron (see vercel.json). Requests must carry
 * `Authorization: Bearer <CRON_SECRET>`, which Vercel sends automatically once
 * the env var exists. If the secret is missing in production we FAIL CLOSED:
 * an unauthenticated destructive sweep must not be reachable just because an
 * env var was forgotten. (Local development without the var still runs.)
 */
const SESSION_RETENTION_MS = 24 * 60 * 60_000
const ABANDONED_PENDING_MS = 60 * 60_000
const STALE_FRAME_MS = 60 * 60_000

const CRON_LIMIT = { limit: 5, windowMs: 60_000 }

export async function GET(req: Request) {
  const rl = rateLimit(`cron:cleanup:${clientIp(req)}`, CRON_LIMIT)
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfter) } }
    )
  }

  const secret = process.env.CRON_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503, headers: NO_STORE })
    }
  } else {
    const provided = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
    if (!tokensMatch(provided, secret)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })
    }
  }
  if (!dbEnabled) {
    return NextResponse.json({ error: 'Database not configured' }, { status: 503, headers: NO_STORE })
  }

  const now = Date.now()

  const deadSessions = await prisma.remoteSession.deleteMany({
    where: {
      OR: [
        { state: 'ended', endedAt: { lt: new Date(now - SESSION_RETENTION_MS) } },
        { state: 'pending', createdAt: { lt: new Date(now - ABANDONED_PENDING_MS) } },
      ],
    },
  })

  const staleFrames = await prisma.screenFrame.deleteMany({
    where: { updatedAt: { lt: new Date(now - STALE_FRAME_MS) } },
  })

  const staleRemoteFrames = await prisma.remoteSignal.deleteMany({
    where: { kind: REMOTE_SCREEN_SIGNAL_KIND, createdAt: { lt: new Date(now - STALE_FRAME_MS) } },
  })

  const expiredFileRequests = await prisma.fileRequest.deleteMany({
    where: { expiresAt: { lte: new Date(now) } },
  })

  return NextResponse.json(
    {
      ok: true,
      deletedSessions: deadSessions.count,
      deletedFrames: staleFrames.count + staleRemoteFrames.count,
      deletedFileRequests: expiredFileRequests.count,
    },
    { headers: NO_STORE }
  )
}
