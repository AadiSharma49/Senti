import { NextResponse } from 'next/server'
import { NO_STORE, isImageDataUri, readJson } from './http'

// ≈366 KiB of image; the PC scales down portrait/high-detail captures to fit.
const MAX_FRAME_CHARS = 500_000
const MAX_BODY = MAX_FRAME_CHARS + 1024

function frameTooLarge() {
  return NextResponse.json({
    error: `Screen frame too large. A frame's data URI may be at most ${MAX_FRAME_CHARS} characters ` +
      `(about ${Math.floor((MAX_FRAME_CHARS * 3) / 4 / 1024)} KiB of image). Send a smaller or more compressed frame.`,
    code: 'frame_too_large',
    maxFrameChars: MAX_FRAME_CHARS,
    maxBodyBytes: MAX_BODY,
  }, { status: 413, headers: NO_STORE })
}

export async function readScreenFrame(req: Request) {
  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return { ok: false as const, response: read.response.status === 413 ? frameTooLarge() : read.response }
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const data = typeof body.data === 'string' ? body.data : ''
  if (data.length > MAX_FRAME_CHARS) return { ok: false as const, response: frameTooLarge() }
  if (!isImageDataUri(data)) {
    return { ok: false as const, response: NextResponse.json({ error: 'Bad frame' }, { status: 400, headers: NO_STORE }) }
  }
  return { ok: true as const, data, scope: body.scope }
}

export const REMOTE_SCREEN_SIGNAL_KIND = 'screen-frame'

const MANUAL_PREFIX = 'manual:'

export function storeManualScreenFrame(data: string): string {
  return MANUAL_PREFIX + data
}

// Legacy ScreenFrame rows do not distinguish remote-only from manual capture.
// Ignore them rather than expose a frame with unknown consent scope.
export function liveManualScreenFrame(row: { data: string; updatedAt: Date; sharing: boolean }): string | null {
  if (!row.sharing || Date.now() - new Date(row.updatedAt).getTime() >= 10_000 || !row.data.startsWith(MANUAL_PREFIX)) return null
  return row.data.slice(MANUAL_PREFIX.length)
}
