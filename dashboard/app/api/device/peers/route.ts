import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { COMMAND_ACTIONS, isId, isValidCommand, oneOf, parseCommandArgs, readJson } from '@/lib/http'

/**
 * Device-to-device control: your LAPTOP's Senti seeing and commanding your PC.
 *
 * The dashboard already does this from a browser (Clerk-authed). This is the
 * same capability for the desktop app itself, authed by device token — so the
 * software shows the same "My Devices" view the website does, and any of your
 * machines can queue a command on any OTHER of your machines.
 *
 * Scoping is the whole security story here: a device may only ever see and
 * command devices belonging to the SAME account. There is no path to another
 * user's hardware.
 */
export const runtime = 'nodejs'

/** A queued command body is a handful of short fields. */
const MAX_BODY = 4 * 1024

/** GET — every device on this account, newest report first; `self` marks the caller. */
export async function GET(req: Request) {
  const auth = await authenticateDevice(req, 'policy')
  if (!auth.ok) return auth.response

  const devices = await prisma.device.findMany({
    where: { userId: auth.device.userId },
    orderBy: { lastSeen: 'desc' },
  })

  return NextResponse.json(
    {
      devices: devices.map((d) => ({
        id: d.id,
        name: d.name,
        os: d.os,
        self: d.id === auth.device.id,
        status: d.status,
        activity: d.activity,
        vitals: d.vitals,
        reportedAt: d.reportedAt,
        lastSeen: d.lastSeen,
      })),
    },
    { headers: NO_STORE }
  )
}

/** POST — queue a command on a SIBLING device (same account, never yourself). */
export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'policy')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const deviceId = isId(body.deviceId) ? body.deviceId : ''
  const action = oneOf(body.action, COMMAND_ACTIONS)
  if (!deviceId || !action)
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })
  // Same argument contract (and required-argument check) as /api/commands.
  const args = parseCommandArgs(body)
  if (!isValidCommand(action, args))
    return NextResponse.json({ error: 'Bad request' }, { status: 400, headers: NO_STORE })
  // Commanding yourself through the cloud would just be a slower local call.
  if (deviceId === auth.device.id)
    return NextResponse.json({ error: 'Target is this device' }, { status: 400, headers: NO_STORE })

  const target = await prisma.device.findFirst({
    where: { id: deviceId, userId: auth.device.userId },
  })
  if (!target) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  // Same arg contract as the dashboard's command route.
  const cmd = await prisma.deviceCommand.create({
    data: { deviceId, action, args: JSON.stringify(args) },
  })

  return NextResponse.json({ id: cmd.id, queued: true }, { headers: NO_STORE })
}
