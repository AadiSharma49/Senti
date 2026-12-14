import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { isId } from '@/lib/http'
import { SESSION_STALE_MS } from '@/lib/remote'
import { readScreenFrame, REMOTE_SCREEN_SIGNAL_KIND } from '@/lib/screenFrames'

export const runtime = 'nodejs'

// Reuse the session mailbox's storage and cascade, but not its wire protocol.
// One reserved row per session, never returned or consumed by /remote/signal.
const FRAME_STALE_MS = 3_000
const frameKey = (id: string) => `screen:${id}`
const sessionId = (req: Request) => new URL(req.url).searchParams.get('id') ?? ''
const badId = () => NextResponse.json({ error: 'Bad session ID' }, { status: 400, headers: NO_STORE })
const active = (userId: string) => ({ userId, state: 'active', heartbeatAt: { gte: new Date(Date.now() - SESSION_STALE_MS) } })

/** Only the verified viewer can read fresh frames for this session. */
export async function GET(req: Request) {
  const auth = await authenticateDevice(req, 'remoteFrameRead')
  if (!auth.ok) return auth.response
  const id = sessionId(req)
  if (!isId(id)) return badId()

  // Scope payload selection itself to the viewer and the current session lease.
  const frame = await prisma.remoteSignal.findFirst({
    where: {
      id: frameKey(id), sessionId: id, kind: REMOTE_SCREEN_SIGNAL_KIND, fromViewer: false,
      createdAt: { gte: new Date(Date.now() - FRAME_STALE_MS) },
      session: { ...active(auth.device.userId), viewerDeviceId: auth.device.id },
    },
    select: { payload: true },
  })
  return NextResponse.json({ frame: frame?.payload ?? null }, { headers: NO_STORE })
}

/** Only the controlled target can publish, and only for a verified live session. */
export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'remoteFrameWrite')
  if (!auth.ok) return auth.response
  const id = sessionId(req)
  if (!isId(id)) return badId()
  const frame = await readScreenFrame(req)
  if (!frame.ok) return frame.response

  const session = await prisma.remoteSession.findFirst({
    where: { id, ...active(auth.device.userId), targetDeviceId: auth.device.id },
    select: { id: true },
  })
  if (!session) return NextResponse.json({ error: 'No active session' }, { status: 403, headers: NO_STORE })

  const key = frameKey(id)
  const latest = { payload: frame.data, createdAt: new Date() }
  await prisma.remoteSignal.upsert({
    where: { id: key },
    create: { id: key, sessionId: id, fromViewer: false, kind: REMOTE_SCREEN_SIGNAL_KIND, ...latest },
    update: latest,
  })
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}

/** Let the target remove the last frame even if the session has already ended. */
export async function DELETE(req: Request) {
  const auth = await authenticateDevice(req, 'frameStop')
  if (!auth.ok) return auth.response
  const id = sessionId(req)
  if (!isId(id)) return badId()

  await prisma.remoteSignal.deleteMany({
    where: {
      id: frameKey(id), sessionId: id, kind: REMOTE_SCREEN_SIGNAL_KIND, fromViewer: false,
      session: { userId: auth.device.userId, targetDeviceId: auth.device.id },
    },
  })
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
