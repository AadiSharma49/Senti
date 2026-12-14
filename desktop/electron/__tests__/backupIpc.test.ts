import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKUP_PERMISSION_KEYS, type BackupPermissionKey, type BackupSettings } from '../../../shared/backupTypes'

/**
 * The backup bridge at the IPC boundary.
 *
 * The mocked-electron harness never creates a window, so no call here can
 * reach the store — which is the point: every channel is registered, and every
 * one of them refuses a caller that is not Sentinel's own window, without
 * opening a dialog or touching a file.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const dialogs = vi.hoisted(() => ({ showSaveDialog: vi.fn(), showOpenDialog: vi.fn() }))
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

const settings = (): BackupSettings => ({
  permissions: Object.fromEntries(BACKUP_PERMISSION_KEYS.map((key) => [key, false])) as Record<BackupPermissionKey, boolean>,
  showWork: true,
  confirmActions: false,
  conversationHistory: true,
  dailyBriefing: { enabled: false, time: '09:00' },
  language: '',
})

const REFUSED = { ok: false, error: 'Backups can only be saved or restored from Sentinel.' }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-backup-ipc-'))
  dialogs.showSaveDialog.mockClear()
  dialogs.showOpenDialog.mockClear()
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('registers all four backup channels on the bridge', () => {
  for (const channel of ['senti:backup-export', 'senti:backup-inspect', 'senti:backup-apply', 'senti:backup-cancel']) {
    expect(handlers.has(channel), channel).toBe(true)
  }
  for (const method of ['backupExport', 'backupInspect', 'backupApply', 'backupCancel'] as const) {
    expect(typeof api[method], method).toBe('function')
  }
})

it('refuses a backup call that did not come from Sentinel’s own window', async () => {
  const before = readdirSync(dir).sort()

  expect(await api.backupExport(settings())).toEqual(REFUSED)
  expect(await api.backupInspect(settings())).toEqual(REFUSED)
  expect(await api.backupApply('any-token')).toEqual(REFUSED)
  expect(await api.backupCancel('any-token')).toBe(false)

  // Nothing was offered, chosen or written.
  expect(dialogs.showSaveDialog).not.toHaveBeenCalled()
  expect(dialogs.showOpenDialog).not.toHaveBeenCalled()
  expect(readdirSync(dir).sort()).toEqual(before)
})

it('refuses a caller that only looks like a window, from any origin', async () => {
  const before = readdirSync(dir).sort()
  const frame = { url: 'https://someone-else.example/index.html' }
  const event = { sender: { mainFrame: frame, id: 7 }, senderFrame: frame }

  expect(await handlers.get('senti:backup-export')!(event, settings())).toEqual(REFUSED)
  expect(await handlers.get('senti:backup-inspect')!(event, settings())).toEqual(REFUSED)
  expect(await handlers.get('senti:backup-apply')!(event, 'any-token')).toEqual(REFUSED)
  expect(await handlers.get('senti:backup-cancel')!(event, 'any-token')).toBe(false)

  expect(readdirSync(dir).sort()).toEqual(before)
})
