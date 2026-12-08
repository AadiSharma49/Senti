import { afterEach, expect, it, vi } from 'vitest'
import type { ProactiveLogEntry } from '../../../../shared/proactiveTypes'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { reflect } from '../reflection'

const log = useProactiveLogStore.getState

const first = 'Usually codes in the morning.'
const second = 'Often plays chess in the evening.'
const buckets = [{ process: 'Code', part: 'morning', minutes: 120, samples: [] }]
const reply = { ok: true, status: 200, data: { reply: `${first}\n${second}` } }

function setup() {
  let entries: ProactiveLogEntry[] = []
  const bridge = {
    readProactiveData: vi.fn(() => ({ entries })),
    saveProactiveLog: vi.fn((next: ProactiveLogEntry[]) => { entries = next; return true }),
    activityList: vi.fn().mockResolvedValue(buckets),
    memoryList: vi.fn().mockResolvedValue([]),
    api: vi.fn().mockResolvedValue(reply),
    memoryAddLearned: vi.fn().mockResolvedValue(null),
    memoryAdd: vi.fn(),
    memoryForget: vi.fn(),
  }
  vi.stubGlobal('window', { senti: bridge })
  vi.stubGlobal('localStorage', { getItem: vi.fn(), setItem: vi.fn() })
  return bridge
}

function pending<T>() {
  let finish!: (value: T) => void
  const promise = new Promise<T>((resolve) => { finish = resolve })
  return { promise, finish }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useProactiveLogStore.setState({ entries: [] })
})

it('does not read even the cooldown stamp without consent', async () => {
  const bridge = setup()
  expect(await reflect(false, () => false)).toEqual([])
  expect(localStorage.getItem).not.toHaveBeenCalled()
  expect(bridge.activityList).not.toHaveBeenCalled()
})

it('does not read memories or stamp after consent is withdrawn during the journal read', async () => {
  const bridge = setup()
  const journal = pending<typeof buckets>()
  bridge.activityList.mockReturnValueOnce(journal.promise)
  let enabled = true
  const run = reflect(false, () => enabled)
  expect(bridge.activityList).toHaveBeenCalledOnce()
  enabled = false
  journal.finish(buckets)
  expect(await run).toEqual([])
  expect(bridge.memoryList).not.toHaveBeenCalled()
  expect(localStorage.setItem).not.toHaveBeenCalled()
  expect(bridge.api).not.toHaveBeenCalled()
})

it.each([1, 2])('blocks model submission if disabled during memory read #%i', async (readNumber) => {
  const bridge = setup()
  const memories = pending<[]>()
  // The second read happens inside askSenti, before it posts to the model.
  if (readNumber === 2) bridge.memoryList.mockResolvedValueOnce([])
  bridge.memoryList.mockReturnValueOnce(memories.promise)
  let enabled = true
  const run = reflect(false, () => enabled)
  await vi.waitFor(() => expect(bridge.memoryList).toHaveBeenCalledTimes(readNumber))
  enabled = false
  memories.finish([])
  expect(await run).toEqual([])
  if (readNumber === 1) expect(localStorage.setItem).not.toHaveBeenCalled()
  expect(bridge.api).not.toHaveBeenCalled()
})

it('discards a model reply received after consent is withdrawn', async () => {
  const bridge = setup()
  const model = pending<typeof reply>()
  bridge.api.mockReturnValueOnce(model.promise)
  let enabled = true
  const run = reflect(false, () => enabled)
  await vi.waitFor(() => expect(bridge.api).toHaveBeenCalledOnce())
  enabled = false
  model.finish(reply)
  expect(await run).toEqual([])
  expect(bridge.memoryAddLearned).not.toHaveBeenCalled()
  expect(log().entries).toEqual([])
})

it('audits an insert already sent when disabled, without sending the next insert', async () => {
  const bridge = setup()
  const row = { id: 'new-id', text: first, createdAt: 123 }
  const insert = pending<typeof row>()
  bridge.memoryAddLearned.mockReturnValueOnce(insert.promise)
  let enabled = true
  const run = reflect(false, () => enabled)
  await vi.waitFor(() => expect(bridge.memoryAddLearned).toHaveBeenCalledWith(first))
  enabled = false
  const receipt = { id: 'native-log-id', at: 123, text: first, reason: 'Learned from activity.', memoryId: row.id }
  bridge.readProactiveData.mockReturnValue({ entries: [receipt] })
  insert.finish(row)
  expect(await run).toEqual([first])
  expect(bridge.memoryAddLearned).toHaveBeenCalledOnce()
  expect(log().entries).toEqual([receipt])
  expect(bridge.saveProactiveLog).not.toHaveBeenCalled()
})

it('does not log or expose an undo for an existing fact', async () => {
  const bridge = setup()
  const existing = { id: 'user-id', text: first, createdAt: 1 }
  bridge.memoryList.mockResolvedValue([existing])
  bridge.readProactiveData.mockReturnValue({ entries: [
    { id: 'native-log-id', memoryId: 'learned-id', at: 2, text: second, reason: 'Learned from activity.' },
  ] })
  bridge.memoryAddLearned.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'learned-id', text: second, createdAt: 2 })
  expect(await reflect(false, () => true)).toEqual([second])
  expect(bridge.memoryAdd).not.toHaveBeenCalled()
  expect(log().entries).toMatchObject([{ text: second, memoryId: 'learned-id' }])

  bridge.memoryForget.mockResolvedValue([existing])
  expect(await log().undo(log().entries[0].id)).toBe(true)
  expect(bridge.memoryForget.mock.calls).toEqual([['learned-id']])
  expect(log().entries).toEqual([])
})

it('keeps manual reflection independent of automatic learning and its audit log', async () => {
  const bridge = setup()
  vi.stubGlobal('window', { senti: { ...bridge, memoryAddLearned: undefined } })
  expect(await reflect(false, () => true)).toEqual([])
  expect(bridge.memoryAdd).not.toHaveBeenCalled()
  expect(await reflect(true)).toEqual([first, second])
  expect(bridge.memoryAdd.mock.calls).toEqual([[first], [second]])
  expect(log().entries).toEqual([])
})
