import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listRemote } from '../remoteFiles'

const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: apiMock }))

const FILES_PATH = '/api/device/files'
const done = { ok: true, status: 200, data: { state: 'done', payload: '{"items":[{"name":"example.txt"}]}' } }

describe('remote file requester', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    apiMock.mockReset().mockResolvedValueOnce({ ok: true, status: 200, data: { id: 'request' } })
  })

  afterEach(() => vi.useRealTimers())

  it('uses fresh results and stops on the first unavailable result', async () => {
    apiMock.mockResolvedValueOnce(done)
    const result = listRemote('target', 'documents')
    await vi.advanceTimersByTimeAsync(900)
    expect(await result).toEqual({ items: [{ name: 'example.txt' }] })

    apiMock.mockResolvedValueOnce({ ok: true, status: 200, data: { id: 'expired' } })
      .mockResolvedValueOnce({ ok: false, status: 404 })
    const expired = expect(listRemote('target', 'documents')).rejects.toThrow('didn’t answer')
    await vi.advanceTimersByTimeAsync(900)
    await expired
    await vi.advanceTimersByTimeAsync(45_000)
    expect(apiMock).toHaveBeenCalledTimes(4)
  })

  it('does not use a payload that arrives after the requester deadline', async () => {
    let answer!: (value: typeof done) => void
    apiMock.mockReturnValueOnce(new Promise<typeof done>((resolve) => { answer = resolve }))
    const expired = expect(listRemote('target', 'documents')).rejects.toThrow('didn’t answer')
    await vi.advanceTimersByTimeAsync(900)
    expect(apiMock).toHaveBeenLastCalledWith(`${FILES_PATH}?id=request`, { timeoutMs: expect.any(Number) })
    await vi.advanceTimersByTimeAsync(44_100)
    answer(done)
    await expired
    expect(apiMock).toHaveBeenCalledTimes(2)
  })
})
