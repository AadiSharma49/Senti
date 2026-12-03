import { NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { clerkBackendEnabled } from '@/lib/auth'
import { dbEnabled } from '@/lib/prisma'
import { listDevices } from '@/lib/db'
import { rateLimit } from '@/lib/ratelimit'
import { isSameOriginRequest } from '@/lib/account'
import { NO_STORE } from '@/lib/http'

/**
 * Live device status for the signed-in user's own phone/browser (Clerk-authed,
 * NOT the device token). Polled by the Remote page every 4s, so it gets a
 * per-user read budget: a signed-in account should not be able to turn a
 * telemetry read into a database loop, and one household IP must not throttle
 * another account.
 */
export const runtime = 'nodejs'

/** 4s polling = 15/min per tab; 60/min leaves room for a few tabs/devices. */
const LIVE_LIMIT = { limit: 60, windowMs: 60_000 }

export async function GET(req: Request) {
  if (!isSameOriginRequest(req))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  if (!clerkBackendEnabled || !dbEnabled)
    return NextResponse.json({ devices: [] }, { status: 401, headers: NO_STORE })
  const userId = auth().userId
  if (!userId) return NextResponse.json({ devices: [] }, { status: 401, headers: NO_STORE })

  const rl = rateLimit(`devicelive:user:${userId}`, LIVE_LIMIT)
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfter) } }
    )
  }

  const devices = await listDevices(userId)
  return NextResponse.json(
    {
      devices: devices.map((d) => ({
        id: d.id,
        name: d.name,
        os: d.os,
        status: d.status,
        activity: d.activity ?? null,
        vitals: d.vitals ?? null,
        reportedAt: d.reportedAt ? d.reportedAt.toISOString() : null,
        lastSeen: d.lastSeen.toISOString(),
      })),
    },
    { headers: NO_STORE }
  )
}
