import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROACTIVE_LOG_LIMIT, type ProactivePolicy } from '../../../shared/proactiveTypes'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const syncHandlers = new Map<string, Handler>()
let api: Window['senti']
let dir: string
let file: string
let origin: string
vi.mock('../focusMonitor', async (importOriginal) => ({
  ...await importOriginal<typeof import('../focusMonitor')>(),
  probeForegroundWindow: async () => null,
}))
vi.mock('electron', () => ({
  default: {
    screen: { getAllDisplays: () => [] },
    powerMonitor: { getSystemIdleTime: () => 0 },
    app: { getPath: () => dir, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => syncHandlers.set(channel, fn),
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!({}, ...args)),
    sendSync: (channel: string, ...args: unknown[]) => {
      const event = { returnValue: undefined, senderFrame: { url: `${origin}/index.html` } }
      syncHandlers.get(channel)!(event, ...args)
      return event.returnValue
    },
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: Window['senti']) => { api = bridge } },
}))

async function launch(port: number) {
  origin = `http://127.0.0.1:${port}`
  vi.resetModules()
  handlers.clear()
  syncHandlers.clear()
  await import('../main')
  await import('../preload')
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-memory-'))
  file = join(dir, 'memories.json')
  await launch(47615)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })
const allowed = { enabled: true, quietHours: { enabled: false, start: '22:00', end: '07:00' } }

async function enablePolicy(policy: ProactivePolicy = allowed) {
  expect(api.saveProactivePolicy(policy)).toBe(true)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(api.focusState()?.pending).not.toBe(true)
}

it('rechecks the clock in main before an automatic observation or network submission', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 5, 1, 21, 59, 59))
  const ready = enablePolicy({ ...allowed, quietHours: { ...allowed.quietHours, enabled: true } })
  expect(api.focusState()?.pending).toBe(true)
  expect(api.notifyProactive('Daily briefing', 'While focus is pending.')).toBe(false)
  await ready
  const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
  vi.stubGlobal('fetch', fetch)
  const req = { path: '/api/device/chat', method: 'POST', auth: false }
  expect(api.notifyProactive('Daily briefing', 'Before quiet hours.')).toBe(true)
  const auto = api.api({ ...req, proactive: true })
  const win = api.activeWindow(true)
  const snapshot = api.systemInfo(true)
  vi.setSystemTime(new Date(2026, 5, 1, 22, 0)) // before async IPC dispatch
  expect((await auto).status).toBe(403)
  expect(await win).toBeNull()
  expect(await snapshot).toBeNull()
  expect(api.hudShowProactive()).toBe(false)
  expect(api.notifyProactive('Daily briefing', 'At quiet start.')).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  expect((await api.api(req)).ok).toBe(true) // a requested reply still works
  expect(fetch).toHaveBeenCalledOnce()
})

it('withdraws a staged Undo if quiet starts before the fact is committed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 5, 1, 12))
  const policy = { ...allowed, quietHours: { ...allowed.quietHours, enabled: true } }
  await enablePolicy(policy)
  // The two checks bracket the native history write; no renderer timer is involved.
  const hours = vi.spyOn(Date.prototype, 'getHours').mockReturnValueOnce(21).mockReturnValue(22)
  try {
    expect(await api.memoryAddLearned('Not after quiet starts')).toBeNull()
    expect(await api.memoryList()).toEqual([])
    expect(api.readProactiveData().entries).toEqual([])
  } finally { hours.mockRestore() }
})

it('requires writable history for learning, even when the policy still permits it', async () => {
  await enablePolicy()
  const previous = [{ id: 'prior', at: 1, text: 'Earlier notice', reason: 'Startup' }]
  expect(api.saveProactiveLog(previous)).toBe(true)
  const staging = join(dir, 'proactive.json.tmp')
  mkdirSync(staging)
  const original = await api.memoryAdd('Manual still works')
  expect(await api.memoryAddLearned('Do not leave an unaudited fact')).toBeNull()
  expect(await api.memoryList()).toEqual(original)
  expect(api.readProactiveData()).toEqual({ policy: allowed, entries: previous })
  rmSync(staging, { recursive: true })
  expect(await api.memoryAddLearned('Now history is writable')).not.toBeNull()
})

it('preserves exactly one native receipt across reload and undoes only the inserted memory', async () => {
  await enablePolicy()
  const original = await api.memoryAdd('Manual fact')
  expect(await api.memoryAddLearned(' MANUAL   FACT ')).toBeNull()
  const added = await api.memoryAddLearned('New fact')
  expect(added).toMatchObject({ id: expect.any(String), text: 'New fact' })
  expect(await api.memoryAddLearned('New fact')).toBeNull()
  // No renderer had to receive the insert result or write the log before restart.
  await launch(47616)
  vi.stubGlobal('window', { senti: api })
  const { useProactiveLogStore } = await import('../../src/state/proactiveLogStore')
  const log = useProactiveLogStore.getState
  expect(log().entries).toEqual([{
    id: expect.any(String), at: added!.createdAt, text: 'New fact',
    reason: 'Learned from patterns in your activity journal.', memoryId: added!.id,
  }])
  expect(await log().undo(log().entries[0].id)).toBe(true)
  expect(await api.memoryList()).toEqual(original)
  expect(api.readProactiveData().entries).toEqual([])
})

it('skips automatic insertion at capacity but explicit adds can still evict the oldest fact', async () => {
  await enablePolicy()
  const full = Array.from({ length: 200 }, (_, i) => ({ id: String(i), text: `Fact ${i}`, createdAt: i }))
  const raw = JSON.stringify(full, null, 2)
  writeFileSync(file, raw)
  expect(await api.memoryAddLearned('Overflow')).toBeNull()
  expect(api.readProactiveData().entries).toBeNull()
  expect(readFileSync(file, 'utf8')).toBe(raw)
  expect(await api.memoryAdd('New manual fact')).toEqual([...full.slice(1), expect.objectContaining({ text: 'New manual fact' })])
})

it('restores a full history on memory write failure; a retry evicts only the oldest row', async () => {
  await enablePolicy()
  const history = Array.from({ length: PROACTIVE_LOG_LIMIT }, (_, i) => ({
    id: String(i), at: PROACTIVE_LOG_LIMIT - i, text: `Notice ${i}`, reason: 'Active',
  }))
  expect(api.saveProactiveLog(history)).toBe(true)
  mkdirSync(file + '.tmp')
  await expect(api.memoryAddLearned('New insight')).rejects.toThrow()
  expect(api.readProactiveData().entries).toEqual(history)
  expect(existsSync(file)).toBe(false)
  rmSync(file + '.tmp', { recursive: true })
  const added = await api.memoryAddLearned('New insight')
  expect(added).not.toBeNull()
  expect(api.readProactiveData().entries).toEqual([
    expect.objectContaining({ text: added!.text, memoryId: added!.id }), ...history.slice(0, -1),
  ])
})

it.each(['{', '{}', '[{"id":"old","text":"Manual fact","createdAt":1},null]'])(
  'refuses to learn or undo over malformed data: %s', async raw => {
    await enablePolicy()
    writeFileSync(file, raw)
    await expect(api.memoryList()).resolves.toEqual(expect.any(Array))
    await expect(api.memoryAddLearned('New fact')).rejects.toThrow()
    await expect(api.memoryForget('old')).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe(raw)
  },
)

it('does not mistake a read error for a missing store', async () => {
  await enablePolicy()
  mkdirSync(file)
  expect(await api.memoryList()).toEqual([])
  await expect(api.memoryAddLearned('New fact')).rejects.toThrow()
  await expect(api.memoryForget('old')).rejects.toThrow()
})

it('keeps validated policy and history across a relaunch on another origin; empty is not uninitialized', async () => {
  expect(api.readProactiveData()).toEqual({ policy: null, entries: null })
  const entry = { id: 'notice', at: 5, text: 'Fact', reason: 'Repeated use', memoryId: 'm' }
  expect(api.saveProactiveLog([{ ...entry, ...{ rawWindowTitle: 'private' } }])).toBe(true)
  expect(api.readProactiveData()).toEqual({ policy: null, entries: [entry] })
  const policy = { ...allowed, enabled: false }
  expect(api.saveProactivePolicy(policy)).toBe(true)
  expect(api.saveProactivePolicy({ enabled: 'yes' } as unknown as ProactivePolicy)).toBe(false)
  expect(api.saveProactiveLog([{ ...entry, id: '' }])).toBe(false)
  await launch(47616)
  expect(api.readProactiveData()).toEqual({ policy, entries: [entry] })
  expect(api.saveProactiveLog([])).toBe(true)
  await launch(47617)
  expect(api.readProactiveData()).toEqual({ policy, entries: [] })
})

it('orders synchronous policy edits and learned commits; gates queued observations and checks local quiet boundaries', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const clock = (hour: number, minute = 0) => vi.setSystemTime(new Date(2026, 5, 1, hour, minute))
  clock(12)
  expect(await api.memoryAddLearned('Uninitialized')).toBeNull()
  expect(await api.activityRecord('app', 'Not recorded', 1)).toEqual([])
  const quietPolicy = { enabled: true, quietHours: { enabled: true, start: '22:00', end: '07:00' } }
  await enablePolicy(quietPolicy)
  const pending = api.memoryAddLearned('Permitted at noon')
  expect(JSON.parse(readFileSync(file, 'utf8'))[0].text).toBe('Permitted at noon') // already committed before await
  const journal = join(dir, 'activity.json')
  const sample = api.activityRecord('app', 'Before disable', 1)
  const beforeDisable = readFileSync(journal, 'utf8') // not queued for later delivery
  expect(api.saveProactivePolicy({ ...quietPolicy, enabled: false })).toBe(true)
  const blocked = api.activityRecord('app', 'While disabled', 1)
  expect(await sample).toMatchObject([{ samples: ['Before disable'] }])
  expect(await pending).not.toBeNull()
  expect(await api.memoryAddLearned('Disabled at noon')).toBeNull()
  await enablePolicy(quietPolicy)
  expect(await blocked).toEqual([]) // off → on cannot revive a blocked sample
  expect(readFileSync(journal, 'utf8')).toBe(beforeDisable)
  await api.activityClear()
  clock(22)
  expect(await api.memoryAddLearned('Quiet at start')).toBeNull()
  expect(await api.activityRecord('app', 'Quiet title', 1)).toEqual([])
  expect(await api.activityList()).toEqual([])
  expect(await api.memoryAdd('Explicit in quiet hours')).toHaveLength(2)
  clock(6, 59)
  expect(await api.memoryAddLearned('Still quiet')).toBeNull()
  clock(7)
  expect(await api.memoryAddLearned('Permitted at end')).not.toBeNull()
  expect(await api.activityRecord('app', 'Allowed title', 1)).toMatchObject([{ samples: ['Allowed title'] }])
})

it('fails closed on a failed policy write and leaves both durable fields intact for retry', async () => {
  await enablePolicy()
  expect(api.saveProactiveLog([])).toBe(true)
  const prefs = join(dir, 'proactive.json')
  const previous = readFileSync(prefs, 'utf8')
  mkdirSync(prefs + '.tmp') // Refuse the staging write without making the original unreadable.
  expect(api.saveProactivePolicy({ ...allowed, enabled: false })).toBe(false)
  expect(readFileSync(prefs, 'utf8')).toBe(previous)
  expect(api.readProactiveData().policy?.enabled).toBe(false)
  expect(await api.memoryAddLearned('Not while policy is uncertain')).toBeNull()
  rmSync(prefs + '.tmp', { recursive: true })
  await enablePolicy()
  expect(await api.memoryAddLearned('After successful retry')).not.toBeNull()
})

it.each(['unreadable', 'invalid JSON', 'invalid policy'])('fails closed for %s preferences even after an enabled read', async kind => {
  await enablePolicy()
  expect(api.readProactiveData().policy).toEqual(allowed)
  const prefs = join(dir, 'proactive.json')
  if (kind === 'unreadable') { rmSync(prefs); mkdirSync(prefs) }
  else writeFileSync(prefs, kind === 'invalid JSON' ? '{' : JSON.stringify({ policy: { enabled: true }, entries: [] }))
  expect(api.readProactiveData().policy?.enabled).toBe(false)
  expect(await api.memoryAddLearned('Should not commit')).toBeNull()
  expect(await api.activityRecord('app', 'Should not be recorded', 1)).toEqual([])
  expect(existsSync(file)).toBe(false)
  expect(existsSync(join(dir, 'activity.json'))).toBe(false)
})

it('sends only the memories that still exist — a forgotten one drops out of the next turn', async () => {
  const keepA = 'My main drive is D and it is nearly full'
  const keepB = 'I hate apps that auto-start'
  const doomed = 'Prefers the window on the left'
  expect(await api.memoryAdd(keepA)).toEqual([expect.objectContaining({ text: keepA, source: 'manual' })])
  await api.memoryAdd(keepB)
  const stored = await api.memoryAdd(doomed)
  expect(stored).toHaveLength(3)
  const doomedId = stored.find((m) => m.text === doomed)!.id

  // The renderer's real request pipeline: bridge → assistantService → /api/device/chat.
  const bodies: { memories?: string[] }[] = []
  const bridgeApi = vi.fn(async (req: { body?: { memories?: string[] } }) => {
    bodies.push(req.body ?? {})
    return { ok: true, status: 200, data: { reply: 'Noted.' } }
  })
  vi.stubGlobal('window', { senti: { ...api, api: bridgeApi as unknown as Window['senti']['api'] } })
  const { askSenti } = await import('../../src/services/assistantService')
  const turn = () => askSenti([{ role: 'user', content: 'What do you remember about me?' }], 'en-US')

  expect((await turn()).text).toBe('Noted.')
  expect(bodies).toHaveLength(1)
  expect(bodies[0].memories).toEqual([keepA, keepB, doomed])

  await api.memoryForget(doomedId)
  await turn()
  expect(bodies).toHaveLength(2)
  expect(bodies[1].memories).toEqual([keepA, keepB])
  expect(JSON.stringify(bodies[1])).not.toContain('window on the left')
  expect(await api.memoryList()).toHaveLength(2)
})

it('edits a stored fact in place from the audit view, keeping when it was learned', async () => {
  const first = await api.memoryAdd('My main drive is D')
  await api.memoryAdd('I hate apps that auto-start')
  const id = first[0].id
  const learnedAt = first[0].createdAt

  const updated = await api.memoryUpdate(id, '  My main drive is E, and it is nearly full  ')
  expect(updated).toHaveLength(2)
  expect(updated.find((m) => m.id === id)).toMatchObject({
    text: 'My main drive is E, and it is nearly full',
    createdAt: learnedAt,
    source: 'manual',
  })
  expect(await api.memoryList()).toEqual(updated)

  // An empty edit or an unknown id must change nothing at all.
  expect(await api.memoryUpdate(id, '   ')).toEqual(updated)
  expect(await api.memoryUpdate('no-such-id', 'Something else')).toEqual(updated)
  expect(await api.memoryList()).toEqual(updated)
})
