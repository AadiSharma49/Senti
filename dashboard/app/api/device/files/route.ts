import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { isId, isSafeRelativePath, readJson } from '@/lib/http'
import { FILE_REQUEST_TTL_MS } from '../../../../../shared/remoteFileProtocol'

/** The requester queues work; the target polls and answers for its own files. */
export const runtime = 'nodejs'

/** Only these folder keys can be named; the device resolves them to real paths. */
const ROOTS = new Set(['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'])
/** Base64 inflates by ~4/3, so this is roughly a 15 MB file. */
const MAX_PAYLOAD = 20_000_000
const MAX_BODY = 8 * 1024
const MAX_RESULT_BODY = MAX_PAYLOAD + 64 * 1024

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

const notFound = () => json({ error: 'Not found' }, 404)

function isFence(after: unknown): after is number {
  return typeof after === 'number' && Number.isSafeInteger(after) && after > 0
}

async function serverClock() {
  // Use one clock across dashboard instances for both the fence and enqueue.
  const wallStart = Date.now()
  const monoStart = performance.now()
  const [sample] = await prisma.$queryRaw<{ now: Date }[]>`
    SELECT date_trunc('milliseconds', clock_timestamp()) AS now
  `
  const time = sample.now.getTime()
  // Count the entire DB round trip against the deadline. It can shorten a
  // request, but application-clock skew or slow responses cannot extend it.
  return {
    time,
    upperBound: () => time + Math.ceil(Math.max(Date.now() - wallStart, performance.now() - monoStart, 0)),
  }
}

/** POST — ask another device to list a folder or hand over a file. */
export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'policy')
  if (!auth.ok) return auth.response
  // Sample before waiting for the body, so delayed validation does not make
  // an older request eligible under a newer grant.
  const clock = await serverClock()
  const createdAt = clock.time

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const deviceId = isId(body.deviceId) ? body.deviceId : ''
  const kind = body.kind
  const root = typeof body.root === 'string' ? body.root : ''
  const relPath = typeof body.relPath === 'string' ? body.relPath.slice(0, 400) : ''

  // The target also checks its allowed folders and resolves the path locally.
  if (!deviceId || deviceId === auth.device.id || (kind !== 'list' && kind !== 'read') ||
      !ROOTS.has(root) || !isSafeRelativePath(relPath)) return json({ error: 'Bad request' }, 400)

  const target = await prisma.device.findFirst({
    where: { id: deviceId, userId: auth.device.userId }, select: { id: true },
  })
  if (!target) return notFound()

  const expiresAt = createdAt + FILE_REQUEST_TTL_MS
  if (expiresAt <= clock.upperBound()) return notFound()
  const fr = await prisma.fileRequest.create({
    data: { deviceId, requesterDeviceId: auth.device.id, kind, root, relPath,
      createdAt: new Date(createdAt), expiresAt: new Date(expiresAt) },
    select: { id: true },
  })
  return json({ id: fr.id })
}

/** GET — requester result (id), target's queue (after), or a new consent fence. */
export async function GET(req: Request) {
  const auth = await authenticateDevice(req, 'policy')
  if (!auth.ok) return auth.response

  const params = new URL(req.url).searchParams
  const id = params.get('id')
  const afterParam = params.get('after')
  if (id !== null) {
    if (!isId(id) || afterParam !== null) return json({ error: 'Bad request' }, 400)
    const owner = { id, requesterDeviceId: auth.device.id }
    const clock = await serverClock()
    const fr = await prisma.fileRequest.findFirst({
      where: { ...owner, expiresAt: { gt: new Date(clock.upperBound()) } },
      select: { state: true, payload: true, error: true, expiresAt: true },
    })
    // Expired, missing and not-yours are indistinguishable.
    if (!fr || fr.expiresAt.getTime() <= clock.upperBound()) return notFound()
    if (fr.state === 'pending') return json({ state: 'pending', payload: null, error: null })

    // Only the requester whose DELETE wins may retrieve a completed answer.
    const { count } = await prisma.fileRequest.deleteMany({
      where: { ...owner, state: fr.state, expiresAt: { gt: new Date(clock.upperBound()) } },
    })
    if (!count || fr.expiresAt.getTime() <= clock.upperBound()) return notFound()
    return json({ state: fr.state, payload: fr.payload, error: fr.error })
  }

  const clock = await serverClock()
  const serverTime = clock.time
  // Do not return jobs here, even to legacy hosts: a fresh grant begins at
  // this server-side fence, not an unsynchronized desktop wall clock.
  if (afterParam === null) return json({ serverTime, requests: [] })
  const after = /^\d+$/.test(afterParam) ? Number(afterParam) : NaN
  if (!isFence(after) || after > serverTime) return json({ error: 'Bad request' }, 400)

  const pending = await prisma.fileRequest.findMany({
    where: { deviceId: auth.device.id, state: 'pending',
      createdAt: { gt: new Date(after) }, expiresAt: { gt: new Date(clock.upperBound()) } },
    orderBy: { createdAt: 'asc' },
    take: 3,
    select: { id: true, kind: true, root: true, relPath: true, createdAt: true, expiresAt: true },
  })
  const now = clock.upperBound()
  return json({
    serverTime,
    requests: pending.filter((r) => r.expiresAt.getTime() > now).map((r) => ({
      ...r, createdAt: r.createdAt.getTime(), expiresAt: r.expiresAt.getTime(),
    })),
  })
}

/** PATCH — only the target may answer a live pending job from its grant window. */
export async function PATCH(req: Request) {
  const auth = await authenticateDevice(req, 'stream')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_RESULT_BODY)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  const id = body.id
  const after = body.after
  const payload = typeof body.payload === 'string' ? body.payload || null : null
  const error = typeof body.error === 'string' ? body.error.slice(0, 200) || null : null
  if (!isId(id) || !isFence(after) || Boolean(payload) === Boolean(error))
    return json({ error: 'Bad request' }, 400)
  if (payload && payload.length > MAX_PAYLOAD) return json({ error: 'Too large' }, 413)

  const clock = await serverClock()
  if (after > clock.time) return json({ error: 'Bad request' }, 400)
  const { count } = await prisma.fileRequest.updateMany({
    where: { id, deviceId: auth.device.id, state: 'pending',
      createdAt: { gt: new Date(after) }, expiresAt: { gt: new Date(clock.upperBound()) } },
    data: { state: error ? 'failed' : 'done', payload, error, ranAt: new Date(clock.time) },
  })
  return count ? json({ ok: true }) : notFound()
}
