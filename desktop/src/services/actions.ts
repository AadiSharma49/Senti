import { EDITOR_COMMANDS, editorArgs, isEditorAction } from '../../../shared/codeBridgeActions'
import { requestActionConfirmation } from '../state/actionConfirmStore'
import { recordActionAttempt, type ActionAttemptStatus, type ActionRejectionReason } from '../state/actionLogStore'
import { useSettingsStore } from '../state/settingsStore'
import { ACTION_LABELS, ACTION_PERMISSIONS, DENIED_PHRASE, isActionAllowed, isKnownSafeAction } from './actionPermissions'
import { startScreenShare, stopScreenShare } from './screenShare'
import { scheduleFromModel } from './reminders'
import { SCREENSHOTS_FOLDER_LABEL, screenshotSavedReply } from './screenshots'
import { lookAtScreen } from './vision'

const deniedMessage = (what: string) => `I'm not allowed to ${what}. You can turn that on in Settings.`
const CANCELLED_MESSAGE = 'Cancelled — I did not run that action.'

function surfaceDesktopHud(): void {
  try {
    void window.senti?.hudShow?.()
  } catch {
    // outside Electron
  }
}

function actionDisplayLabel(actionName: string): string {
  if (Object.prototype.hasOwnProperty.call(ACTION_LABELS, actionName)) {
    return ACTION_LABELS[actionName]
  }
  return actionName ? `Blocked action (${actionName})` : 'Unknown action'
}

function summarizeActionTarget(actionName: string, args: Record<string, unknown>): string {
  const root = typeof args.root === 'string' && args.root.trim() ? args.root.trim() : ''
  const relPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : ''
  const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : ''
  const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : ''
  const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : ''
  const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : ''

  if (root && relPath) return `${root}/${relPath}`
  if (root) return root
  if (relPath) return relPath
  if (name) return name
  if (title) return title
  if (app) return app
  if (query) return query
  if (actionName === 'power' && typeof args.mode === 'string') return args.mode
  if (actionName === 'set_volume' && typeof args.direction === 'string') return args.direction
  if (actionName === 'screen_share') return args.on === false ? 'stop' : 'start'
  if (actionName === 'look_at_screen' && typeof args.question === 'string') return args.question.slice(0, 80)
  return ''
}

function formatConfirmationSummary(actionName: string, label: string, target: string): string {
  if (actionName === 'open_app') return `Open application "${target || 'app'}"`
  if (actionName === 'focus_window') return `Bring window "${target || 'window'}" to the foreground`
  if (actionName === 'close_app') return `Close running application "${target || 'app'}"`
  if (actionName === 'close_current') return 'Close the active foreground window'
  if (actionName === 'open_folder') return `Open folder "${target || 'folder'}" in File Explorer`
  if (actionName === 'open_file') return `Open "${target || 'file'}" in its default application`
  if (actionName === 'reveal_in_explorer') return `Reveal "${target || 'item'}" in File Explorer`
  if (actionName === 'power') return `Run power command "${target || 'power'}" on this PC`
  if (actionName === 'lock_workstation') return 'Lock this PC'
  if (actionName === 'clean_temp') return 'Delete temporary files on this PC'
  if (actionName === 'empty_recycle_bin') return 'Permanently empty the Recycle Bin'
  return target ? `${label}: ${target}` : label
}

function buildFileBridgeTarget(
  args: Record<string, unknown>,
  preferNameFirst: boolean
): string | { root?: string; path?: string; query?: string; name?: string } {
  const hasStructured =
    (typeof args.root === 'string' && args.root.trim().length > 0) ||
    (typeof args.path === 'string' && args.path.trim().length > 0)

  if (hasStructured) {
    return {
      ...(typeof args.root === 'string' ? { root: args.root } : {}),
      ...(typeof args.path === 'string' ? { path: args.path } : {}),
      ...(typeof args.query === 'string' ? { query: args.query } : {}),
      ...(typeof args.name === 'string' ? { name: args.name } : {}),
    }
  }

  return preferNameFirst
    ? String(args.name ?? args.query ?? '')
    : String(args.query ?? args.name ?? '')
}

function logAttempt(
  actionName: string,
  target: string,
  source: 'voice' | 'remote',
  status: ActionAttemptStatus,
  outcome: string,
  reason?: ActionRejectionReason
): void {
  recordActionAttempt({
    action: actionName,
    label: actionDisplayLabel(actionName),
    target,
    source,
    status,
    reason,
    outcome,
  })
}

async function performAppAction(
  action: { name: 'open_app' | 'close_app'; args: Record<string, unknown> },
  source: 'voice' | 'remote',
  opts: { logUnknown: boolean; alreadyGated: boolean }
): Promise<{ text: string; unknown: boolean }> {
  const target = String(action.args?.name ?? '')

  if (!opts.alreadyGated) {
    const perms = useSettingsStore.getState().permissions
    if (!isActionAllowed(action.name, perms as unknown as Record<string, boolean>)) {
      const text = deniedMessage(DENIED_PHRASE[action.name] ?? 'do that')
      logAttempt(action.name, target, source, 'rejected', text, 'permission-denied')
      return { text, unknown: false }
    }

    surfaceDesktopHud()

    if (useSettingsStore.getState().confirmActions) {
      const label = actionDisplayLabel(action.name)
      const approved = await requestActionConfirmation({
        action: action.name,
        label,
        target,
        summary: formatConfirmationSummary(action.name, label, target),
        source,
        permissionKey: ACTION_PERMISSIONS[action.name] ?? null,
      })
      if (!approved) {
        logAttempt(action.name, target, source, 'rejected', CANCELLED_MESSAGE, 'user-cancelled')
        return { text: CANCELLED_MESSAGE, unknown: false }
      }
    }
  }

  const senti = window.senti

  if (action.name === 'open_app') {
    const res = await senti?.openApp?.(target)
    if (res?.ok) {
      const resolvedLabel = res.label ?? target
      const text = res.focused
        ? `${resolvedLabel} was already open — switched to it.`
        : `Opening ${resolvedLabel}.`
      logAttempt(action.name, resolvedLabel, source, 'executed', text)
      return { text, unknown: false }
    }
    if (res?.error === 'denied') {
      const text = `I'm not allowed to open "${target || 'that'}" — only allowlisted safe applications can be launched.`
      logAttempt(action.name, target, source, 'rejected', text, 'blocked-target')
      return { text, unknown: false }
    }
    if (res?.error === 'unknown') {
      const text = `I don't know how to open ${target} yet.`
      if (opts.logUnknown) {
        logAttempt(action.name, target, source, 'rejected', text, 'not-allowlisted')
      }
      return { text, unknown: true }
    }
    const text = `I couldn't open ${target}.`
    logAttempt(action.name, target, source, 'failed', text)
    return { text, unknown: false }
  }

  const res = await senti?.closeApp?.(target)
  if (res?.ok) {
    const resolvedLabel = res.label ?? target
    const text = `Closed ${resolvedLabel}.`
    logAttempt(action.name, resolvedLabel, source, 'executed', text)
    return { text, unknown: false }
  }
  if (res?.error === 'denied') {
    const text = `I'm not allowed to close "${target || 'that'}".`
    logAttempt(action.name, target, source, 'rejected', text, 'blocked-target')
    return { text, unknown: false }
  }
  if (res?.error === 'unknown') {
    const text = `I can't close ${target} yet.`
    if (opts.logUnknown) {
      logAttempt(action.name, target, source, 'failed', text)
    }
    return { text, unknown: true }
  }
  const text = `I couldn't close ${target}.`
  logAttempt(action.name, target, source, 'failed', text)
  return { text, unknown: false }
}

/**
 * open_app / close_app against the machine, with the permission dial, optional
 * interactive confirmation, HUD surfacing, and desktop action log applied.
 *
 * Returns the line Sentinel should say, plus `unknown` when the OS reported
 * that this target is neither a known allowlisted app (open) nor a running
 * process (close). The local fast-path uses that flag to fall through to the
 * model instead of announcing a failure for something the brain could resolve
 * — e.g. a file called "resume" is not an app.
 */
export async function runLocalAppAction(
  action: { name: 'open_app' | 'close_app'; args: Record<string, unknown> },
  source: 'voice' | 'remote' = 'voice'
): Promise<{ text: string; unknown: boolean } | null> {
  return performAppAction(action, source, { logUnknown: false, alreadyGated: false })
}

/**
 * Carry out an action the model or remote command queue asked for.
 *
 * Three gates stand before any state-changing action runs:
 *  1. The explicit safe-action allowlist and user permission consent dial (`isActionAllowed`).
 *  2. Visible desktop surfacing + interactive confirmation when `confirmActions` is enabled.
 *  3. Scoped main-process allowlist and three-layer path containment (`desktopActions.ts`).
 *
 * Every attempt — including rejected ones — is recorded in `useActionLogStore`.
 */
export async function runAction(
  action: {
    name: string
    args: Record<string, unknown>
  },
  source: 'voice' | 'remote' = 'voice'
): Promise<string | null> {
  const actionName = typeof action?.name === 'string' ? action.name : ''
  const args =
    action?.args && typeof action.args === 'object' && !Array.isArray(action.args)
      ? action.args
      : ({} as Record<string, unknown>)
  const perms = useSettingsStore.getState().permissions
  const senti = window.senti
  const summaryTarget = summarizeActionTarget(actionName, args)

  if (!isActionAllowed(actionName, perms as unknown as Record<string, boolean>)) {
    const known = isKnownSafeAction(actionName)
    const text = deniedMessage(known ? (DENIED_PHRASE[actionName] ?? 'do that') : 'do that')
    logAttempt(
      actionName || '(unknown)',
      summaryTarget,
      source,
      'rejected',
      text,
      known ? 'permission-denied' : 'not-allowlisted'
    )
    return text
  }

  if (isEditorAction(actionName)) {
    // Remote commands report their result to the dashboard. Never expose this
    // local-only channel (including editor content and diagnostics) to that path.
    if (source !== 'voice') {
      const text = "I'm not allowed to use the VS Code bridge from a remote command."
      logAttempt(actionName, summaryTarget, source, 'rejected', text, 'remote-restricted')
      return text
    }
    const validatedArgs = editorArgs(actionName, action?.args)
    if (!validatedArgs) {
      const text = 'Invalid VS Code request. Nothing was sent to the editor.'
      logAttempt(actionName, summaryTarget, source, 'rejected', text, 'invalid-args')
      return text
    }

    surfaceDesktopHud()
    if (useSettingsStore.getState().confirmActions) {
      const label = actionDisplayLabel(actionName)
      const approved = await requestActionConfirmation({
        action: actionName,
        label,
        target: summaryTarget,
        summary: formatConfirmationSummary(actionName, label, summaryTarget),
        source,
        permissionKey: ACTION_PERMISSIONS[actionName] ?? null,
      })
      if (!approved) {
        logAttempt(actionName, summaryTarget, source, 'rejected', CANCELLED_MESSAGE, 'user-cancelled')
        return CANCELLED_MESSAGE
      }
    }

    try {
      const res = await senti?.codeBridgeRequest?.(EDITOR_COMMANDS[actionName], validatedArgs)
      if (!res || typeof res.ok !== 'boolean' || typeof res.text !== 'string') {
        const text = 'The VS Code bridge is unavailable.'
        logAttempt(actionName, summaryTarget, source, 'failed', text)
        return text
      }
      // Keep private editor file content out of persisted logs; log status only.
      logAttempt(
        actionName,
        summaryTarget,
        source,
        res.ok ? 'executed' : 'failed',
        res.ok ? `Completed ${actionDisplayLabel(actionName)}.` : 'VS Code declined or failed the request.'
      )
      return res.text || (res.ok ? 'The editor returned an empty result.' : 'The editor declined the request.')
    } catch {
      const text = 'No response from VS Code. Check the editor before retrying.'
      logAttempt(actionName, summaryTarget, source, 'failed', text)
      return text
    }
  }

  // `remember` only appends a note to Sentinel's own local memory file; every
  // other action changes or inspects desktop state and is surfaced + gated.
  if (ACTION_PERMISSIONS[actionName] !== null) {
    surfaceDesktopHud()
    if (useSettingsStore.getState().confirmActions) {
      const label = actionDisplayLabel(actionName)
      const approved = await requestActionConfirmation({
        action: actionName,
        label,
        target: summaryTarget,
        summary: formatConfirmationSummary(actionName, label, summaryTarget),
        source,
        permissionKey: ACTION_PERMISSIONS[actionName] ?? null,
      })
      if (!approved) {
        logAttempt(actionName, summaryTarget, source, 'rejected', CANCELLED_MESSAGE, 'user-cancelled')
        return CANCELLED_MESSAGE
      }
    }
  }

  switch (actionName) {
    case 'open_app':
    case 'close_app': {
      const local = await performAppAction(
        { name: actionName, args },
        source,
        { logUnknown: true, alreadyGated: true }
      )
      return local.text
    }

    case 'focus_window': {
      const focusTarget = String(args.name ?? args.title ?? args.app ?? '').trim()
      if (!focusTarget) {
        const text = 'Tell me which open window to bring to the front.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      const res = await senti?.focusWindow?.(focusTarget)
      if (res?.ok) {
        const resolvedLabel = res.label ?? focusTarget
        const text = `Switched to ${resolvedLabel}.`
        logAttempt(actionName, resolvedLabel, source, 'executed', text)
        return text
      }
      if (res?.error === 'denied' || res?.error === 'empty') {
        const text =
          res.error === 'denied'
            ? `I'm not allowed to focus "${focusTarget}" — invalid window target.`
            : 'Tell me which open window to bring to the front.'
        logAttempt(
          actionName,
          focusTarget,
          source,
          'rejected',
          text,
          res.error === 'denied' ? 'blocked-target' : 'invalid-args'
        )
        return text
      }
      if (res?.error === 'not-running') {
        const text = `I couldn't find an open window matching "${focusTarget}".`
        logAttempt(actionName, focusTarget, source, 'failed', text)
        return text
      }
      const text = `I couldn't bring ${focusTarget} to the foreground.`
      logAttempt(actionName, focusTarget, source, 'failed', text)
      return text
    }

    case 'close_current': {
      const res = await senti?.closeCurrentApp?.()
      if (res?.ok) {
        const text = `Closed ${res.label}.`
        logAttempt(actionName, res.label, source, 'executed', text)
        return text
      }
      const text =
        res?.error === 'nothing'
          ? 'Nothing was in focus to close.'
          : "I couldn't close the active app just now."
      logAttempt(actionName, '', source, 'failed', text)
      return text
    }

    case 'show_desktop': {
      const ok = await senti?.showDesktop?.()
      const text = ok
        ? 'Minimised everything — back to your desktop.'
        : "I couldn't minimise your windows just now."
      logAttempt(actionName, 'Desktop', source, ok ? 'executed' : 'failed', text)
      return text
    }

    case 'clean_temp': {
      const res = useSettingsStore.getState().showWork
        ? await senti?.cleanTempVisible?.()
        : await senti?.cleanTemp?.()
      if (!res) {
        const text = "I couldn't clean up just now."
        logAttempt(actionName, 'Temp folders', source, 'failed', text)
        return text
      }
      if (res.files === 0) {
        const text = 'Nothing to clean — your temp folders are already clear.'
        logAttempt(actionName, 'Temp folders', source, 'executed', text)
        return text
      }
      const watched = 'shown' in res && res.shown
      const text = `${watched ? 'There you go.' : 'Done.'} I freed ${
        res.freedMB === 0 ? 'under a megabyte' : res.freedMB + ' megabytes'
      } by deleting ${res.files} temporary files.`
      logAttempt(actionName, `${res.files} files`, source, 'executed', text)
      return text
    }

    case 'open_folder': {
      const bridgeTarget = buildFileBridgeTarget(args, true)
      const displayTarget = summaryTarget || (typeof bridgeTarget === 'string' ? bridgeTarget : 'folder')
      const res = await senti?.openFolder?.(bridgeTarget)
      if (res?.ok) {
        const resolvedLabel = res.label ?? displayTarget
        const text = `Opening ${resolvedLabel}.`
        logAttempt(actionName, resolvedLabel, source, 'executed', text)
        return text
      }
      if (res?.error === 'path-traversal') {
        const text = "I'm not allowed to open paths outside your allowed user folders."
        logAttempt(actionName, displayTarget, source, 'rejected', text, 'path-traversal')
        return text
      }
      if (res?.error === 'denied-root' || res?.error === 'unknown') {
        const text = `I'm not allowed to open "${displayTarget}" — only Desktop, Documents, Downloads, Pictures, Videos, and Music are allowed.`
        logAttempt(actionName, displayTarget, source, 'rejected', text, 'denied-root')
        return text
      }
      if (res?.error === 'empty') {
        const text = 'Tell me which folder to open.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      const text = `I couldn't open ${displayTarget}.`
      logAttempt(actionName, displayTarget, source, 'failed', text)
      return text
    }

    case 'open_file': {
      const bridgeTarget = buildFileBridgeTarget(args, false)
      const queryLabel = summaryTarget || (typeof bridgeTarget === 'string' ? bridgeTarget : 'file')
      const res = await senti?.openFile?.(bridgeTarget)
      if (res?.ok) {
        const more = res.count && res.count > 1 ? ` I found ${res.count}; say "next" for another.` : ''
        const text = `Opening ${res.label}.${more}`
        logAttempt(actionName, res.label ?? queryLabel, source, 'executed', text)
        return text
      }
      if (res?.error === 'path-traversal') {
        const text = "I'm not allowed to open files outside your allowed user folders."
        logAttempt(actionName, queryLabel, source, 'rejected', text, 'path-traversal')
        return text
      }
      if (res?.error === 'denied-root') {
        const text = "I'm not allowed to open files outside Desktop, Documents, Downloads, Pictures, Videos, and Music."
        logAttempt(actionName, queryLabel, source, 'rejected', text, 'denied-root')
        return text
      }
      if (res?.error === 'blocked-type') {
        const text = "I'm not allowed to execute scripts or programs through file open."
        logAttempt(actionName, queryLabel, source, 'rejected', text, 'blocked-type')
        return text
      }
      if (res?.error === 'empty') {
        const text = 'Tell me which file to open.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      if (res?.error === 'not-found') {
        const text = `I couldn't find a file matching "${queryLabel}" in your folders.`
        logAttempt(actionName, queryLabel, source, 'failed', text)
        return text
      }
      const text = "I couldn't open that file."
      logAttempt(actionName, queryLabel, source, 'failed', text)
      return text
    }

    case 'reveal_in_explorer': {
      const bridgeTarget = buildFileBridgeTarget(args, false)
      const itemLabel = summaryTarget || (typeof bridgeTarget === 'string' ? bridgeTarget : 'item')
      const res = await senti?.revealInExplorer?.(bridgeTarget)
      if (res?.ok) {
        const resolvedLabel = res.label ?? itemLabel
        const text = `Showing ${resolvedLabel} in File Explorer.`
        logAttempt(actionName, resolvedLabel, source, 'executed', text)
        return text
      }
      if (res?.error === 'path-traversal') {
        const text = "I'm not allowed to reveal paths outside your allowed user folders."
        logAttempt(actionName, itemLabel, source, 'rejected', text, 'path-traversal')
        return text
      }
      if (res?.error === 'denied-root') {
        const text = "I'm not allowed to reveal items outside Desktop, Documents, Downloads, Pictures, Videos, and Music."
        logAttempt(actionName, itemLabel, source, 'rejected', text, 'denied-root')
        return text
      }
      if (res?.error === 'empty') {
        const text = 'Tell me which file or folder to show in File Explorer.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      if (res?.error === 'not-found') {
        const text = `I couldn't find "${itemLabel}" in your folders.`
        logAttempt(actionName, itemLabel, source, 'failed', text)
        return text
      }
      const text = "I couldn't reveal that in File Explorer."
      logAttempt(actionName, itemLabel, source, 'failed', text)
      return text
    }

    case 'screen_share': {
      const on = args.on !== false // default to starting
      if (on) {
        const ok = await startScreenShare()
        const text = ok
          ? 'Sharing your screen — you can watch it from your phone now.'
          : "I couldn't start screen sharing."
        logAttempt(actionName, 'Start', source, ok ? 'executed' : 'failed', text)
        return text
      }
      await stopScreenShare()
      const text = 'Stopped sharing your screen.'
      logAttempt(actionName, 'Stop', source, 'executed', text)
      return text
    }

    case 'take_screenshot': {
      const res = await senti?.screenshotSave?.()
      if (!res?.ok) {
        const text = "Hmm — I couldn't grab your screen just now."
        logAttempt(actionName, SCREENSHOTS_FOLDER_LABEL, source, 'failed', text)
        return text
      }
      // Where it went is said once; after that a short "got it" is enough.
      const text = screenshotSavedReply()
      logAttempt(actionName, SCREENSHOTS_FOLDER_LABEL, source, 'executed', text)
      return text
    }

    case 'look_at_screen': {
      const question = String(args.question ?? '').trim()
      const text = await lookAtScreen(question)
      logAttempt(actionName, question.slice(0, 80) || 'Screen', source, 'executed', 'Analysed current screen.')
      return text
    }

    case 'remember': {
      // Not a system action — just saving a fact. No permission gate; it only
      // ever writes to Senti's local memory file, nothing on the machine.
      const fact = String(args.fact ?? '').trim()
      if (!fact) return null
      await senti?.memoryAdd?.(fact)
      return null
    }

    case 'set_reminder': {
      // For phrasing the local fast path did not recognise. The model passes
      // the time as it was said and it is parsed here, by the same parser — a
      // time that does not parse is refused ("I didn't catch when"), never
      // scheduled. Like `remember`, it only writes to Sentinel's own file.
      const outcome = await scheduleFromModel(args)
      const target = [args.task, args.when].filter((v) => typeof v === 'string' && v.trim()).join(' — ').slice(0, 80)
      logAttempt(actionName, target || 'Reminder', source, outcome.ok ? 'executed' : 'failed', outcome.text)
      return outcome.text
    }

    case 'empty_recycle_bin': {
      const res = await senti?.emptyRecycleBin?.()
      if (!res) {
        const text = "I couldn't empty the Recycle Bin just now."
        logAttempt(actionName, 'Recycle Bin', source, 'failed', text)
        return text
      }
      if (res.files === 0) {
        const text = 'The Recycle Bin is already empty.'
        logAttempt(actionName, 'Recycle Bin', source, 'executed', text)
        return text
      }
      const text = `Done. I emptied the Recycle Bin — ${res.files} ${
        res.files === 1 ? 'item' : 'items'
      }${res.freedMB > 0 ? `, freeing ${res.freedMB} megabytes` : ''}.`
      logAttempt(actionName, `${res.files} items`, source, 'executed', text)
      return text
    }

    case 'power': {
      const mode = String(args.mode ?? '').toLowerCase()
      if (mode !== 'sleep' && mode !== 'restart' && mode !== 'reboot' && mode !== 'shutdown') {
        const text = "I'm not allowed to run an unrecognised power mode."
        logAttempt(actionName, mode, source, 'rejected', text, 'invalid-args')
        return text
      }
      const ok = await senti?.power?.(mode)
      if (!ok) {
        const text = "I couldn't do that just now."
        logAttempt(actionName, mode, source, 'failed', text)
        return text
      }
      const text =
        mode === 'sleep'
          ? 'Putting your PC to sleep.'
          : mode === 'restart' || mode === 'reboot'
          ? 'Restarting your PC now.'
          : 'Shutting your PC down now. Heads up — I can’t turn it back on remotely.'
      logAttempt(actionName, mode, source, 'executed', text)
      return text
    }

    case 'lock_workstation': {
      const ok = await senti?.lockWorkstation?.()
      const text = ok ? 'Locking your PC.' : "I couldn't lock it."
      logAttempt(actionName, 'Workstation', source, ok ? 'executed' : 'failed', text)
      return text
    }

    case 'set_volume': {
      const dir = args.direction
      const d = dir === 'up' || dir === 'down' || dir === 'mute' ? dir : null
      if (!d) {
        const text = "I'm not allowed to set an unrecognised volume direction."
        logAttempt(actionName, String(dir ?? ''), source, 'rejected', text, 'invalid-args')
        return text
      }
      const ok = await senti?.volume?.(d)
      if (!ok) {
        const text = "I couldn't change the volume."
        logAttempt(actionName, d, source, 'failed', text)
        return text
      }
      const text = d === 'mute' ? 'Muted.' : d === 'up' ? 'Turning it up.' : 'Turning it down.'
      logAttempt(actionName, d, source, 'executed', text)
      return text
    }

    default:
      return null
  }
}
