import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { hashRemoteCredential, MIN_PIN_LENGTH, MAX_PIN_LENGTH } from '@/lib/remoteAuth'
import { authenticateDevice, LIMITS, NO_STORE } from '@/lib/deviceAuth'
import { rateLimit, clientIp } from '@/lib/ratelimit'
import { readJson } from '@/lib/http'

// The PIN fallback is set from the target device and never returned by the
// API. Store it with a per-PIN salt and a slow password KDF.
export const runtime = 'nodejs'

/** A PIN is 4–12 characters; the JSON envelope is tiny. */
const MAX_BODY = 2 * 1024

function checkPinIpLimit(req: Request, kind: 'read' | 'write'): NextResponse | null {
  if (req.headers.get('origin')) {
    return NextResponse.json({ error: 'Not callable from a browser' }, { status: 403, headers: NO_STORE })
  }
  const budget = kind === 'write' ? LIMITS.remotePin : LIMITS.remotePinRead
  const rl = rateLimit(`remotepin:${kind}:ip:${clientIp(req)}`, budget)
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfter) } }
    )
  }
  return null
}

/** GET — only whether a PIN exists. Never the PIN. */
export async function GET(req: Request) {
  const blocked = checkPinIpLimit(req, 'read')
  if (blocked) return blocked

  const auth = await authenticateDevice(req, 'remotePinRead')
  if (!auth.ok) return auth.response

  const device = await prisma.device.findUnique({ where: { id: auth.device.id } })
  return NextResponse.json({ set: !!device?.remotePinHash }, { headers: NO_STORE })
}

/** POST — set or change this machine's remote PIN. */
export async function POST(req: Request) {
  const blocked = checkPinIpLimit(req, 'write')
  if (blocked) return blocked

  const auth = await authenticateDevice(req, 'remotePin')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const pin = typeof body.pin === 'string' ? body.pin.trim() : ''
  // Length is the range check; control characters are the format check. Do not
  // narrow the alphabet — non-ASCII PINs are legitimate — but never store
  // newlines/NULs that could confuse a future comparison or log line.
  if (pin.length < MIN_PIN_LENGTH || pin.length > MAX_PIN_LENGTH || /[\u0000-\u001F\u007F]/.test(pin))
    return NextResponse.json(
      { error: `PIN must be ${MIN_PIN_LENGTH}-${MAX_PIN_LENGTH} printable characters.` },
      { status: 400, headers: NO_STORE }
    )

  await prisma.device.update({
    where: { id: auth.device.id },
    data: { remotePinHash: await hashRemoteCredential(pin) },
  })
  return NextResponse.json({ ok: true, set: true }, { headers: NO_STORE })
}

/** DELETE — clear the PIN fallback and end any current session. */
export async function DELETE(req: Request) {
  const blocked = checkPinIpLimit(req, 'write')
  if (blocked) return blocked

  const auth = await authenticateDevice(req, 'remotePin')
  if (!auth.ok) return auth.response

  // Lock the target for both changes, like start and verify do.
  await prisma.$transaction([
    prisma.device.update({ where: { id: auth.device.id }, data: { remotePinHash: null } }),
    prisma.remoteSession.updateMany({
      where: { targetDeviceId: auth.device.id, state: { in: ['pending', 'active'] } },
      data: { state: 'ended', endedAt: new Date() },
    }),
  ])
  return NextResponse.json({ ok: true, set: false }, { headers: NO_STORE })
}
