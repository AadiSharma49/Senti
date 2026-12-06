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

/**
 * Ceiling on one frame's data URI (≈366 KiB of JPEG once base64 is undone).
 *
 * Sized from what the PC really sends — `canvas.toDataURL('image/jpeg', 0.5)`
 * at ≤1280px wide, measured with the same Chromium encoder Electron ships:
 * a dense code editor is ~343k chars at 16:9 and ~377k at 16:10, an ordinary
 * web page ~180–220k. So every landscape screen fits at full quality with
 * headroom, while a client that tries to park megabytes in the one live
 * `ScreenFrame` row (rewritten up to 5×/s, re-read by every viewer) cannot.
 * Taller captures (a portrait monitor is ~1M chars) are the PC's job to shrink:
 * screenShare.ts steps its resolution/quality down until the frame fits.
 */
const MAX_FRAME_CHARS = 500_000
/**
 * The frame plus its JSON envelope (`{"data":"…","sharing":true}`). A data URI
 * is ASCII, so characters and bytes are the same thing here. Enforced by
 * `readJson` while the body streams in, so an oversized upload is dropped
 * mid-flight instead of being buffered and then refused.
 */
const MAX_BODY = MAX_FRAME_CHARS + 1024

/**
 * One answer for "that frame is too big", whether the body cap or the frame
 * check caught it. It carries the limits as numbers so the PC can shrink its
 * next frame to fit rather than guess (see screenShare.ts).
 */
function frameTooLarge() {
  return NextResponse.json(
    {
      error:
        `Screen frame too large. A frame's data URI may be at most ${MAX_FRAME_CHARS} characters ` +
        `(about ${Math.floor((MAX_FRAME_CHARS * 3) / 4 / 1024)} KiB of image). ` +
        'Send a smaller or more compressed frame.',
      code: 'frame_too_large',
      maxFrameChars: MAX_FRAME_CHARS,
      maxBodyBytes: MAX_BODY,
    },
    { status: 413, headers: NO_STORE }
  )
}

/** POST — store the newest frame (and whether the PC is still sharing). */
export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'frameWrite')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response.status === 413 ? frameTooLarge() : read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const data = typeof body.data === 'string' ? body.data : ''
  const sharing = body.sharing !== false

  // Size before shape: an oversized frame is a 413 the PC can adapt to, not a
  // generic 400 it can only retry.
  if (data.length > MAX_FRAME_CHARS) return frameTooLarge()
  if (!isImageDataUri(data))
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
