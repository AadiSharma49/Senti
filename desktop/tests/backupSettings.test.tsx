// @vitest-environment jsdom
/**
 * The renderer's half of backup and restore: the preferences that live in this
 * window, and the Control Center card that shows a plan before anything is
 * applied.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BackupSection from '../src/components/common/BackupSection'
import { applySettings, collectSettings, restoreSettings, snapshotSettings } from '../src/services/backupSettings'
import { LANG_KEY } from '../src/services/greetingService'
import {
  CLIPBOARD_OPT_IN_KEY,
  CONFIRM_ACTIONS_KEY,
  CONVERSATION_HISTORY_KEY,
  DAILY_BRIEFING_KEY,
  DEFAULT_PERMISSIONS,
  PERMISSIONS_KEY,
  SHOW_WORK_KEY,
  useSettingsStore,
} from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'
import {
  BACKUP_PERMISSION_KEYS,
  type BackupInspectResult,
  type BackupPermissionKey,
  type BackupSettings,
} from '../../shared/backupTypes'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const on = (...keys: BackupPermissionKey[]) =>
  Object.fromEntries(BACKUP_PERMISSION_KEYS.map((key) => [key, keys.includes(key)])) as Record<BackupPermissionKey, boolean>

const backupSettings = (over: Partial<BackupSettings> = {}): BackupSettings => ({
  permissions: on(),
  showWork: true,
  confirmActions: false,
  conversationHistory: true,
  dailyBriefing: { enabled: false, time: '09:00' },
  language: '',
  ...over,
})

/** What this PC holds before any restore: a briefing that already ran today, and a saved language. */
const TODAY = '2026-12-14'

const seedLocal = () => {
  localStorage.clear()
  localStorage.setItem(PERMISSIONS_KEY, JSON.stringify({ openApps: true, files: true }))
  localStorage.setItem(SHOW_WORK_KEY, 'true')
  localStorage.setItem(CONFIRM_ACTIONS_KEY, 'false')
  localStorage.setItem(CONVERSATION_HISTORY_KEY, 'true')
  localStorage.setItem(DAILY_BRIEFING_KEY, JSON.stringify({ enabled: false, time: '09:00', skippedDate: null, lastRunDate: TODAY, lastDeliveredDate: TODAY }))
  localStorage.setItem(LANG_KEY, 'en-GB')
  useSettingsStore.setState({
    permissions: { ...DEFAULT_PERMISSIONS },
    showWork: true,
    confirmActions: false,
    conversationHistory: true,
    dailyBriefing: { enabled: false, time: '09:00', skippedDate: null, lastRunDate: TODAY, lastDeliveredDate: TODAY },
    quietHours: { enabled: false, start: '22:00', end: '07:00' },
    proactivePolicySaveFailed: false,
  })
}

beforeEach(() => {
  seedLocal()
})

describe('collecting and applying preferences', () => {
  it('collects what this window holds, and nothing main owns', () => {
    expect(collectSettings()).toEqual(
      backupSettings({
        permissions: on('openApps', 'files', 'seeScreen', 'screenShare', 'systemControl', 'alwaysListening', 'readDocuments'),
        language: 'en-GB',
      }),
    )
    // The proactive switch is not a preference of this window's to export.
    expect(Object.keys(collectSettings().permissions)).not.toContain('proactive')
  })

  it('replaces preferences, keeps this PC’s briefing bookkeeping, and marks an explicit clipboard opt-in', () => {
    const epoch = useUiStore.getState().settingsEpoch
    const next = backupSettings({
      permissions: on('seeScreen', 'clipboardSync'),
      showWork: false,
      confirmActions: true,
      conversationHistory: false,
      dailyBriefing: { enabled: true, time: '07:30' },
      language: 'fr',
    })

    applySettings(next)

    expect(JSON.parse(localStorage.getItem(PERMISSIONS_KEY)!)).toEqual(next.permissions)
    expect(localStorage.getItem(CLIPBOARD_OPT_IN_KEY)).toBe('1')
    expect(localStorage.getItem(SHOW_WORK_KEY)).toBe('false')
    expect(localStorage.getItem(CONFIRM_ACTIONS_KEY)).toBe('true')
    expect(localStorage.getItem(CONVERSATION_HISTORY_KEY)).toBe('false')
    expect(localStorage.getItem(LANG_KEY)).toBe('fr')
    // The schedule comes from the backup; whether today's briefing already ran does not.
    expect(JSON.parse(localStorage.getItem(DAILY_BRIEFING_KEY)!)).toEqual({
      enabled: true,
      time: '07:30',
      skippedDate: null,
      lastRunDate: TODAY,
      lastDeliveredDate: TODAY,
    })

    const state = useSettingsStore.getState()
    expect(state.showWork).toBe(false)
    expect(state.confirmActions).toBe(true)
    expect(state.conversationHistory).toBe(false)
    expect(state.dailyBriefing).toEqual({ enabled: true, time: '07:30', skippedDate: null, lastRunDate: TODAY, lastDeliveredDate: TODAY })
    expect(state.permissions.clipboardSync).toBe(true)
    expect(state.permissions.files).toBe(false)
    // Main owns the proactive switch; applying preferences here must not touch it.
    expect(state.permissions.proactive).toBe(true)
    expect(useUiStore.getState().settingsEpoch).toBe(epoch + 1)
  })

  it('clears the opt-in marker and the saved language when the backup has neither', () => {
    localStorage.setItem(CLIPBOARD_OPT_IN_KEY, '1')

    applySettings(backupSettings())

    expect(localStorage.getItem(CLIPBOARD_OPT_IN_KEY)).toBeNull()
    expect(localStorage.getItem(LANG_KEY)).toBeNull()
  })

  it('refuses preferences it could not have exported, and changes nothing', () => {
    const before = snapshotSettings()

    // Background watching without on-demand looking is not a state the app produces.
    expect(() => applySettings(backupSettings({ permissions: on('watchScreen') }))).toThrow(/not valid/)
    expect(() => applySettings(backupSettings({ dailyBriefing: { enabled: true, time: '25:00' } }))).toThrow(/not valid/)
    expect(() => applySettings(backupSettings({ language: 'not a language' }))).toThrow(/not valid/)
    expect(() => applySettings({ permissions: on() } as BackupSettings)).toThrow(/not valid/)

    expect(snapshotSettings()).toEqual(before)
  })

  it('puts storage and the store back when a write fails part-way through', () => {
    const before = snapshotSettings()
    const realSetItem = Storage.prototype.setItem
    let failOnce = true
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === SHOW_WORK_KEY && failOnce) {
        failOnce = false
        throw new Error('QuotaExceededError')
      }
      return realSetItem.call(this, key, value)
    })

    expect(() =>
      applySettings(backupSettings({ permissions: on('clipboardSync'), showWork: false, language: 'fr' })),
    ).toThrow(/QuotaExceededError/)

    spy.mockRestore()
    // The permissions and the opt-in marker were already written by then; both are back.
    expect(snapshotSettings()).toEqual(before)
  })

  it('restores a snapshot exactly, whatever happened in between', () => {
    const before = snapshotSettings()
    applySettings(backupSettings({ permissions: on('clipboardSync'), showWork: false, confirmActions: true, language: 'fr' }))
    expect(snapshotSettings()).not.toEqual(before)

    restoreSettings(before)

    expect(snapshotSettings()).toEqual(before)
  })
})

describe('the backup card', () => {
  const preview = (over: Partial<Extract<BackupInspectResult, { ok: true }>> = {}): Extract<BackupInspectResult, { ok: true }> => ({
    ok: true,
    token: 'tok-1',
    fileName: 'sentinel-backup-2026-12-14.json',
    exportedAt: Date.UTC(2026, 11, 1, 9, 30),
    plan: {
      add: { memories: 12, reminders: 2, conversations: 30 },
      present: { memories: 0, reminders: 0, conversations: 0 },
      notAdded: { memories: 0, reminders: 0, conversations: 0 },
      pastReminders: 1,
      settings: [
        { key: 'showWork', label: 'Show me the work', from: 'on', to: 'off', grants: false },
        { key: 'permissions.seeScreen', label: 'Look at my screen when I ask', from: 'off', to: 'on', grants: true },
      ],
      unchangedSettings: 21,
    },
    summary: 'This will add 12 memories, 2 reminders, 30 conversation turns and overwrite 2 settings. Nothing will be deleted.',
    settings: backupSettings({ permissions: on('seeScreen'), showWork: false, language: 'fr' }),
    ...over,
  })

  let container: HTMLDivElement
  let root: Root
  let bridge: {
    backupExport: ReturnType<typeof vi.fn>
    backupInspect: ReturnType<typeof vi.fn>
    backupApply: ReturnType<typeof vi.fn>
    backupCancel: ReturnType<typeof vi.fn>
    conversationList: ReturnType<typeof vi.fn>
    readProactiveData: ReturnType<typeof vi.fn>
  }

  const q = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  const click = async (el: HTMLElement) => {
    await act(async () => {
      el.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  beforeEach(async () => {
    bridge = {
      backupExport: vi.fn(),
      backupInspect: vi.fn(),
      backupApply: vi.fn(),
      backupCancel: vi.fn().mockResolvedValue(true),
      conversationList: vi.fn().mockResolvedValue([]),
      readProactiveData: vi.fn(() => ({ policy: { enabled: false, quietHours: { enabled: false, start: '22:00', end: '07:00' } }, entries: [] })),
    }
    window.senti = bridge as unknown as Window['senti']
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(<BackupSection />)
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  it('saves a backup and says what it holds', async () => {
    bridge.backupExport.mockResolvedValue({ ok: true, path: 'C:/backups/sentinel.json', counts: { memories: 3, reminders: 1, conversations: 40 } })

    await click(q('backup-export')!)

    expect(bridge.backupExport).toHaveBeenCalledWith(collectSettings())
    expect(q('backup-status')!.textContent).toContain('3 memories')
    expect(q('backup-status')!.textContent).toContain('1 reminder')
    expect(q('backup-status')!.textContent).toContain('40 conversation turns')
    expect(q('backup-error')).toBeNull()
    // The card says plainly what a backup never carries.
    expect(container.textContent).toContain('Never included: the device token')
  })

  it('says so when no backup could be saved', async () => {
    bridge.backupExport.mockResolvedValue({ ok: false, error: 'No backup was written: this PC’s memory file could not be read.' })

    await click(q('backup-export')!)

    expect(q('backup-error')!.textContent).toContain('No backup was written')
    expect(q('backup-status')!.textContent).toBe('')
  })

  it('shows exactly what would change and applies nothing until it is confirmed', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue(preview())

    await click(q('backup-import')!)

    expect(bridge.backupInspect).toHaveBeenCalledWith(collectSettings())
    expect(q('backup-preview-file')!.textContent).toBe('sentinel-backup-2026-12-14.json')
    expect(q('backup-plan-summary')!.textContent).toBe(preview().summary)
    const lines = q('backup-plan-lines')!.textContent ?? ''
    expect(lines).toContain('Add 12 memories.')
    expect(lines).toContain('Add 2 reminders.')
    expect(lines).toContain('Add 30 conversation turns.')
    expect(lines).toContain('1 reminder already past its time — not restored.')
    expect(lines).toContain('21 settings already match this PC.')
    const changes = container.querySelectorAll('[data-testid="backup-setting-change"]')
    expect(changes).toHaveLength(2)
    expect(changes[0].textContent).toContain('Show me the work')
    expect(changes[0].textContent).toContain('on')
    expect(changes[0].textContent).toContain('off')
    // Turning on access this PC does not have is called out on its own.
    expect(q('backup-grants')!.textContent).toContain('Look at my screen when I ask')

    expect(bridge.backupApply).not.toHaveBeenCalled()
    expect(snapshotSettings()).toEqual(before)
    // The safe choice has focus, so a stray Enter cannot restore.
    expect(document.activeElement).toBe(q('backup-cancel'))
  })

  it('backs out of the preview on Escape and tells main to drop it', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue(preview())
    await click(q('backup-import')!)

    await act(async () => {
      q('backup-preview')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(bridge.backupCancel).toHaveBeenCalledWith('tok-1')
    expect(q('backup-preview')).toBeNull()
    expect(bridge.backupApply).not.toHaveBeenCalled()
    expect(snapshotSettings()).toEqual(before)
  })

  it('cancelling closes the preview without applying anything', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue(preview())
    await click(q('backup-import')!)

    await click(q('backup-cancel')!)

    expect(bridge.backupCancel).toHaveBeenCalledWith('tok-1')
    expect(q('backup-preview')).toBeNull()
    expect(bridge.backupApply).not.toHaveBeenCalled()
    expect(snapshotSettings()).toEqual(before)
  })

  it('applies the previewed plan only after it is confirmed', async () => {
    bridge.backupInspect.mockResolvedValue(preview())
    bridge.backupApply.mockResolvedValue({ ok: true, applied: { memories: 12, reminders: 2, conversations: 30 } })

    await click(q('backup-import')!)
    await click(q('backup-confirm')!)

    expect(bridge.backupApply).toHaveBeenCalledWith('tok-1')
    expect(bridge.backupCancel).not.toHaveBeenCalled()
    expect(q('backup-preview')).toBeNull()
    expect(q('backup-status')!.textContent).toContain('added 12 memories')
    expect(q('backup-status')!.textContent).toContain('added 2 reminders')
    expect(q('backup-status')!.textContent).toContain('overwrote 2 settings')

    // The preferences from the preview are the ones now in force.
    expect(localStorage.getItem(SHOW_WORK_KEY)).toBe('false')
    expect(localStorage.getItem(LANG_KEY)).toBe('fr')
    expect(useSettingsStore.getState().showWork).toBe(false)
    expect(useSettingsStore.getState().permissions.seeScreen).toBe(true)
    expect(useSettingsStore.getState().permissions.files).toBe(false)
  })

  it('puts this PC’s preferences back when main refuses the import', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue(preview())
    bridge.backupApply.mockResolvedValue({ ok: false, error: 'Something changed on this PC after the preview, so nothing was imported.' })

    await click(q('backup-import')!)
    await click(q('backup-confirm')!)

    expect(q('backup-error')!.textContent).toContain('Something changed on this PC')
    expect(q('backup-preview')).toBeNull()
    expect(snapshotSettings()).toEqual(before)
  })

  it('puts this PC’s preferences back when the bridge itself fails', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue(preview())
    bridge.backupApply.mockRejectedValue(new Error('bridge is gone'))

    await click(q('backup-import')!)
    await click(q('backup-confirm')!)

    expect(q('backup-error')!.textContent).toContain('Nothing was imported')
    expect(q('backup-error')!.textContent).toContain('bridge is gone')
    expect(snapshotSettings()).toEqual(before)
  })

  it('reports a file main refused, and applies nothing', async () => {
    const before = snapshotSettings()
    bridge.backupInspect.mockResolvedValue({
      ok: false,
      error: 'That backup file has been changed or damaged since it was exported. Nothing was imported.',
    })

    await click(q('backup-import')!)

    expect(q('backup-error')!.textContent).toContain('changed or damaged')
    expect(q('backup-preview')).toBeNull()
    expect(bridge.backupApply).not.toHaveBeenCalled()
    expect(snapshotSettings()).toEqual(before)
  })

  it('stays quiet when the user simply chose no file', async () => {
    bridge.backupInspect.mockResolvedValue({ ok: false, canceled: true, error: 'No file was chosen.' })

    await click(q('backup-import')!)

    expect(q('backup-error')).toBeNull()
    expect(q('backup-preview')).toBeNull()
    expect(bridge.backupApply).not.toHaveBeenCalled()
  })
})
