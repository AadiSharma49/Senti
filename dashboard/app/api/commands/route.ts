import { NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { clerkBackendEnabled } from '@/lib/auth'
import { dbEnabled, prisma } from '@/lib/prisma'
import { rateLimit } from '@/lib/ratelimit'
import { isSameOriginRequest } from '@/lib/account'
import {
  COMMAND_ACTIONS,
  NO_STORE,
  isId,
  isValidCommand,
  oneOf,
  parseCommandArgs,
  readJson,
} from '@/lib/http'

/**
 * The phone side of remote control: queue a command for one of YOUR machines.
 *
 * Clerk-authed (this is a browser call, unlike /api/device/*), and every write
 * is scoped to the signed-in user's own devices — you can never queue work on
 * someone else's PC. Being a browser route, it also needs the same-origin gate
 * the other Clerk writes use: a Clerk session cookie must not be enough for a
 * third-party page to lock or power off the machine.
 */
export const runtime = 'nodejs'

/**
 * Queueing a command is a deliberate button tap, not a poll: even rapid volume
 * nudges stay well under 10/min. Keyed per Clerk user (not per IP — this is a
 * browser route, and one household NAT can hide several signed-in users).
 * Reads get their own, looser bucket so a UI refresh never starves a write.
 */
const COMMAND_WRITE_LIMIT = { limit: 10, windowMs: 60_000 }
const COMMAND_READ_LIMIT = { limit: 120, windowMs: 60_000 }
/** A command body is a handful of short fields; 4 KiB is generous. */
const MAX_BODY = 4 * 1024

function tooMany(retryAfter: number) {
  return NextResponse.json(
    { error: 'Too many requests' },
    { status: 429, headers: { ...NO_STORE, 'Retry-After': String(retryAfter) } }
  )
}

export async function POST(req: Request) {
  if (!isSameOriginRequest(req))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  if (!clerkBackendEnabled || !dbEnabled)
    return NextResponse.json({ error: 'Accounts not configured' }, { status: 503, headers: NO_STORE })
  const { userId } = auth()
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

  // Throttle before reading the body or touching the DB, so a flood of
  // lock/power spam costs nothing beyond the auth check.
  const rl = rateLimit(`commands:user:${userId}`, COMMAND_WRITE_LIMIT)
  if (!rl.ok) return tooMany(rl.retryAfter)

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>

  const deviceId = isId(body.deviceId) ? body.deviceId : ''
  const action = oneOf(body.action, COMMAND_ACTIONS)
  if (!deviceId || !action)
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })

  // Validate arguments BEFORE checking ownership, so a malformed command costs
  // no query. A required-but-invalid argument (power mode, volume direction,
  // app name) rejects the whole request rather than queueing a no-op.
  const args = parseCommandArgs(body)
  if (!isValidCommand(action, args))
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })

  // The device must belong to the signed-in user.
  const device = await prisma.device.findFirst({ where: { id: deviceId, userId } })
  if (!device) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  const cmd = await prisma.deviceCommand.create({
    data: { deviceId, action, args: JSON.stringify(args) },
  })

  return NextResponse.json({ id: cmd.id, queued: true }, { headers: NO_STORE })
}

/** Recent commands for a device, so the phone can show what happened. */
export async function GET(req: Request) {
  if (!isSameOriginRequest(req))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  if (!clerkBackendEnabled || !dbEnabled)
    return NextResponse.json({ error: 'Accounts not configured' }, { status: 503, headers: NO_STORE })
  const { userId } = auth()
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

  const rl = rateLimit(`commands:read:user:${userId}`, COMMAND_READ_LIMIT)
  if (!rl.ok) return tooMany(rl.retryAfter)

  const deviceId = new URL(req.url).searchParams.get('deviceId') || ''
  if (!isId(deviceId))
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })
  const device = await prisma.device.findFirst({ where: { id: deviceId, userId } })
  if (!device) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  const commands = await prisma.deviceCommand.findMany({
    where: { deviceId },
    orderBy: { createdAt: 'desc' },
    take: 8,
  })

  return NextResponse.json(
    {
      commands: commands.map((c) => ({
        id: c.id,
        action: c.action,
        state: c.state,
        result: c.result,
        createdAt: c.createdAt,
      })),
    },
    { headers: NO_STORE }
  )
}
