import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MacroStore } from '../macros'
import { planTypeText, typeTextUnavailable } from '../textTyping'
import { macroStepsHash, type Macro, type MacroStep } from '../../../shared/macroTypes'

/**
 * The macro file and the typing guards — neither needs Electron.
 * Then the IPC boundary with Electron mocked: every macro channel is
 * registered on the bridge, and none of them will act for a caller that is
 * not Sentinel's own window.
 */

const dir = () => mkdtempSync(join(tmpdir(), 'senti-macros-'))

const STEPS: MacroStep[] = [
  { type: 'open_app', app: 'Chrome' },
  { type: 'type_text', text: 'hunter2' },
  { type: 'wait', ms: 1500 },
]

function store(folder: string, now = 1_000) {
  return new MacroStore({ file: join(folder, 'macros.json'), now: () => now, id: () => 'fixed-id' })
}

describe('MacroStore', () => {
  let folder: string
  beforeEach(() => { folder = dir() })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it('starts empty and writes nothing until there is something to keep', () => {
    const s = store(folder)
    expect(s.list()).toEqual([])
    expect(existsSync(join(folder, 'macros.json'))).toBe(false)
  })

  it('saves a validated macro and reads it back after a restart', () => {
    const first = store(folder)
    const saved = first.save({ name: '  Morning   setup ', steps: STEPS })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.macro).toMatchObject({
      id: 'fixed-id', name: 'Morning setup', createdAt: 1_000, approvedStepsHash: null, runCount: 0, lastRun: null,
    })
    expect(saved.macro.steps[1]).toEqual({ type: 'type_text', text: 'hunter2' })

    const afterRestart = store(folder).list()
    expect(afterRestart).toEqual([saved.macro])
  })

  it('refuses anything that is not a whole, valid macro', () => {
    const s = store(folder)
    expect(s.save({ name: '', steps: STEPS })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [] })).toEqual({ ok: false, error: 'invalid' })
    // No step may name an action outside the shared command allowlist.
    expect(s.save({ name: 'x', steps: [{ type: 'run_command', action: 'rm_rf', args: {} }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [{ type: 'run_command', action: 'open_file', args: { path: '../../secret' } }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [{ type: 'install_app', app: 'anything' }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [{ type: 'type_text', text: 'a'.repeat(501) }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [{ type: 'wait', ms: 5 }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save({ name: 'x', steps: [{ type: 'open_app', app: 'C:\\Windows\\System32\\cmd.exe' }] })).toEqual({ ok: false, error: 'invalid' })
    expect(s.save(null)).toEqual({ ok: false, error: 'invalid' })
    expect(s.list()).toEqual([])
  })

  it('rejects a duplicate name and the 51st macro', () => {
    const s = store(folder)
    let n = 0
    const unique = new MacroStore({ file: join(folder, 'macros.json'), id: () => `id-${++n}` })
    expect(unique.save({ name: 'Morning setup', steps: STEPS }).ok).toBe(true)
    expect(unique.save({ name: 'morning SETUP', steps: STEPS })).toEqual({ ok: false, error: 'duplicate-name' })
    for (let i = 0; i < 49; i++) expect(unique.save({ name: `Macro ${i}`, steps: [SHOT] }).ok).toBe(true)
    expect(unique.save({ name: 'One too many', steps: [SHOT] })).toEqual({ ok: false, error: 'limit' })
    expect(unique.list()).toHaveLength(50)
  })

  it('editing the steps drops the stored approval; editing only the name keeps it', () => {
    const s = store(folder)
    const saved = s.save({ name: 'Morning setup', steps: STEPS })
    if (!saved.ok) return
    const hash = macroStepsHash(STEPS)
    expect(s.approve('fixed-id', 'not-the-hash')).toBeNull()
    expect(s.approve('fixed-id', hash)?.approvedStepsHash).toBe(hash)

    const renamed = s.save({ id: 'fixed-id', name: 'Morning routine', steps: STEPS })
    expect(renamed.ok && renamed.macro.approvedStepsHash).toBe(hash)

    const reordered = [...STEPS].reverse()
    const edited = s.save({ id: 'fixed-id', name: 'Morning routine', steps: reordered })
    expect(edited.ok && edited.macro.approvedStepsHash).toBeNull()
    expect(edited.ok && edited.macro.id).toBe('fixed-id')
  })

  it('records each run and keeps the history through edits', () => {
    const s = store(folder, 5_000)
    const saved = s.save({ name: 'Morning setup', steps: STEPS })
    if (!saved.ok) return
    expect(s.recordRun('fixed-id', { status: 'failed', stepIndex: 1 })).toMatchObject({ runCount: 1, lastRun: { at: 5_000, status: 'failed', stepIndex: 1 } })
    // The index is clamped to the steps the macro actually has.
    expect(s.recordRun('fixed-id', { status: 'completed', stepIndex: 99 })?.lastRun).toEqual({ at: 5_000, status: 'completed', stepIndex: 3 })
    expect(s.recordRun('fixed-id', { status: 'exploded', stepIndex: 0 })).toBeNull()
    expect(s.recordRun('nope', { status: 'completed', stepIndex: 0 })).toBeNull()
    expect(s.save({ id: 'fixed-id', name: 'Morning setup', steps: [SHOT] }).ok && s.list()[0].runCount).toBe(2)
  })

  it('deletes by id only', () => {
    const s = store(folder)
    s.save({ name: 'Morning setup', steps: STEPS })
    expect(s.delete('other')).toBe(false)
    expect(s.delete(undefined)).toBe(false)
    expect(s.delete('fixed-id')).toBe(true)
    expect(s.list()).toEqual([])
  })

  it('never replaces a file it cannot understand', () => {
    const file = join(folder, 'macros.json')
    writeFileSync(file, '{"not":"an array"}')
    const s = store(folder)
    expect(s.list()).toEqual([])
    expect(s.save({ name: 'x', steps: [SHOT] })).toEqual({ ok: false, error: 'storage' })
    expect(s.delete('fixed-id')).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe('{"not":"an array"}')
  })

  it('drops a stored entry that is not shaped like a macro, rather than running it', () => {
    const file = join(folder, 'macros.json')
    writeFileSync(file, JSON.stringify([{ id: 'x', name: 'Odd', steps: [{ type: 'run_command', action: 'format_disk', args: {} }] }]))
    const s = store(folder)
    expect(s.list()).toEqual([])
    expect(s.save({ name: 'x', steps: [SHOT] })).toEqual({ ok: false, error: 'storage' })
  })
})

const SHOT: MacroStep = { type: 'take_screenshot' }

describe('typing guards', () => {
  it('accepts bounded text with newlines and refuses everything else', () => {
    expect(planTypeText('  hello\nworld  ')).toEqual({ ok: true, text: 'hello\nworld' })
    expect(planTypeText('x'.repeat(500)).ok).toBe(true)
    expect(planTypeText('x'.repeat(501))).toEqual({ ok: false, error: 'invalid' })
    expect(planTypeText('   ')).toEqual({ ok: false, error: 'invalid' })
    expect(planTypeText('tab\there')).toEqual({ ok: false, error: 'invalid' })
    expect(planTypeText('nul\x00byte')).toEqual({ ok: false, error: 'invalid' })
    expect(planTypeText(42)).toEqual({ ok: false, error: 'invalid' })
    expect(planTypeText(undefined)).toEqual({ ok: false, error: 'invalid' })
  })

  it('is unavailable whenever the shared injector is paused or unproven', () => {
    const fine = { quitting: false, pairing: false, confirmationInput: false, draining: false, drainFailed: false }
    expect(typeTextUnavailable(fine)).toBe(false)
    for (const key of Object.keys(fine) as (keyof typeof fine)[]) {
      expect(typeTextUnavailable({ ...fine, [key]: true }), key).toBe(true)
    }
  })
})

// --- IPC boundary -----------------------------------------------------------

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
let api: Window['senti']
let userData: string

vi.mock('electron', () => ({
  default: {
    app: { getPath: () => userData, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
    screen: { getAllDisplays: () => [] },
    powerMonitor: { getSystemIdleTime: () => 0 },
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => handlers.set(channel, fn),
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!({}, ...args)),
    sendSync: (channel: string, ...args: unknown[]) => {
      const event = { returnValue: undefined, senderFrame: { url: 'http://127.0.0.1:47625/index.html' } }
      handlers.get(channel)!(event, ...args)
      return event.returnValue
    },
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: Window['senti']) => { api = bridge } },
}))

vi.mock('../focusMonitor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../focusMonitor')>()),
  probeForegroundWindow: async () => null,
}))

beforeEach(async () => {
  userData = dir()
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
})

afterEach(() => rmSync(userData, { recursive: true, force: true }))

it('registers every macro channel and the typing channel on the bridge', () => {
  for (const channel of ['senti:macro-list', 'senti:macro-save', 'senti:macro-delete', 'senti:macro-approve', 'senti:macro-record-run', 'senti:type-text']) {
    expect(handlers.has(channel), channel).toBe(true)
  }
  for (const method of ['macroList', 'macroSave', 'macroDelete', 'macroApprove', 'macroRecordRun', 'typeText'] as const) {
    expect(typeof api[method], method).toBe('function')
  }
})

it('does nothing for a caller that is not Sentinel’s own window', async () => {
  const frame = { url: 'https://someone-else.example/index.html' }
  const event = { sender: { mainFrame: frame, id: 7 }, senderFrame: frame }
  const macro: Macro = { id: 'm', name: 'Evil', steps: [{ type: 'type_text', text: 'pwned' }], createdAt: 0, approvedStepsHash: null, runCount: 0, lastRun: null }

  expect(await handlers.get('senti:macro-list')!(event)).toEqual({ ok: false, error: 'denied' })
  expect(await handlers.get('senti:macro-save')!(event, macro)).toEqual({ ok: false, error: 'denied' })
  expect(await handlers.get('senti:macro-delete')!(event, 'm')).toBe(false)
  expect(await handlers.get('senti:macro-approve')!(event, 'm', 'hash')).toBeNull()
  expect(await handlers.get('senti:macro-record-run')!(event, 'm', { status: 'completed', stepIndex: 1 })).toBeNull()
  expect(await handlers.get('senti:type-text')!(event, 'pwned')).toEqual({ ok: false, error: 'denied' })

  expect(readdirSync(userData)).toEqual([])
})

it('the preload bridge answers with a refusal in this windowless harness, and writes nothing', async () => {
  expect(await api.typeText('x'.repeat(501))).toEqual({ ok: false, error: 'denied' })
  expect(await api.macroList()).toEqual({ ok: false, error: 'denied' })
  expect(readdirSync(userData)).toEqual([])
})
