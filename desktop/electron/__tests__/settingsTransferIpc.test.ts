import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKUP_PERMISSION_KEYS, type BackupPermissionKey } from '../../../shared/backupTypes'
import type { TransferLocalState } from '../../../shared/settingsBundleTypes'

/**
 * The settings export/import bridge at the IPC boundary.
 *
 * The mocked-electron harness never creates a window, so no call here can
 * reach the store — which is the point: every channel is registered, and every
 * one of them refuses a caller that is not Sentinel's own window, without
 * opening a dialog, asking about credentials, or touching a file. That holds
 * however the caller words its request, including "with secrets, please".
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const dialogs = vi.hoisted(() => ({ showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() }))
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
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: Window['senti']) => { api = bridge } },
}))

const local = (): TransferLocalState => ({
  settings: {
    permissions: Object.fromEntries(BACKUP_PERMISSION_KEYS.map((key) => [key, false])) as Record<BackupPermissionKey, boolean>,
    showWork: true,
    confirmActions: false,
    conversationHistory: true,
    dailyBriefing: { enabled: false, time: '09:00' },
    language: '',
  },
  turn: { urls: 'turn:relay.example:3478', credential: 'relay-pass' },
  microphone: null,
})

const REFUSED = { ok: false, error: 'Settings can only be exported or imported from Sentinel.' }
const CHANNELS = ['senti:settings-export', 'senti:settings-import-inspect', 'senti:settings-import-apply', 'senti:settings-import-cancel']

const expectNoDialogs = () => {
  expect(dialogs.showSaveDialog).not.toHaveBeenCalled()
  expect(dialogs.showOpenDialog).not.toHaveBeenCalled()
  expect(dialogs.showMessageBox).not.toHaveBeenCalled()
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-settings-ipc-'))
  for (const mock of Object.values(dialogs)) mock.mockClear()
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('registers all four settings channels on the bridge', () => {
  for (const channel of CHANNELS) expect(handlers.has(channel), channel).toBe(true)
  for (const method of ['settingsExport', 'settingsImportInspect', 'settingsImportApply', 'settingsImportCancel'] as const) {
    expect(typeof api[method], method).toBe('function')
  }
})

it('refuses a settings call that did not come from Sentinel’s own window', async () => {
  const before = readdirSync(dir).sort()

  expect(await api.settingsExport(local(), { includeSecrets: false })).toEqual(REFUSED)
  expect(await api.settingsExport(local(), { includeSecrets: true })).toEqual(REFUSED)
  expect(await api.settingsImportInspect(local())).toEqual(REFUSED)
  expect(await api.settingsImportApply('any-token', { applySecrets: false })).toEqual(REFUSED)
  expect(await api.settingsImportApply('any-token', { applySecrets: true })).toEqual(REFUSED)
  expect(await api.settingsImportCancel('any-token')).toBe(false)

  // Nothing was offered, asked, chosen or written.
  expectNoDialogs()
  expect(readdirSync(dir).sort()).toEqual(before)
})

it('refuses a caller that only looks like a window, from any origin', async () => {
  const before = readdirSync(dir).sort()
  const frame = { url: 'https://someone-else.example/index.html' }
  const event = { sender: { mainFrame: frame, id: 7 }, senderFrame: frame }

  expect(await handlers.get('senti:settings-export')!(event, local(), { includeSecrets: true })).toEqual(REFUSED)
  expect(await handlers.get('senti:settings-import-inspect')!(event, local())).toEqual(REFUSED)
  expect(await handlers.get('senti:settings-import-apply')!(event, 'any-token', { applySecrets: true })).toEqual(REFUSED)
  expect(await handlers.get('senti:settings-import-cancel')!(event, 'any-token')).toBe(false)

  expectNoDialogs()
  expect(readdirSync(dir).sort()).toEqual(before)
})
