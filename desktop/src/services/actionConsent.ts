import { requestActionConfirmation } from '../state/actionConfirmStore'
import { recordActionAttempt, type ActionAttemptStatus, type ActionRejectionReason, type DesktopActionSource } from '../state/actionLogStore'
import { useSettingsStore } from '../state/settingsStore'
import { ACTION_LABELS, ACTION_PERMISSIONS, DENIED_PHRASE, isActionAllowed, isKnownSafeAction } from './actionPermissions'

/**
 * Who asked: a voice turn, another device, a macro replaying recorded steps,
 * or the quick-command palette.
 */
export type ActionSource = 'voice' | 'remote' | 'macro' | 'quick'

const ENDED_TEXT: Record<ActionSource, string> = {
  remote: 'Remote access ended before this action could run.',
  macro: 'The macro was stopped before this step could run.',
  quick: 'The quick command was closed before this action could run.',
  voice: 'The voice request ended before this action could finish.',
}

export function actionDisplayLabel(action: string): string {
  if (Object.prototype.hasOwnProperty.call(ACTION_LABELS, action)) return ACTION_LABELS[action]
  return action ? `Blocked action (${action})` : 'Unknown action'
}

export function logAttempt(
  action: string, target: string, source: DesktopActionSource, status: ActionAttemptStatus, outcome: string,
  reason?: ActionRejectionReason,
): void {
  recordActionAttempt({ action, label: actionDisplayLabel(action), target, source, status, outcome, reason })
}

interface AuthorizationCheck {
  action: string
  source: ActionSource
  auditTarget?: string
  audit?: typeof logAttempt
  /** Bound to the requesting turn or remote polling generation. */
  signal?: AbortSignal
}

interface ConsentRequest extends AuthorizationCheck {
  target?: string
  summary?: string
  /** A prompt may show private text; the durable log need not repeat it. */
  auditTarget?: string
  requireConfirmation?: boolean
}

/** Recheck synchronously after any awaits and immediately before dispatch. */
export function recheckActionAuthorization({
  action, source, auditTarget = '', audit = logAttempt, signal,
}: AuthorizationCheck): string | null {
  if (signal?.aborted) {
    const text = ENDED_TEXT[source]
    audit(action, auditTarget, source, 'rejected', text, source === 'remote' ? 'remote-restricted' : 'user-cancelled')
    return text
  }
  if (isActionAllowed(action, useSettingsStore.getState().permissions)) return null
  const known = isKnownSafeAction(action)
  const what = known ? DENIED_PHRASE[action] ?? 'do that' : 'do that'
  const text = `I'm not allowed to ${what}. You can turn that on in Settings.`
  audit(action, auditTarget, source, 'rejected', text, known ? 'permission-denied' : 'not-allowlisted')
  return text
}

/**
 * Authorize only this attempt, never subsequent requests. A non-null result
 * means the attempt was blocked and logged; callers must not touch the bridge.
 * A null permission key is not an exemption from per-action confirmation.
 */
export async function authorizeAction({
  action, source, target = '', summary, auditTarget = target, requireConfirmation = false, audit = logAttempt, signal,
}: ConsentRequest): Promise<string | null> {
  const reject = (text: string, reason: ActionRejectionReason): string => {
    audit(action, auditTarget, source, 'rejected', text, reason)
    return text
  }
  const checkPermission = () => recheckActionAuthorization({ action, source, auditTarget, audit, signal })
  const blocked = checkPermission()
  if (blocked) return blocked

  if (requireConfirmation || useSettingsStore.getState().confirmActions) {
    const label = actionDisplayLabel(action)
    const permissionKey = ACTION_PERMISSIONS[action]
    let revoked = false
    const unsubscribe = useSettingsStore.subscribe(state => {
      if (permissionKey !== null && state.permissions[permissionKey] !== true) revoked = true
    })
    try {
      const approved = await requestActionConfirmation({
        action, label, target, summary: summary ?? (target ? `${label}: ${target}` : label), source, permissionKey,
      }, signal)
      if (signal?.aborted) return checkPermission()
      if (!approved) return reject('Cancelled — I did not run that action.', 'user-cancelled')
      // Re-enabling a permission is not approval for an older pending request.
      return checkPermission() ?? (revoked
        ? reject('Permission changed while this was pending. Please ask again.', 'permission-denied')
        : null)
    } finally {
      unsubscribe()
    }
  }

  try {
    void window.senti?.hudShow?.()
  } catch {
    // Outside Electron.
  }
  return null
}
