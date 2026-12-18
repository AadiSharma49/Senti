import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The crash-report bridge at the IPC boundary.
 *
 * Like the backup bridge, every crash-report channel refuses a caller that
 * is not Sentinel's own window — without opening the dialog that consents
 * to sending, without touching the report file, and without a network call.
 * The window-less harness used here never creates the main window, so this
 * file is the refusal half; what the trusted half does once the window asks
 * (scrub before disk, re-scrub before the wire, the dialog defaults to
 * Cancel, only a stored id can be sent) is checked in crashReports.test.ts
 * and, through the real Settings card, in tests/crashReports.test.tsx.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const dialogs = vi.hoisted(() => ({ showMessageBox: vi.fn() }))
const fetchMock = vi.fn()
let api: Window['senti']
let dir: string

vi.mock('electron', () => ({
  default: {
    app: { getPath: () => dir, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => handlers.set(channel, fn),
    },
    dialog: dialogs,
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!({}, ...args)),
    sendSync: (channel: string, ...args: unknown[]) => {
      const event = { returnValue: undefined, senderFrame: { url: 'http://127.0.0.1:47625/index.html' } }
      handlers.get(channel)!(event, ...args)
      return event.returnValue
    },
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: Window['senti']) => { api = bridge } },
}))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-crash-ipc-'))
  dialogs.showMessageBox.mockClear()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const REFUSED_SEND = { ok: false, reason: 'unknown', report: null }

it('registers every crash-report channel and exposes it on the bridge', () => {
  for (const channel of ['senti:crash-list', 'senti:crash-record', 'senti:crash-delete', 'senti:crash-clear', 'senti:crash-send']) {
    expect(handlers.has(channel), channel).toBe(true)
  }
  for (const method of ['crashReportList', 'crashReportRecord', 'crashReportDelete', 'crashReportClear', 'crashReportSend', 'onCrashReportRecorded'] as const) {
    expect(typeof api[method], method).toBe('function')
  }
})

it('refuses every crash-report call that did not come from Sentinel’s own window', async () => {
  const before = readdirSync(dir).sort()
  // No window exists in this harness, so no sender can be the window's own frame.
  expect(await api.crashReportList()).toEqual([])
  expect(await api.crashReportRecord(new Error('not from the window'), [])).toBeNull()
  expect(await api.crashReportDelete('crash-x')).toBe(false)
  expect(await api.crashReportClear()).toBe(false)
  expect(await api.crashReportSend('crash-x')).toEqual(REFUSED_SEND)
  expect(await api.crashReportSend('anything at all')).toEqual(REFUSED_SEND)

  // Nothing was asked of the person, written to disk, or put on the wire.
  expect(dialogs.showMessageBox).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
  expect(existsSync(join(dir, 'crash-reports.json'))).toBe(false)
  expect(readdirSync(dir).sort()).toEqual(before)
})

it('a sender whose frame is another origin is refused on the channel directly, even with a real report id', async () => {
  const stranger = { sender: 'other-contents', senderFrame: { url: 'https://evil.example/' } }
  expect(await handlers.get('senti:crash-send')!(stranger, 'crash-x')).toEqual(REFUSED_SEND)
  expect(await handlers.get('senti:crash-record')!(stranger, 'renderer-error', new Error('x'), [])).toBeNull()
  expect(await handlers.get('senti:crash-list')!(stranger)).toEqual([])
  expect(dialogs.showMessageBox).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})
