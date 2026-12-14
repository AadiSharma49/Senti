import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { readScreenFrame, storeManualScreenFrame } from '@/lib/screenFrames'

/** The newest frame from an explicit manual share, visible to the account. */
export const runtime = 'nodejs'

export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'frameWrite')
  if (!auth.ok) return auth.response

  const frame = await readScreenFrame(req)
  if (!frame.ok) return frame.response
  // Old hosts used this endpoint for BOTH manual and remote-only capture. An
  // unscoped upload is ambiguous, even from an otherwise valid device token.
  if (frame.scope !== 'manual') {
    return NextResponse.json({ error: 'Update Sentinel to share a screen manually.' }, { status: 400, headers: NO_STORE })
  }
  const data = storeManualScreenFrame(frame.data)
  await prisma.screenFrame.upsert({
    where: { deviceId: auth.device.id },
    create: { deviceId: auth.device.id, data, sharing: true },
    update: { data, sharing: true },
  })
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}

/** The PC stopped sharing; mark the feed cold. */
export async function DELETE(req: Request) {
  const auth = await authenticateDevice(req, 'frameStop')
  if (!auth.ok) return auth.response

  await prisma.screenFrame.updateMany({
    where: { deviceId: auth.device.id },
    data: { data: '', sharing: false },
  })
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
