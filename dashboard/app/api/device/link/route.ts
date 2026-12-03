import { NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { clerkBackendEnabled } from '@/lib/auth'
import { dbEnabled } from '@/lib/prisma'
import { createDevice, listDevices, deleteDevice } from '@/lib/db'
import { ensureUser } from '@/lib/user'
import { isSameOriginRequest } from '@/lib/account'
import { rateLimit, clientIp, type RateLimit } from '@/lib/ratelimit'
import { isId, readJson } from '@/lib/http'

/**
 * Device linking (dashboard, authenticated). POST creates a pairing token
 * the user pastes into the desktop app. GET lists the account's devices.
 * DELETE unlinks one.
 */
export const runtime = 'nodejs'

const NO_STORE = { 'Cache-Control': 'no-store' }
/** Pairing-token creation and device unlinking are manual, infrequent clicks. */
const LINK_WRITE_LIMIT: RateLimit = { limit: 10, windowMs: 60_000 }
/** Separate read budget so UI list refreshes after POST/DELETE never starve. */
const LINK_READ_LIMIT: RateLimit = { limit: 30, windowMs: 60_000 }

function tooMany(retryAfter: number) {
  return NextResponse.json(
    { error: 'Too many requests' },
    { status: 429, headers: { ...NO_STORE, 'Retry-After': String(retryAfter) } }
  )
}

function requireUser(
  req: Request,
  kind: 'read' | 'write'
): { ok: true; userId: string } | { ok: false; response: NextResponse } {
  if (!isSameOriginRequest(req)) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE }) }
  }

  const budget = kind === 'write' ? LINK_WRITE_LIMIT : LINK_READ_LIMIT
  const ipRl = rateLimit(`link:${kind}:ip:${clientIp(req)}`, budget)
  if (!ipRl.ok) return { ok: false, response: tooMany(ipRl.retryAfter) }

  if (!clerkBackendEnabled || !dbEnabled) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Accounts not configured' }, { status: 503, headers: NO_STORE }),
    }
  }
  const { userId } = auth()
  if (!userId) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE }),
    }
  }

  const userRl = rateLimit(`link:${kind}:user:${userId}`, budget)
  if (!userRl.ok) return { ok: false, response: tooMany(userRl.retryAfter) }

  return { ok: true, userId }
}

export async function GET(req: Request) {
  const gate = requireUser(req, 'read')
  if (!gate.ok) return gate.response
  const devices = await listDevices(gate.userId)
  // Never leak the token in the list.
  return NextResponse.json(
    devices.map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      status: d.status,
      linked: d.linked,
      lastSeen: d.lastSeen,
    })),
    { headers: NO_STORE }
  )
}

export async function POST(req: Request) {
  const gate = requireUser(req, 'write')
  if (!gate.ok) return gate.response
  // A first-time user has no row yet, and Device.userId is a foreign key —
  // create them (with their real name) before issuing a pairing token.
  await ensureUser()
  const { token } = await createDevice(gate.userId)
  return NextResponse.json({ token }, { headers: NO_STORE })
}

export async function DELETE(req: Request) {
  const gate = requireUser(req, 'write')
  if (!gate.ok) return gate.response
  const read = await readJson(req, 2 * 1024)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const id = isId(body.id) ? body.id : ''
  if (id) await deleteDevice(gate.userId, id)
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
