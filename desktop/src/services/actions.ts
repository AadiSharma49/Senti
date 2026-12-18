import { EDITOR_COMMANDS, editorArgs, isEditorAction } from '../../../shared/codeBridgeActions'
import { useSettingsStore } from '../state/settingsStore'
import { actionDisplayLabel, authorizeAction, logAttempt, recheckActionAuthorization, type ActionSource } from './actionConsent'
import { ACTION_PERMISSIONS, SERVICE_ACTION_PERMISSIONS } from './actionPermissions'
import { COMMAND_ACTIONS, validateCommand } from '../../../shared/validation'
import { isValidTypeText } from '../../../shared/macroTypes'
import type { ActionAttemptStatus } from '../state/actionLogStore'
import { startScreenShare, stopManualScreenShare } from './screenShare'
import { scheduleFromModel } from './reminders'
import { collectDailyBriefing } from './dailyBriefing'
import { collectRecentChangesSummary, hasRecentChangesBridge, normalizeRecentWindow } from './recentChanges'
import { searchStoredConversations } from './conversationSearch'
import { SCREENSHOTS_FOLDER_LABEL, screenshotSavedReply } from './screenshots'
import { lookAtScreen } from './vision'
import { documentReply, readDocumentForTurn } from './documentContext'

function authorize(name: string, source: ActionSource, target: string, privateTarget = false, audit?: typeof logAttempt, signal?: AbortSignal, requireConfirmation = false) {
  return authorizeAction({
    action: name, source, target, signal,
    summary: formatConfirmationSummary(name, actionDisplayLabel(name), target),
    auditTarget: privateTarget ? '' : target,
    ...(audit ? { audit } : {}),
    // Starting a share from another device exposes this PC's screen. The
    // remote click is not approval from the person at the target desktop.
    // A caller may also insist on a prompt (the quick-command palette does,
    // for every sensitive action), whatever "Ask before running" is set to.
    requireConfirmation: requireConfirmation || (source === 'remote' && name === 'screen_share' && target === 'start'),
  })
}

function summarizeActionTarget(actionName: string, args: Record<string, unknown>): string {
  if (actionName === 'open_app' || actionName === 'close_app') return String(args.name ?? '')
  if (actionName === 'focus_window') return String(args.name ?? args.title ?? args.app ?? '').trim()
  if (actionName === 'open_folder' || actionName === 'open_file' || actionName === 'reveal_in_explorer') {
    const folder = actionName === 'open_folder'
    const target = buildFileBridgeTarget(args, folder)
    if (typeof target === 'string') return target.trim()
    // Match the native resolver's precedence for structured targets.
    const explicit = folder ? target.path ?? target.name ?? target.query : [target.path, target.query, target.name].find(s => s?.trim())
    return [target.root?.trim(), explicit?.trim()].filter(Boolean).join('/')
  }
  if (isEditorAction(actionName)) return typeof args.path === 'string' ? args.path : ''
  if (actionName === 'power') return typeof args.mode === 'string' ? args.mode : ''
  if (actionName === 'set_volume') return typeof args.direction === 'string' ? args.direction : ''
  if (actionName === 'screen_share') return args.on === false ? 'stop' : 'start'
  if (actionName === 'look_at_screen' && typeof args.question === 'string') return args.question.slice(0, 80)
  if (actionName === 'recent_changes') {
    const win = normalizeRecentWindow(args.window)
    return win === 'today' ? 'Today' : win === 'yesterday' ? 'Yesterday' : 'This week'
  }
  if (actionName === 'daily_briefing') return 'Today'
  if (actionName === 'search_conversations' && typeof args.query === 'string') return args.query.trim().slice(0, 80)
  if (actionName === 'type_text') return `${String(args.text ?? '').trim().length} characters`
  return ''
}

function formatConfirmationSummary(actionName: string, label: string, target: string): string {
  if (actionName === 'open_app') return `Open application "${target || 'app'}"`
  if (actionName === 'focus_window') return `Bring window "${target || 'window'}" to the foreground`
  if (actionName === 'close_app') return `Close running application "${target || 'app'}"`
  if (actionName === 'close_current') return `Request to close "${target || 'the foreground window'}"`
  if (actionName === 'open_folder') return `Open folder "${target || 'folder'}" in File Explorer`
  if (actionName === 'open_file') return `Open "${target || 'file'}" in its default application`
  if (actionName === 'reveal_in_explorer') return `Reveal "${target || 'item'}" in File Explorer`
  if (actionName === 'power') return `Run power command "${target || 'power'}" on this PC`
  if (actionName === 'lock_workstation') return 'Lock this PC'
  if (actionName === 'clean_temp') return 'Delete temporary files on this PC'
  if (actionName === 'empty_recycle_bin') return 'Permanently empty the Recycle Bin'
  if (actionName === 'recent_changes') return `Summarize recent memories and reminders (${(target || 'this week').toLowerCase()})`
  if (actionName === 'daily_briefing') return "Deliver today's daily briefing"
  if (actionName === 'search_conversations') return `Search past conversations for "${target || 'query'}"`
  // Typed text may be a password: the prompt counts the characters, nothing more.
  if (actionName === 'type_text') return `Type ${target || 'text'} into the window in front`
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

async function performAppAction(
  name: 'open_app' | 'close_app',
  target: string,
  source: ActionSource,
  logUnknown: boolean,
  audit = logAttempt,
): Promise<{ text: string; unknown: boolean }> {
  const senti = window.senti

  if (name === 'open_app') {
    const res = await senti?.openApp?.(target)
    if (res?.ok) {
      const resolvedLabel = res.label ?? target
      const text = res.focused
        ? `${resolvedLabel} was already open — switched to it.`
        : `Opening ${resolvedLabel}.`
      audit(name, resolvedLabel, source, 'executed', text)
      return { text, unknown: false }
    }
    if (res?.error === 'denied') {
      const text = `I'm not allowed to open "${target || 'that'}" — only allowlisted safe applications can be launched.`
      audit(name, target, source, 'rejected', text, 'blocked-target')
      return { text, unknown: false }
    }
    if (res?.error === 'unknown') {
      const text = `I don't know how to open ${target} yet.`
      if (logUnknown) {
        audit(name, target, source, 'rejected', text, 'not-allowlisted')
      }
      return { text, unknown: true }
    }
    const text = `I couldn't open ${target}.`
    audit(name, target, source, 'failed', text)
    return { text, unknown: false }
  }

  const res = await senti?.closeApp?.(target)
  if (res?.ok) {
    const resolvedLabel = res.label ?? target
    const text = `Closed ${resolvedLabel}.`
    audit(name, resolvedLabel, source, 'executed', text)
    return { text, unknown: false }
  }
  if (res?.error === 'denied') {
    const text = `I'm not allowed to close "${target || 'that'}".`
    audit(name, target, source, 'rejected', text, 'blocked-target')
    return { text, unknown: false }
  }
  if (res?.error === 'unknown') {
    const text = `I can't close ${target} yet.`
    if (logUnknown) {
      audit(name, target, source, 'failed', text)
    }
    return { text, unknown: true }
  }
  const text = `I couldn't close ${target}.`
  audit(name, target, source, 'failed', text)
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
  source: 'voice' | 'remote' = 'voice', signal?: AbortSignal,
): Promise<{ text: string; unknown: boolean } | null> {
  const target = String(action.args?.name ?? '')
  const blocked = await authorize(action.name, source, target, false, undefined, signal)
    ?? recheckActionAuthorization({ action: action.name, source, auditTarget: target, signal })
  if (blocked) return { text: blocked, unknown: false }
  try {
    return await performAppAction(action.name, target, source, false)
  } catch {
    const text = "I couldn't complete that desktop action."
    logAttempt(action.name, target, source, 'failed', text)
    return { text, unknown: false }
  }
}

/**
 * Carry out an action the model or remote command queue asked for.
 *
 * Three gates stand before any state-changing action runs:
 *  1. The explicit safe-action allowlist and user permission consent dial (`isActionAllowed`).
 *  2. Visible desktop surfacing + interactive confirmation when `confirmActions` is enabled.
 *  3. Scoped main-process allowlist and three-layer path containment (`desktopActions.ts`).
 *
 * Renderer dispatch records its execution or rejection in the recent desktop action log.
 */
type ActionRequest = { name: string; args: Record<string, unknown> }

export async function runAction(action: ActionRequest, source: ActionSource = 'voice', signal?: AbortSignal): Promise<string | null> {
  return (await runActionOutcome(action, source, signal)).text
}

export function runRemoteAction(action: ActionRequest, signal?: AbortSignal): Promise<{ status: ActionAttemptStatus; text: string | null }> {
  return runActionOutcome(action, 'remote', signal)
}

/** The same dispatch, also reporting how the action ended — what a macro step needs to decide whether to continue. */
export function runActionWithStatus(action: ActionRequest, source: ActionSource = 'voice', signal?: AbortSignal, hooks?: ActionHooks): Promise<{ status: ActionAttemptStatus; text: string | null }> {
  return runActionOutcome(action, source, signal, hooks)
}

/** Progress the caller may want to show while one action is in flight. */
export interface ActionHooks {
  /** A type-text step is waiting for the user to click the window to type into. */
  onTypeTextWait?: (attempt: number) => void
  /**
   * Ask before this action even when "Ask before running desktop actions" is
   * off. The permission check still comes first, and declining still runs
   * nothing. It can only add a prompt, never remove one.
   */
  requireConfirmation?: boolean
}

/**
 * How long to keep asking after Sentinel's own window turned out to have the
 * focus (it does right after a confirmation prompt was clicked): the user
 * needs a moment to click the window they meant. Checked before every write,
 * so cancelling during the wait types nothing at all.
 */
export const TYPE_TEXT_RETRY_MS = 500
export const TYPE_TEXT_ATTEMPTS = 10

export async function typeTextWithRetry(
  send: () => Promise<{ ok: boolean; error?: 'invalid' | 'own-window' | 'busy' | 'denied' }>,
  signal?: AbortSignal,
  options: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number) => void } = {},
): Promise<{ ok: boolean; error?: 'invalid' | 'own-window' | 'busy' | 'denied' | 'cancelled' }> {
  const attempts = options.attempts ?? TYPE_TEXT_ATTEMPTS
  const delayMs = options.delayMs ?? TYPE_TEXT_RETRY_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) return { ok: false, error: 'cancelled' }
    const res = await send()
    if (res.ok) return res
    if (res.error !== 'own-window' && res.error !== 'busy') return res
    if (attempt >= attempts) return res
    options.onRetry?.(attempt)
    await sleep(delayMs)
  }
}

async function runActionOutcome(action: ActionRequest, source: ActionSource, signal?: AbortSignal, hooks?: ActionHooks) {
  let status: ActionAttemptStatus = 'failed'
  const audit: typeof logAttempt = (name, target, origin, result, outcome, reason) => {
    status = result
    logAttempt(name, target, origin, result, outcome, reason)
  }
  const text = await dispatchAction(action, source, audit, signal, hooks)
  return { text, status }
}

async function dispatchAction(
  action: ActionRequest, source: ActionSource, logAttempt: typeof import('./actionConsent').logAttempt, signal?: AbortSignal, hooks?: ActionHooks,
): Promise<string | null> {
  const actionName = typeof action?.name === 'string' ? action.name : ''
  // Capture the same primitive arguments for the prompt and the operation.
  let args = action?.args && typeof action.args === 'object' && !Array.isArray(action.args) ? { ...action.args } : {}
  const remoteCmd = (COMMAND_ACTIONS as readonly string[]).includes(actionName)
  // Service-owned requests are authorized by their own service and never
  // dispatched as actions. The one exception is `type_text`: the macro runner
  // is such a service, and it dispatches that step under the `macro` source.
  const serviceOwned = Object.prototype.hasOwnProperty.call(SERVICE_ACTION_PERMISSIONS, actionName)
  if ((serviceOwned && !(source === 'macro' && actionName === 'type_text')) || (
    source === 'remote' && !remoteCmd && Object.prototype.hasOwnProperty.call(ACTION_PERMISSIONS, actionName)
  )) {
    const text = isEditorAction(actionName)
      ? "I'm not allowed to use the VS Code bridge from a remote command."
      : "I'm not allowed to run that private action from this request."
    logAttempt(actionName, '', source, 'rejected', text, 'remote-restricted')
    return text
  }
  if (source === 'remote' && remoteCmd) {
    const parsed = validateCommand(actionName, action?.args)
    if (!parsed) {
      const text = 'Invalid remote desktop request. Nothing was run.'
      logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
      return text
    }
    args = parsed.args
  }
  const summaryTarget = summarizeActionTarget(actionName, args)
  const privateTarget = actionName === 'look_at_screen' || actionName === 'remember' || actionName === 'type_text' || actionName === 'search_conversations'
  if (actionName === 'close_current') return closeForeground(source, logAttempt, signal, hooks?.requireConfirmation === true)
  // The local and model reminder paths both go through the same reminder gate.
  if (actionName === 'set_reminder') return (await scheduleFromModel(args, undefined, source, signal)).text
  // A document read owns its own per-file consent and audit entry, so it must
  // not also pass through the generic gate below and ask twice. The voice turn
  // normally intercepts this to answer FROM the file; this is the fallback.
  if (actionName === 'read_document') {
    const target = typeof args.path === 'string' && args.path.trim()
      ? args.path
      : typeof args.query === 'string' ? args.query : ''
    const use = await readDocumentForTurn({
      request: target ? `Read ${target}` : 'Read the document',
      via: 'voice',
      target: typeof args.root === 'string' && args.root.trim() ? { root: args.root, path: target } : target,
      chunk: typeof args.chunk === 'number' ? args.chunk : 1,
      signal,
      source,
    })
    return documentReply(use) ?? `I've read ${use.kind === 'prepared' ? use.context.name : 'the file'} — ask me about it.`
  }

  const validatedArgs = isEditorAction(actionName) ? editorArgs(actionName, action?.args) : null
  if (isEditorAction(actionName) && !validatedArgs) {
    const text = 'Invalid VS Code request. Nothing was sent to the editor.'
    logAttempt(actionName, summaryTarget, source, 'rejected', text, 'invalid-args')
    return text
  }
  const target = actionName === 'remember' && typeof args.fact === 'string' ? args.fact.trim().slice(0, 300) : summaryTarget
  const blocked = await authorize(actionName, source, target, privateTarget, logAttempt, signal, hooks?.requireConfirmation === true)
    ?? recheckActionAuthorization({ action: actionName, source, auditTarget: privateTarget ? '' : target, audit: logAttempt, signal })
  if (blocked) return blocked

  const senti = window.senti
  if (isEditorAction(actionName) && validatedArgs) {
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

  try {
    return await performAction(actionName, args, source, summaryTarget, logAttempt, signal, hooks)
  } catch {
    const text = "That didn't work just now."
    logAttempt(actionName, privateTarget ? '' : summaryTarget, source, 'failed', text)
    return text
  }
}

async function closeForeground(source: ActionSource, audit: typeof logAttempt, signal?: AbortSignal, requireConfirmation = false): Promise<string> {
  const name = 'close_current'
  const check = () => recheckActionAuthorization({ action: name, source, audit, signal })
  const notAllowed = check()
  if (notAllowed) return notAllowed
  let revoked = false
  const unsubscribe = useSettingsStore.subscribe(state => {
    if (!state.permissions.closeApps) revoked = true
  })
  const rejectRevoked = () => {
    const text = 'Permission to close windows changed. Please ask again.'
    audit(name, '', source, 'rejected', text, 'permission-denied')
    return text
  }
  try {
    const senti = window.senti
    const target = await senti?.prepareCloseCurrentApp?.()
    const beforePrompt = check()
    if (beforePrompt) return beforePrompt
    if (revoked) return rejectRevoked()
    if (!target) {
      const text = 'No eligible foreground window to close.'
      audit(name, '', source, 'failed', text)
      return text
    }
    const blocked = await authorize(name, source, target.label, true, audit, signal, requireConfirmation) ?? check()
    if (blocked) return blocked
    if (revoked) return rejectRevoked()
    const result = await senti?.closeCurrentApp?.(target.token)
    const text = result?.ok ? 'Close requested for the selected window.'
      : result?.error === 'stale' ? 'That window is no longer available. Please ask again.'
      : "I couldn't request that window to close."
    audit(name, '', source, result?.ok ? 'executed' : 'failed', text)
    return text
  } catch {
    const text = "I couldn't request that window to close."
    audit(name, '', source, 'failed', text)
    return text
  } finally {
    unsubscribe()
  }
}

async function performAction(
  actionName: string, args: Record<string, unknown>, source: ActionSource, summaryTarget: string,
  logAttempt: typeof import('./actionConsent').logAttempt, signal?: AbortSignal, hooks?: ActionHooks,
): Promise<string | null> {
  const senti = window.senti
  switch (actionName) {
    case 'open_app':
    case 'close_app': {
      const local = await performAppAction(actionName, String(args.name ?? ''), source, true, logAttempt)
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
        const ok = await startScreenShare(signal)
        if (!ok && signal?.aborted) {
          const text = 'The request ended before screen sharing could start.'
          logAttempt(actionName, 'Start', source, 'rejected', text, 'user-cancelled')
          return text
        }
        const text = ok
          ? 'Sharing your screen — you can watch it from your phone now.'
          : "I couldn't start screen sharing."
        logAttempt(actionName, 'Start', source, ok ? 'executed' : 'failed', text)
        return text
      }
      const closed = await stopManualScreenShare()
      const text = closed ? 'Stopped manual screen sharing.'
        : 'Stopped capture for the manual share, but the server did not confirm feed closure.'
      logAttempt(actionName, 'Stop', source, closed ? 'executed' : 'failed', text)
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

    case 'type_text': {
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (!isValidTypeText(text)) {
        const refused = 'That text is too long or empty, so nothing was typed.'
        logAttempt(actionName, '', source, 'rejected', refused, 'invalid-args')
        return refused
      }
      if (typeof senti?.typeText !== 'function') {
        const missing = 'Typing into other windows is not available in this build.'
        logAttempt(actionName, '', source, 'failed', missing)
        return missing
      }
      const res = await typeTextWithRetry(() => senti.typeText!(text), signal, { onRetry: hooks?.onTypeTextWait })
      if (res.ok) {
        // What was typed stays out of the log: it may be a password.
        const done = `Typed ${text.length} character${text.length === 1 ? '' : 's'}.`
        logAttempt(actionName, '', source, 'executed', done)
        return done
      }
      if (res.error === 'cancelled' || signal?.aborted) {
        const stopped = 'Stopped before anything more was typed.'
        logAttempt(actionName, '', source, 'rejected', stopped, 'user-cancelled')
        return stopped
      }
      const outcome = res.error === 'own-window'
        ? "Sentinel's own window is in front. Click the window to type into, then run it again."
        : res.error === 'invalid'
        ? 'That text could not be typed.'
        : "I couldn't type just now — the keyboard was busy."
      const reason = res.error === 'invalid' ? 'invalid-args' : undefined
      logAttempt(actionName, '', source, reason ? 'rejected' : 'failed', outcome, reason)
      return outcome
    }

    case 'look_at_screen': {
      const question = String(args.question ?? '').trim()
      const result = await lookAtScreen(question, signal)
      const reason = result.cancelled ? 'user-cancelled' : result.revoked ? 'permission-denied' : undefined
      logAttempt(actionName, 'Screen', source, reason ? 'rejected' : result.ok ? 'executed' : 'failed',
        result.ok ? 'Analysed current screen.' : result.text, reason)
      return result.text
    }

    case 'remember': {
      const fact = typeof args.fact === 'string' ? args.fact.trim().slice(0, 300) : ''
      if (!fact) {
        const text = 'There was no note to save.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      const saved = await senti?.memoryAdd?.(fact)
      logAttempt(actionName, '', source, saved ? 'executed' : 'failed', saved ? 'Saved a memory locally.' : 'Could not save a memory.')
      return saved ? null : "I couldn't save that memory."
    }

    case 'recent_changes': {
      if (!hasRecentChangesBridge()) {
        const text = "I can't read recent changes in this version of Sentinel."
        logAttempt(actionName, summaryTarget, source, 'failed', text)
        return text
      }
      try {
        const summary = await collectRecentChangesSummary({
          window: normalizeRecentWindow(args.window),
          fullList: args.full_list === true || args.fullList === true,
        })
        if (signal?.aborted) {
          const text = 'The request ended before recent changes were read.'
          logAttempt(actionName, summaryTarget, source, 'rejected', text, 'user-cancelled')
          return text
        }
        // Keep personal memory facts and reminder labels out of persisted audit logs.
        logAttempt(actionName, summaryTarget, source, 'executed', 'Summarized recent changes.')
        return summary.text
      } catch {
        const text = "I couldn't read your recent changes just now."
        logAttempt(actionName, summaryTarget, source, 'failed', text)
        return text
      }
    }

    case 'daily_briefing': {
      try {
        const summary = await collectDailyBriefing(() => !signal?.aborted, Date.now(), { onDemand: true })
        if (!summary || signal?.aborted) {
          const text = 'The request ended before your daily briefing was ready.'
          logAttempt(actionName, summaryTarget, source, 'rejected', text, 'user-cancelled')
          return text
        }
        // Keep personal reminder labels and memory facts out of persisted audit logs.
        logAttempt(actionName, summaryTarget, source, 'executed', 'Delivered daily briefing.')
        return summary.spoken
      } catch {
        const text = "I couldn't put together your daily briefing just now."
        logAttempt(actionName, summaryTarget, source, 'failed', text)
        return text
      }
    }

    case 'search_conversations': {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
      if (!query) {
        const text = 'Tell me what topic or keyword you want to find in your past conversations.'
        logAttempt(actionName, '', source, 'rejected', text, 'invalid-args')
        return text
      }
      try {
        const result = await searchStoredConversations(query, { limit, signal })
        if (signal?.aborted) {
          const text = 'The request ended before past conversations were searched.'
          logAttempt(actionName, '', source, 'rejected', text, 'user-cancelled')
          return text
        }
        // Keep personal query text and conversation snippets out of persisted audit logs.
        const auditOutcome =
          result.status === 'logging_disabled'
            ? 'Conversation history is disabled.'
            : `Searched past conversations (${result.hits.length} match${result.hits.length === 1 ? '' : 'es'}).`
        logAttempt(actionName, '', source, 'executed', auditOutcome)
        return result.spoken
      } catch {
        const text = "I couldn't search your past conversations just now."
        logAttempt(actionName, '', source, 'failed', text)
        return text
      }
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
