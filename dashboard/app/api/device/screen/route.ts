import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { isImageDataUri, readJson } from '@/lib/http'

/**
 * The PC pushes its latest screen frame here so you can watch it live from your
 * phone or laptop. Token-authed (called from the Electron main process), like
 * the rest of /api/device.
 *
 * We keep only the newest frame per device — this is a live view, never a
 * recording. Frames are already downscaled on the PC before upload.
 */
export const runtime = 'nodejs'

/** ~500 KB ceiling on a single frame, so a bad client can't dump huge blobs. */
const MAX_FRAME_CHARS = 500_000
/** Base64 + data-URI prefix + JSON envelope. */
const MAX_BODY = 600 * 1024

/** POST — store the newest frame (and whether the PC is still sharing). */
export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'frameWrite')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const data = typeof body.data === 'string' ? body.data : ''
  const sharing = body.sharing !== false

  if (!isImageDataUri(data) || data.length > MAX_FRAME_CHARS)
    return NextResponse.json({ error: 'Bad frame' }, { status: 400, headers: NO_STORE })

  await prisma.screenFrame.upsert({
    where: { deviceId: auth.device.id },
    create: { deviceId: auth.device.id, data, sharing },
    update: { data, sharing },
  })

  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}

/** DELETE — the PC stopped sharing; mark the feed cold (keep the last frame). */
export async function DELETE(req: Request) {
  const auth = await authenticateDevice(req, 'frameWrite')
  if (!auth.ok) return auth.response

  await prisma.screenFrame.updateMany({
    where: { deviceId: auth.device.id },
    data: { sharing: false },
  })

  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
