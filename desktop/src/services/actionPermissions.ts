import { EDITOR_COMMANDS } from '../../../shared/codeBridgeActions'

/**
 * Which switch in the Control Center governs which action.
 *
 * A table rather than scattered `if` checks, so the mapping can be tested
 * directly. The failure this guards against is quiet and bad: a new action
 * shipped with no permission attached would run regardless of what the user
 * had switched off, and nothing in the UI would reveal it.
 */
export type PermissionKey =
  | 'openApps'
  | 'closeApps'
  | 'cleanup'
  | 'files'
  | 'readDocuments'
  | 'remoteFiles'
  | 'codeBridge'
  | 'screenShare'
  | 'seeScreen'
  | 'systemControl'
  | 'typeText'

/**
 * Service-owned requests are authorized directly, not callable as model tools.
 * A null permission key means there is no separate Settings switch. It does
 * not waive per-action confirmation or the requirement for user intent.
 */
export const SERVICE_ACTION_PERMISSIONS = {
  use_clipboard: null,
  read_system_context: null,
  list_reminders: null,
  cancel_reminder: null,
  /** The editor text behind "explain/review this". Read by the turn itself. */
  read_editor_context: 'codeBridge',
  remote_file_list: 'remoteFiles',
  remote_file_read: 'remoteFiles',
  /** Typing into whatever window is focused — only the macro runner asks for this. */
  type_text: 'typeText',
  /** Replaying a stored macro. Each step is authorized on its own; this only gates the run as a whole. */
  run_macro: null,
} as const

export const ACTION_PERMISSIONS: Record<string, PermissionKey | null> = {
  ...Object.fromEntries(Object.keys(EDITOR_COMMANDS).map(name => [name, 'codeBridge' as const])),
  open_app: 'openApps',
  focus_window: 'openApps',
  close_app: 'closeApps',
  close_current: 'closeApps',
  show_desktop: 'systemControl',
  open_folder: 'files',
  open_file: 'files',
  reveal_in_explorer: 'files',
  /** Reading a document's contents is not the same as opening it in its app. */
  read_document: 'readDocuments',
  clean_temp: 'cleanup',
  empty_recycle_bin: 'cleanup',
  screen_share: 'screenShare',
  take_screenshot: 'seeScreen',
  look_at_screen: 'seeScreen',
  lock_workstation: 'systemControl',
  power: 'systemControl',
  set_volume: 'systemControl',
  remember: null,
  set_reminder: null,
  recent_changes: null,
  daily_briefing: null,
  search_conversations: null,
  ...SERVICE_ACTION_PERMISSIONS,
}

export const DENIED_PHRASE: Record<string, string> = {
  ...Object.fromEntries(Object.keys(EDITOR_COMMANDS).map(name => [name, 'use the VS Code bridge'])),
  open_app: 'open apps',
  focus_window: 'switch or focus windows',
  close_app: 'close apps',
  close_current: 'close apps',
  show_desktop: 'minimise windows',
  open_folder: 'open your files and folders',
  open_file: 'open your files and folders',
  reveal_in_explorer: 'open your files and folders',
  read_document: 'read the contents of your files',
  clean_temp: 'delete temporary files',
  empty_recycle_bin: 'empty the Recycle Bin',
  screen_share: 'share your screen',
  take_screenshot: 'take screenshots',
  look_at_screen: 'look at your screen',
  lock_workstation: 'lock your PC',
  power: 'power off or restart your PC',
  remote_file_list: 'list your files for another device',
  remote_file_read: 'send your files to another device',
  read_editor_context: 'use the VS Code bridge',
  set_volume: 'change the volume',
  type_text: 'type text into other windows',
}

export const ACTION_LABELS: Record<string, string> = {
  ...Object.fromEntries(
    Object.keys(EDITOR_COMMANDS).map((name) => [name, `VS Code · ${name.replace(/_/g, ' ')}`])
  ),
  open_app: 'Open application',
  focus_window: 'Focus window',
  close_app: 'Close application',
  close_current: 'Close active window',
  show_desktop: 'Show desktop',
  open_folder: 'Open folder',
  open_file: 'Open file',
  reveal_in_explorer: 'Reveal in File Explorer',
  read_document: 'Read a document',
  clean_temp: 'Clean temp files',
  empty_recycle_bin: 'Empty Recycle Bin',
  screen_share: 'Screen share',
  take_screenshot: 'Take screenshot',
  look_at_screen: 'Inspect screen',
  lock_workstation: 'Lock workstation',
  power: 'Power action',
  set_volume: 'Change volume',
  remember: 'Save memory',
  set_reminder: 'Set reminder',
  recent_changes: 'Summarize recent changes',
  daily_briefing: 'Deliver daily briefing',
  search_conversations: 'Search past conversations',
  list_reminders: 'List reminders',
  cancel_reminder: 'Cancel reminder',
  use_clipboard: 'Use clipboard',
  read_editor_context: 'Read editor code',
  read_system_context: 'Check PC vitals',
  remote_file_list: 'List files on this PC',
  remote_file_read: 'Download file from this PC',
  type_text: 'Type text',
  run_macro: 'Run macro',
}

/**
 * Actions a macro must ask about on EVERY run, not only the first one.
 *
 * These are the ones the confirmation system already treats as needing a
 * deliberate opt-in (their permission ships off) or that change the whole
 * machine in one step: closing what you are working in, deleting, powering
 * off, showing your screen elsewhere, and typing keystrokes as you. The test
 * cross-checks the list against the off-by-default permissions so a new
 * gated action cannot quietly become "run without asking".
 */
export const SENSITIVE_ACTIONS: ReadonlySet<string> = new Set([
  'clean_temp',
  'empty_recycle_bin',
  'power',
  'close_app',
  'close_current',
  'screen_share',
  'type_text',
])

export function isSensitiveAction(action: string): boolean {
  return SENSITIVE_ACTIONS.has(action)
}

/** True when `action` is part of the explicit known-safe desktop action allowlist. */
export function isKnownSafeAction(action: string): boolean {
  return typeof action === 'string' && Object.prototype.hasOwnProperty.call(ACTION_PERMISSIONS, action)
}

/** True when this action may run under the given permission settings. */
export function isActionAllowed(action: string, perms: Record<string, boolean>): boolean {
  // An action we don't recognise is refused rather than allowed. Failing shut
  // is the only safe default for something that acts on a real machine.
  if (!isKnownSafeAction(action)) return false
  const key = ACTION_PERMISSIONS[action]
  if (key === null) return true
  return perms[key] === true
}
