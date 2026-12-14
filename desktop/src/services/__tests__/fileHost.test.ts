import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'
import { DEFAULT_PERMISSIONS, loadPermissions, useSettingsStore } from '../../state/settingsStore'
import { startFileHost, stopFileHost } from '../fileHost'
import { togglePermission } from '../permissionCatalog'

const { apiMock, fenceMock, fileApiMock } = vi.hoisted(() => ({ apiMock: vi.fn(), fenceMock: vi.fn(), fileApiMock: vi.fn() }))
vi.mock('../api', () => ({ api: apiMock }))

const FILES_PATH = '/api/device/files'
const LOCAL_EPOCH = Date.UTC(2026, 11, 10)
const SERVER_EPOCH = LOCAL_EPOCH + 60_000
const serverNow = () => SERVER_EPOCH + Date.now() - LOCAL_EPOCH
const times = (createdAt = SERVER_EPOCH + 1, expiresAt = createdAt + 45_000) => ({ createdAt, expiresAt })
const listJob = { id: 'list-1', kind: 'list', root: 'documents', relPath: 'private-folder', ...times() }
const readJob = { id: 'read-1', kind: 'read', root: 'documents', relPath: 'private-file.txt', ...times() }
const listPayload = '{"items":[{"name":"private-file.txt"}]}'
const readPayload = '{"base64":"private-file-content"}'

function response(...requests: (typeof readJob)[]) {
  return { ok: true, data: { serverTime: serverNow(), requests } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const pollAgain = () => vi.advanceTimersByTimeAsync(5000)
const entries = () => useActionLogStore.getState().entries
const uploads = () => apiMock.mock.calls.filter(([, opts]) => opts?.method === 'PATCH').map(([, opts]) => {
  expect(opts.body.after).toBeGreaterThanOrEqual(SERVER_EPOCH)
  const { after: _after, ...result } = opts.body
  return result
})

function enableHost(confirmActions = false) {
  useSettingsStore.getState().setConfirmActions(confirmActions)
  togglePermission('remoteFiles', true)
  startFileHost()
}

function revokeAndReenable() {
  togglePermission('remoteFiles', false)
  togglePermission('remoteFiles', true)
}

function decide(allow: boolean) {
  const { pending, approveCurrent, denyCurrent } = useActionConfirmStore.getState()
  if (!pending) throw new Error('Expected a pending file confirmation')
  if (allow) approveCurrent(pending.id)
  else denyCurrent(pending.id)
}

describe('remote file host consent', () => {
  let storage: Map<string, string>
  let serveList: ReturnType<typeof vi.fn>
  let serveRead: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('window', {
      setInterval,
      senti: {
        serveList: serveList = vi.fn().mockResolvedValue(listPayload),
        serveRead: serveRead = vi.fn().mockResolvedValue(readPayload),
      },
    })
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    vi.setSystemTime(LOCAL_EPOCH)
    fenceMock.mockReset().mockImplementation(() => response())
    fileApiMock.mockReset().mockImplementation(() => response())
    apiMock.mockReset().mockImplementation((path, opts) =>
      path === FILES_PATH && !opts ? fenceMock() : fileApiMock(path, opts),
    )
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, confirmActions: false })
    useActionLogStore.getState().clearLog()
  })

  afterEach(async () => {
    stopFileHost()
    useActionConfirmStore.getState().resetConfirmations()
    await flush()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('does not infer remote access from local or other remote permissions', () => {
    expect(DEFAULT_PERMISSIONS).toMatchObject({ files: true, remoteFiles: false })
    storage.set('senti:permissions', JSON.stringify({ files: true, remoteControl: true }))
    expect(loadPermissions()).toMatchObject({ files: true, remoteControl: true, remoteFiles: false })
    storage.set('senti:permissions', JSON.stringify({ remoteFiles: 'true' }))
    expect(loadPermissions().remoteFiles).toBe(false)
  })

  it('starts polling on explicit opt-in even if started disabled and local files are off', async () => {
    startFileHost()
    await pollAgain()
    expect(apiMock).not.toHaveBeenCalled()
    expect(serveRead).not.toHaveBeenCalled()
    expect(serveList).not.toHaveBeenCalled()

    togglePermission('files', false)
    fileApiMock.mockImplementationOnce(() => response({ ...listJob, ...times(serverNow() + 1) }))
    togglePermission('remoteFiles', true)
    await flush()
    expect(loadPermissions()).toMatchObject({ files: false, remoteFiles: true })
    expect(serveList).toHaveBeenCalledWith(listJob.root, listJob.relPath)
    expect(uploads()).toEqual([{ id: listJob.id, payload: listPayload }])
    expect(entries()).toMatchObject([{ action: 'remote_file_list', source: 'remote', status: 'executed', target: '' }])

    togglePermission('remoteFiles', false)
    expect(loadPermissions()).toMatchObject({ files: false, remoteFiles: false })
    const count = apiMock.mock.calls.length
    await pollAgain()
    expect(apiMock).toHaveBeenCalledTimes(count)
  })

  it('polls only from the surviving host on a setup and immediate cleanup', async () => {
    enableHost()
    stopFileHost()
    startFileHost()
    await flush()
    expect(apiMock.mock.calls).toEqual([[FILES_PATH], [`${FILES_PATH}?after=${SERVER_EPOCH}`]])
  })

  it('confirms each list and read separately and audits neither target nor result', async () => {
    fileApiMock.mockResolvedValueOnce(response(listJob, readJob))
    enableHost(true)
    await flush()
    expect(useActionConfirmStore.getState().pending).toMatchObject({ action: 'remote_file_list', source: 'remote' })
    expect(serveList).not.toHaveBeenCalled()
    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])

    decide(false)
    await flush()
    expect(serveList).not.toHaveBeenCalled()
    expect(useActionConfirmStore.getState().pending).toMatchObject({ action: 'remote_file_read', source: 'remote' })
    expect(serveRead).not.toHaveBeenCalled()
    decide(true)
    await flush()

    expect(serveRead).toHaveBeenCalledWith(readJob.root, readJob.relPath)
    expect(uploads()).toEqual([
      { id: listJob.id, error: expect.any(String) },
      { id: readJob.id, payload: readPayload },
    ])
    expect(entries()).toMatchObject([
      { action: 'remote_file_read', source: 'remote', status: 'executed', target: '' },
      { action: 'remote_file_list', source: 'remote', status: 'rejected', reason: 'user-cancelled', target: '' },
    ])
    const stored = storage.get('senti:actionLog')
    expect(stored).not.toContain(listJob.relPath)
    expect(stored).not.toContain(readJob.relPath)
    expect(stored).not.toContain('private-file-content')
  })

  it('never executes a denied job if its error reply fails and the server returns it again', async () => {
    const job = { ...listJob, id: 'denied-retry' }
    fileApiMock.mockResolvedValueOnce(response(job)).mockResolvedValueOnce({ ok: false })
    enableHost(true)
    await flush()
    decide(false)
    await flush()

    useSettingsStore.getState().setConfirmActions(false)
    fileApiMock.mockResolvedValueOnce(response(job))
    await pollAgain()
    expect(serveList).not.toHaveBeenCalled()
    expect(uploads()).toEqual([
      { id: job.id, error: expect.any(String) },
      { id: job.id, error: expect.any(String) },
    ])
    expect(entries()).toHaveLength(1)
  })

  it('rejects jobs from a stale poll even after re-enabling and seeing the same ID again', async () => {
    const stale = { ...readJob, id: 'stale-poll' }
    const pendingPoll = deferred<ReturnType<typeof response>>()
    fileApiMock.mockReturnValueOnce(pendingPoll.promise)
    enableHost()
    await flush()
    expect(apiMock).toHaveBeenCalledWith(FILES_PATH)
    revokeAndReenable()

    pendingPoll.resolve(response(stale))
    await flush()
    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])
    expect(entries()).toMatchObject([
      { action: 'remote_file_read', source: 'remote', status: 'rejected', reason: 'permission-denied', target: '' },
    ])

    fileApiMock.mockImplementationOnce(() => response(stale, { ...listJob, ...times(serverNow() + 1) }))
    await pollAgain()
    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toEqual([{ id: listJob.id, payload: listPayload }])
  })

  it('invalidates an approval received after revocation even if consent is back on', async () => {
    const job = { ...listJob, id: 'stale-confirmation' }
    fileApiMock.mockResolvedValueOnce(response(job))
    enableHost(true)
    await flush()
    const pending = useActionConfirmStore.getState().pending
    expect(pending?.action).toBe('remote_file_list')

    revokeAndReenable()
    useActionConfirmStore.getState().approveCurrent(pending!.id)
    await flush()
    expect(serveList).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])
    expect(entries()).toMatchObject([{ action: 'remote_file_list', source: 'remote', status: 'rejected' }])
  })

  it.each(['success', 'failure'])('does not upload an in-flight read after revocation (%s)', async (outcome) => {
    const job = { ...readJob, id: `stale-read-${outcome}` }
    const pendingRead = deferred<string>()
    serveRead.mockReturnValueOnce(pendingRead.promise)
    fileApiMock.mockResolvedValueOnce(response(job))
    enableHost()
    await flush()
    expect(serveRead).toHaveBeenCalledTimes(1)

    revokeAndReenable()
    if (outcome === 'success') pendingRead.resolve(readPayload)
    else pendingRead.reject(new Error('Secret path: Documents/private-file.txt'))
    await flush()
    expect(uploads()).toEqual([])
    expect(entries()).toMatchObject([{ action: 'remote_file_read', source: 'remote', status: 'rejected' }])

    fileApiMock.mockResolvedValueOnce(response(job))
    await pollAgain()
    expect(uploads()).toEqual([])
    expect(serveRead).toHaveBeenCalledTimes(1)
  })

  it('does not start a later job from the batch if revoked while an earlier result is uploading', async () => {
    const list = { ...listJob, id: 'list-first' }
    const read = { ...readJob, id: 'read-second' }
    const pendingUpload = deferred<{ ok: boolean }>()
    fileApiMock.mockResolvedValueOnce(response(list, read)).mockReturnValueOnce(pendingUpload.promise)
    enableHost()
    await flush()
    expect(uploads()).toEqual([{ id: list.id, payload: listPayload }])

    togglePermission('remoteFiles', false)
    pendingUpload.resolve({ ok: true })
    await flush()
    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toHaveLength(1)
    expect(entries()).toMatchObject([
      { action: 'remote_file_read', source: 'remote', status: 'rejected' },
      { action: 'remote_file_list', source: 'remote', status: 'executed' },
    ])
  })

  it('never runs unseen jobs from before or at the grant fence, even with desktop clock skew', async () => {
    startFileHost()
    await pollAgain()
    expect(apiMock).not.toHaveBeenCalled()
    const fence = serverNow()
    const before = { ...readJob, ...times(fence - 1) }
    const boundary = { ...readJob, id: 'at-fence', ...times(fence) }
    const fresh = { ...listJob, ...times(fence + 1) }
    fileApiMock.mockResolvedValueOnce(response(before, boundary, fresh))
    togglePermission('remoteFiles', true)
    await flush()

    expect(serveRead).not.toHaveBeenCalled()
    expect(serveList).toHaveBeenCalledTimes(1)
    expect(uploads()).toEqual([{ id: fresh.id, payload: listPayload }])
  })

  it('fails closed if the server does not support the grant fence', async () => {
    fenceMock.mockResolvedValue({ ok: true, data: { requests: [readJob] } })
    enableHost()
    await pollAgain()

    expect(serveRead).not.toHaveBeenCalled()
    expect(fileApiMock).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])
  })

  it('drops a job that expires at the boundary while its poll is in flight', async () => {
    const pending = deferred<ReturnType<typeof response>>()
    const job = { ...readJob, ...times(SERVER_EPOCH + 1, SERVER_EPOCH + 1000) }
    const reply = response(job)
    fileApiMock.mockReturnValueOnce(pending.promise)
    enableHost(true)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    pending.resolve(reply)
    await flush()

    expect(useActionConfirmStore.getState().pending).toBeNull()
    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])
  })

  it('does not read or respond to a request approved after its deadline', async () => {
    fileApiMock.mockResolvedValueOnce(response({ ...readJob, ...times(SERVER_EPOCH + 1, SERVER_EPOCH + 1000) }))
    enableHost(true)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    decide(true)
    await flush()

    expect(serveRead).not.toHaveBeenCalled()
    expect(uploads()).toEqual([])
    expect(entries()).toMatchObject([{ status: 'rejected', outcome: expect.stringContaining('expired') }])
  })

  it('discards a read that finishes after expiry even if the desktop clock moves backward', async () => {
    const pending = deferred<string>()
    serveRead.mockReturnValueOnce(pending.promise)
    fileApiMock.mockResolvedValueOnce(response({ ...readJob, ...times(SERVER_EPOCH + 1, SERVER_EPOCH + 1000) }))
    enableHost()
    await flush()
    expect(serveRead).toHaveBeenCalledTimes(1)
    vi.setSystemTime(LOCAL_EPOCH - 5000)
    await vi.advanceTimersByTimeAsync(1000)
    pending.resolve(readPayload)
    await flush()

    expect(uploads()).toEqual([])
    expect(entries()).toMatchObject([{ status: 'rejected', outcome: expect.stringContaining('expired') }])
  })

  it('records a failed access without saving or sending the filesystem error detail', async () => {
    const job = { ...readJob, id: 'failed-access' }
    fileApiMock.mockResolvedValueOnce(response(job))
    serveRead.mockRejectedValueOnce(new Error('Secret path: Documents/private-file.txt'))
    enableHost()
    await flush()

    expect(uploads()).toEqual([{ id: job.id, error: 'Could not access the requested file or folder.' }])
    expect(entries()).toMatchObject([{ action: 'remote_file_read', source: 'remote', status: 'failed', target: '' }])
    expect(storage.get('senti:actionLog')).not.toContain(readJob.relPath)
  })
})
