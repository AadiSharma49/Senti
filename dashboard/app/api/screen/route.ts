import { NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { clerkBackendEnabled } from '@/lib/auth'
import { dbEnabled, prisma } from '@/lib/prisma'
import { rateLimit } from '@/lib/ratelimit'
import { isSameOriginRequest } from '@/lib/account'
import { NO_STORE, isId } from '@/lib/http'

/**
 * The phone/laptop side of the live screen view: read the newest frame for one
 * of YOUR devices. Clerk-authed (a browser call) and scoped to the signed-in
 * user's own devices — you can never watch someone else's machine.
 *
 * The Remote page pulls each device's frame about every 1.2s, so the budget is
 * per user and generous enough for a wall of devices (600/min ≈ ten feeds at
 * full rate) while still bounding a signed-in client that tries to loop it.
 */
export const runtime = 'nodejs'

const SCREEN_LIMIT = { limit: 600, windowMs: 60_000 }

export async function GET(req: Request) {
  if (!isSameOriginRequest(req))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  if (!clerkBackendEnabled || !dbEnabled)
    return NextResponse.json({ error: 'Accounts not configured' }, { status: 503, headers: NO_STORE })
  const { userId } = auth()
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

  const rl = rateLimit(`screen:user:${userId}`, SCREEN_LIMIT)
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfter) } }
    )
  }

  const deviceId = new URL(req.url).searchParams.get('deviceId') || ''
  if (!isId(deviceId))
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })
  // Ownership check: the device must belong to the signed-in user.
  const device = await prisma.device.findFirst({ where: { id: deviceId, userId } })
  if (!device) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  const frame = await prisma.screenFrame.findUnique({ where: { deviceId } })
  if (!frame) return NextResponse.json({ frame: null, sharing: false }, { headers: NO_STORE })

  // Stale after ~10s of no new frame — the PC likely stopped or slept.
  const fresh = Date.now() - new Date(frame.updatedAt).getTime() < 10_000
  return NextResponse.json(
    { frame: frame.data, sharing: frame.sharing && fresh, updatedAt: frame.updatedAt },
    { headers: NO_STORE }
  )
}
