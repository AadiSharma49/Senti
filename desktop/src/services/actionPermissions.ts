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
  | 'codeBridge'
  | 'screenShare'
  | 'seeScreen'
  | 'systemControl'

/**
 * null means "needs no permission" — and every one of those is deliberate:
 * `remember` only writes to Sentinel's own local memory file, and
 * `set_reminder` only to its own reminder list. Neither touches anything on
 * the machine.
 */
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
  clean_temp: 'delete temporary files',
  empty_recycle_bin: 'empty the Recycle Bin',
  screen_share: 'share your screen',
  take_screenshot: 'take screenshots',
  look_at_screen: 'look at your screen',
  lock_workstation: 'lock your PC',
  power: 'power off or restart your PC',
  set_volume: 'change the volume',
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
