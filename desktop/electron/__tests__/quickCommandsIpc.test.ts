import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The quick-command channels at the IPC boundary.
 *
 * Three of them take no action on their own — a hotkey switch, a read of the
 * last opened file — but the last-file read is still this PC's business, and
 * the hotkey switch decides what Senti intercepts worldwide. So each is
 * registered, and each refuses a caller that is not Senti's own window.
 *
 * The harness here never creates a window, so no caller can be trusted; the
 * main-process halves are covered in lastFile.test.ts and
 * quickCommandHotkey.test.ts.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const shortcuts = { register: vi.fn(() => true), unregister: vi.fn() }
let api: Window['senti']
let dir: string

vi.mock('electron', () => ({
  default: {
    app: { getPath: () => dir, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => handlers.set(channel, fn),
    },
    globalShortcut: shortcuts,
    dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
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

const CHANNELS = ['senti:quick-command-hotkey', 'senti:last-opened-file']

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-quick-command-ipc-'))
  shortcuts.register.mockClear()
  shortcuts.unregister.mockClear()
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('registers both quick-command channels on the bridge', () => {
  for (const channel of CHANNELS) expect(handlers.has(channel), channel).toBe(true)
  expect(typeof api.setQuickCommandHotkey).toBe('function')
  expect(typeof api.lastOpenedFile).toBe('function')
  expect(typeof api.onQuickCommand).toBe('function')
})

it('refuses a hotkey switch and a last-file read that did not come from Senti’s own window', async () => {
  const before = readdirSync(dir).sort()
  const frame = { url: 'https://someone-else.example/index.html' }
  const foreign = { sender: { mainFrame: frame, id: 9 }, senderFrame: frame }

  expect(await api.setQuickCommandHotkey(false)).toBe(false)
  expect(await handlers.get('senti:quick-command-hotkey')!(foreign, true)).toBe(false)
  expect(await api.lastOpenedFile()).toBeNull()
  expect(await handlers.get('senti:last-opened-file')!(foreign)).toBeNull()

  expect(shortcuts.register).not.toHaveBeenCalled()
  expect(shortcuts.unregister).not.toHaveBeenCalled()
  expect(readdirSync(dir).sort()).toEqual(before)
})
