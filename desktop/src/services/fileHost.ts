import { FILE_REQUEST_TTL_MS } from '../../../shared/remoteFileProtocol'
import { useSettingsStore } from '../state/settingsStore'
import { authorizeAction, logAttempt } from './actionConsent'
import { api } from './api'

/** Answer remote file requests only while this PC's separate opt-in is on. */
const FILES_PATH = '/api/device/files'
const POLL_MS = 5000
const REVOKED = 'Remote file access ended before this request could be completed.'
const EXPIRED = 'The remote file request expired before it could be completed.'
const FILE_ERROR = 'Could not access the requested file or folder.'

interface FileJob {
  id: string
  kind: string
  root: string
  relPath: string
  createdAt: number
  expiresAt: number
}

interface FilePoll {
  serverTime: number
  requests?: FileJob[]
}

type FileResult = { payload: string } | { error: string }
type Expired = () => boolean

let timer: number | null = null
let busy = false
let generation = 0
let grantAfter: number | null = null
let lastPollTime = 0
let unsubscribe: (() => void) | undefined

// A rejected ID can be answered with its error again within this grant, but
// cannot be retried with a different approval. Older grants are fenced out.
const rejectedJobs = new Map<string, { error: string; expiresAt: number }>()

function isActive(gen: number): boolean {
  return gen === generation && timer !== null && useSettingsStore.getState().permissions.remoteFiles === true
}

function checkJob(gen: number, action: string, expired: Expired): boolean {
  if (!isActive(gen)) {
    logAttempt(action, '', 'remote', 'rejected', REVOKED, 'permission-denied')
    return false
  }
  if (expired()) {
    logAttempt(action, '', 'remote', 'rejected', EXPIRED)
    return false
  }
  return true
}

async function sendResult(after: number, id: string, result: FileResult): Promise<boolean> {
  try {
    return (await api(FILES_PATH, { method: 'PATCH', body: { after, id, ...result } })).ok
  } catch {
    return false
  }
}

async function sendRejection(gen: number, after: number, job: FileJob, error: string, expired: Expired): Promise<void> {
  if (!isActive(gen) || expired()) return
  rejectedJobs.set(job.id, { error, expiresAt: job.expiresAt })
  if (await sendResult(after, job.id, { error }) && isActive(gen)) rejectedJobs.delete(job.id)
}

async function serveJob(gen: number, after: number, job: FileJob, expired: Expired): Promise<void> {
  const action = job.kind === 'list' ? 'remote_file_list'
    : job.kind === 'read' ? 'remote_file_read' : 'remote_file_request'
  // Recheck after every wait, including approval and every filesystem call.
  if (!checkJob(gen, action, expired)) return
  const previousRejection = rejectedJobs.get(job.id)
  if (previousRejection) return sendRejection(gen, after, job, previousRejection.error, expired)
  if (job.kind !== 'list' && job.kind !== 'read') {
    const error = 'Unsupported remote file request.'
    logAttempt(action, '', 'remote', 'rejected', error, 'not-allowlisted')
    return sendRejection(gen, after, job, error, expired)
  }

  const denied = await authorizeAction({
    action,
    source: 'remote',
    target: [job.root, job.relPath].filter(Boolean).join('/'),
    summary: job.kind === 'read'
      ? 'Another device wants to download a copy of this file.'
      : 'Another device wants to list files in this folder.',
    auditTarget: '',
  })
  if (denied) return sendRejection(gen, after, job, denied, expired)
  if (!checkJob(gen, action, expired)) return

  let result: FileResult
  try {
    const bridge = window.senti
    const payload = job.kind === 'read'
      ? await bridge?.serveRead?.(job.root, job.relPath)
      : await bridge?.serveList?.(job.root, job.relPath)
    result = typeof payload === 'string' ? { payload } : { error: FILE_ERROR }
  } catch {
    // Do not leak file names or absolute paths from filesystem exceptions.
    result = { error: FILE_ERROR }
  }
  if (!checkJob(gen, action, expired)) return

  const sent = await sendResult(after, job.id, result)
  if ('error' in result) logAttempt(action, '', 'remote', 'failed', result.error)
  else if (!sent) logAttempt(action, '', 'remote', 'failed', 'Could not send the remote file result.')
  else logAttempt(action, '', 'remote', 'executed', 'Sent the remote file result.')
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

async function tick(gen: number): Promise<void> {
  if (busy || !isActive(gen)) return
  busy = true
  try {
    if (grantAfter === null) {
      const fence = await api<FilePoll>(FILES_PATH)
      const time = fence.data?.serverTime
      if (!fence.ok || !isTimestamp(time) || !isActive(gen)) return
      // No jobs run before the server has observed this grant. A request
      // racing the fence is deliberately left to expire, rather than guessing
      // which side of the grant it belongs to using the desktop's clock.
      grantAfter = time
    }
    const after = grantAfter
    const startWall = Date.now()
    const startMono = performance.now()
    const res = await api<FilePoll>(`${FILES_PATH}?after=${after}`)
    const serverTime = res.data?.serverTime
    if (!res.ok || !isTimestamp(serverTime) || serverTime < Math.max(after, lastPollTime)) return

    if (isActive(gen)) {
      lastPollTime = serverTime
      // Do not prune on a conservative local estimate: a faster next poll
      // could still see the request alive on the server.
      for (const [id, rejection] of rejectedJobs) if (rejection.expiresAt <= serverTime) rejectedJobs.delete(id)
    }
    for (const job of res.data?.requests ?? []) {
      if (!isTimestamp(job.createdAt) || job.createdAt <= after || !isTimestamp(job.expiresAt) ||
          job.expiresAt <= job.createdAt || job.expiresAt - job.createdAt > FILE_REQUEST_TTL_MS) continue

      // Anchor to when this poll was sent, not when it arrived. Network and
      // server delay spend the budget rather than accidentally renewing it.
      // Use monotonic time as well so a wall-clock rollback cannot extend it.
      const budget = job.expiresAt - serverTime
      const expired = () => Math.max(Date.now() - startWall, performance.now() - startMono) >= budget
      await serveJob(gen, after, job, expired)
    }
  } catch {
    // Offline — the next permitted tick retries.
  } finally {
    busy = false
  }
}

function stopPolling(): void {
  generation++
  grantAfter = null
  lastPollTime = 0
  rejectedJobs.clear()
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
}

function updatePolling(allowed: boolean): void {
  if (!allowed) return stopPolling()
  if (timer !== null) return
  const gen = ++generation
  timer = window.setInterval(() => void tick(gen), POLL_MS)
  // Let the renderer's StrictMode trial mount stop before starting network work.
  void Promise.resolve().then(() => tick(gen))
}

export function startFileHost(): void {
  if (unsubscribe) return
  // Observe permission changes synchronously, even when initially off, so a
  // rapid off/on cannot be batched away by the React lifecycle.
  unsubscribe = useSettingsStore.subscribe((state, previous) => {
    const allowed = state.permissions.remoteFiles === true
    if (allowed !== (previous.permissions.remoteFiles === true)) updatePolling(allowed)
  })
  updatePolling(useSettingsStore.getState().permissions.remoteFiles === true)
}

export function stopFileHost(): void {
  unsubscribe?.()
  unsubscribe = undefined
  stopPolling()
}
