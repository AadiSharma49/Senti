import {
  BACKUP_PERMISSION_KEYS,
  parseBackupSettings,
  type BackupPermissionKey,
  type BackupSettings,
} from '../../../shared/backupTypes'
import { LANG_KEY } from './greetingService'
import {
  CLIPBOARD_OPT_IN_KEY,
  CONFIRM_ACTIONS_KEY,
  CONVERSATION_HISTORY_KEY,
  DAILY_BRIEFING_KEY,
  PERMISSIONS_KEY,
  SHOW_WORK_KEY,
  useSettingsStore,
  type SettingsState,
} from '../state/settingsStore'
import { useUiStore } from '../state/uiStore'

/**
 * The renderer's half of a backup: the preferences that live in this
 * window's localStorage.
 *
 * Everything else in a backup (memories, reminders, conversations, the
 * proactive policy) is a file the main process owns. These are not, so they
 * are collected here, handed to main to be written, and applied here on the
 * way back.
 *
 * Applying is all-or-nothing too: the previous values are captured first and
 * put back if any write fails or main later refuses the import.
 */

type StoredState = Pick<SettingsState, 'permissions' | 'showWork' | 'confirmActions' | 'conversationHistory' | 'dailyBriefing'>

export interface SettingsSnapshot {
  storage: Array<[string, string | null]>
  state: StoredState
}

const STORAGE_KEYS = [
  PERMISSIONS_KEY,
  CLIPBOARD_OPT_IN_KEY,
  SHOW_WORK_KEY,
  CONFIRM_ACTIONS_KEY,
  CONVERSATION_HISTORY_KEY,
  DAILY_BRIEFING_KEY,
  LANG_KEY,
] as const

function storage(): Storage {
  // Throws when storage is unavailable; callers treat that as "could not apply".
  return window.localStorage
}

const stored = (key: string): string | null => {
  try { return storage().getItem(key) } catch { return null }
}

const storedState = (): StoredState => {
  const { permissions, showWork, confirmActions, conversationHistory, dailyBriefing } = useSettingsStore.getState()
  return { permissions: { ...permissions }, showWork, confirmActions, conversationHistory, dailyBriefing: { ...dailyBriefing } }
}

/** What a backup should carry from this window. */
export function collectSettings(): BackupSettings {
  const state = useSettingsStore.getState()
  const permissions = {} as Record<BackupPermissionKey, boolean>
  for (const key of BACKUP_PERMISSION_KEYS) permissions[key] = state.permissions[key] === true
  return {
    permissions,
    showWork: state.showWork === true,
    confirmActions: state.confirmActions === true,
    conversationHistory: state.conversationHistory === true,
    dailyBriefing: { enabled: state.dailyBriefing.enabled === true, time: state.dailyBriefing.time },
    language: stored(LANG_KEY) ?? '',
  }
}

export function snapshotSettings(): SettingsSnapshot {
  return {
    storage: STORAGE_KEYS.map((key) => [key, stored(key)] as [string, string | null]),
    state: storedState(),
  }
}

/** Put storage and the store back exactly as a snapshot found them. */
export function restoreSettings(snapshot: SettingsSnapshot): void {
  for (const [key, value] of snapshot.storage) {
    // One key at a time: a key that cannot be written must not stop the rest
    // from being put back.
    try {
      const store = storage()
      if (value === null) store.removeItem(key)
      else store.setItem(key, value)
    } catch {
      // Nothing more can be done for this key; the store below still reverts.
    }
  }
  useSettingsStore.setState(snapshot.state)
  useUiStore.getState().bumpSettingsEpoch()
}

/**
 * Replace this window's preferences with a validated backup's. Throws — with
 * everything already put back — if they cannot be stored.
 *
 * The proactive switch and quiet hours are not touched: main owns them and
 * applies them with the rest of the import.
 */
export function applySettings(next: BackupSettings): void {
  const settings = parseBackupSettings(next)
  if (!settings) throw new Error('those preferences are not valid')
  const snapshot = snapshotSettings()
  const dailyBriefing = { ...useSettingsStore.getState().dailyBriefing, enabled: settings.dailyBriefing.enabled, time: settings.dailyBriefing.time }
  try {
    const store = storage()
    store.setItem(PERMISSIONS_KEY, JSON.stringify(settings.permissions))
    // Restoring the switch is an explicit choice, so it carries the opt-in
    // marker; without it the switch would be forced back off on next load.
    if (settings.permissions.clipboardSync) store.setItem(CLIPBOARD_OPT_IN_KEY, '1')
    else store.removeItem(CLIPBOARD_OPT_IN_KEY)
    store.setItem(SHOW_WORK_KEY, JSON.stringify(settings.showWork))
    store.setItem(CONFIRM_ACTIONS_KEY, JSON.stringify(settings.confirmActions))
    store.setItem(CONVERSATION_HISTORY_KEY, JSON.stringify(settings.conversationHistory))
    // Whether today's briefing already ran stays this PC's business, so a
    // restore cannot cause a second one today.
    store.setItem(DAILY_BRIEFING_KEY, JSON.stringify(dailyBriefing))
    if (settings.language) store.setItem(LANG_KEY, settings.language)
    else store.removeItem(LANG_KEY)
  } catch (err) {
    restoreSettings(snapshot)
    throw err
  }
  useSettingsStore.setState({
    permissions: { ...useSettingsStore.getState().permissions, ...settings.permissions },
    showWork: settings.showWork,
    confirmActions: settings.confirmActions,
    conversationHistory: settings.conversationHistory,
    dailyBriefing,
  })
  useUiStore.getState().bumpSettingsEpoch()
}
