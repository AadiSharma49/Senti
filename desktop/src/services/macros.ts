import type { ActionAttemptStatus } from '../state/actionLogStore'
import { authorizeAction } from './actionConsent'
import { runActionWithStatus } from './actions'
import { ACTION_LABELS, isSensitiveAction } from './actionPermissions'
import { validateCommand } from '../../../shared/validation'
import {
  describeMacroStep,
  macroStepsHash,
  type Macro,
  type MacroRunStatus,
  type MacroStep,
} from '../../../shared/macroTypes'

/**
 * The macro runner: replays a stored macro one step at a time.
 *
 * Two rules shape everything here.
 *
 * 1. Every step goes through the normal action layer (`runAction`), with the
 *    same permission switches, the same optional per-step confirmation and the
 *    same action log as a voice request. A macro is a sequence of requests,
 *    never a privileged path around them. The only step that touches nothing
 *    is a wait.
 *
 * 2. A macro stops at the first step that did not execute, and says which
 *    one. Nothing after it runs. A cancelled run ends the same way: the
 *    current step is aborted through its own signal (an action checks it
 *    before it touches the PC), and the steps after it are never started.
 *
 * On top of that, the run as a whole asks first — before the first run of a
 * new macro, again whenever its steps have been edited or reordered, and every
 * time a step is one the confirmation system classes as sensitive. Approval
 * is bound to the exact step list through a hash the main process keeps.
 */

export interface MacroProgress {
  macroId: string
  name: string
  /** Zero-based index of the step running now. */
  stepIndex: number
  stepLabel: string
  total: number
  /** A type step is waiting for the user to click the window to type into. */
  waitingForWindow: boolean
}

export interface MacroRunResult {
  status: MacroRunStatus
  /** Index of the step that ended the run, or the number of steps when completed. */
  stepIndex: number
  text: string
}

export type MacroApprovalReason = 'first-run' | 'changed' | 'sensitive'

export interface MacroRunnerDeps {
  /** Execute one action step. `onWait` is called when a type step is waiting for the target window. */
  runStep: (step: Exclude<MacroStep, { type: 'wait' }>, signal: AbortSignal, onWait: () => void) => Promise<{ status: ActionAttemptStatus; text: string | null }>
  /** The macro-level confirmation. A non-null result is the refusal to show; nothing runs. */
  authorize: (macro: Macro, reason: MacroApprovalReason | null, signal: AbortSignal) => Promise<string | null>
  /** Remember that this exact step list was approved. */
  approve: (id: string, stepsHash: string) => Promise<unknown>
  recordRun: (id: string, run: { status: MacroRunStatus; stepIndex: number }) => Promise<unknown>
  report: (progress: MacroProgress | null) => void
  /** A wait step: resolve false when it was cut short by `signal`. */
  sleep: (ms: number, signal: AbortSignal) => Promise<boolean>
}

export function isSensitiveStep(step: MacroStep): boolean {
  switch (step.type) {
    case 'type_text': return isSensitiveAction('type_text')
    case 'run_command': return isSensitiveAction(step.action)
    case 'open_app':
    case 'wait':
    case 'take_screenshot':
      return false
  }
}

/**
 * Phrases that stop a running macro. Matched as the WHOLE utterance, so "stop
 * at the shop", said to someone in the room, never cancels anything.
 */
const MACRO_CANCEL_PHRASES: ReadonlySet<string> = new Set([
  'stop', 'cancel', 'abort', 'halt',
  'stop it', 'cancel it', 'stop that', 'cancel that', 'quit it',
  'stop the macro', 'cancel the macro', 'stop macro', 'cancel macro',
  'stop running', 'stop running it', 'stop the routine', 'cancel the routine',
  'never mind', 'nevermind', 'forget it',
])

export function isMacroCancelPhrase(raw: string): boolean {
  const norm = raw.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
  if (!norm) return false
  const unaddressed = norm.replace(/^(?:(?:hey|hi|hello|ok|okay) )?(?:senti|sentinel|buddy|mate) /, '')
  return MACRO_CANCEL_PHRASES.has(norm) || MACRO_CANCEL_PHRASES.has(unaddressed)
}

/** Why this run must be confirmed, or null when the stored approval still covers it. */
export function macroApprovalReason(macro: Macro): MacroApprovalReason | null {
  if (macro.approvedStepsHash !== macroStepsHash(macro.steps)) {
    return macro.approvedStepsHash === null ? 'first-run' : 'changed'
  }
  return macro.steps.some(isSensitiveStep) ? 'sensitive' : null
}

/** The one line the confirmation prompt shows. Typed text appears only as a count. */
export function macroConfirmationSummary(macro: Macro, reason: MacroApprovalReason): string {
  const steps = macro.steps.map(step => describeMacroStep(step, ACTION_LABELS)).join('; ')
  const why = reason === 'first-run'
    ? 'First run of this macro.'
    : reason === 'changed'
    ? 'Its steps changed since you last approved it.'
    : 'It includes a step that always asks first.'
  return `${why} ${macro.steps.length} step${macro.steps.length === 1 ? '' : 's'}: ${steps}. Each step still follows your permission switches.`
}

/** The real gate: the shared consent layer, with `run_macro` as the action. */
export async function authorizeMacroRun(macro: Macro, reason: MacroApprovalReason | null, signal: AbortSignal): Promise<string | null> {
  return authorizeAction({
    action: 'run_macro',
    source: 'macro',
    target: macro.name,
    summary: reason ? macroConfirmationSummary(macro, reason) : `Run "${macro.name}" (${macro.steps.length} steps).`,
    auditTarget: macro.name,
    requireConfirmation: reason !== null,
    signal,
  })
}

/** Resolve after `ms`, or immediately with false once `signal` aborts. Nothing is left running either way. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(false)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      resolve(ok)
    }
    const cancel = () => done(false)
    const timer = setTimeout(() => done(true), ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

/**
 * Run one action step through the normal action layer. A `run_command` step is
 * validated here again with the same contract the remote queue uses, so a
 * hand-edited macro file cannot reach dispatch with arguments the allowlist
 * would refuse. (A wait is not an action; the runner itself sleeps for it.)
 */
export async function runMacroStep(
  step: Exclude<MacroStep, { type: 'wait' }>, signal: AbortSignal, onWait: () => void,
): Promise<{ status: ActionAttemptStatus; text: string | null }> {
  switch (step.type) {
    case 'open_app':
      return runActionWithStatus({ name: 'open_app', args: { name: step.app } }, 'macro', signal)
    case 'type_text':
      return runActionWithStatus({ name: 'type_text', args: { text: step.text } }, 'macro', signal, { onTypeTextWait: onWait })
    case 'take_screenshot':
      return runActionWithStatus({ name: 'take_screenshot', args: {} }, 'macro', signal)
    case 'run_command': {
      const command = validateCommand(step.action, step.args)
      if (!command) return { status: 'rejected', text: 'That step is not an allowed command, so it was not run.' }
      return runActionWithStatus({ name: command.action, args: { ...command.args } }, 'macro', signal)
    }
  }
}

function stepLabel(step: MacroStep): string {
  return describeMacroStep(step, ACTION_LABELS)
}

function resultText(macro: Macro, status: MacroRunStatus, stepIndex: number, stepText: string | null): string {
  const n = macro.steps.length
  if (status === 'completed') return `Done — "${macro.name}" finished all ${n} step${n === 1 ? '' : 's'}.`
  if (stepIndex >= n) return `"${macro.name}" stopped: ${stepText ?? 'nothing ran'}.`
  const where = `step ${stepIndex + 1} of ${n} (${stepLabel(macro.steps[stepIndex])})`
  if (status === 'cancelled') return `Stopped "${macro.name}" at ${where}. Nothing after it was run.`
  const why = stepText ? ` ${stepText}` : ''
  return `"${macro.name}" stopped at ${where}.${why}`
}

export interface MacroRunner {
  /** Run to completion. A second call while one is running is refused as `denied`. */
  run: (macro: Macro, signal?: AbortSignal) => Promise<MacroRunResult>
  /** Cancel the running macro, if any. Returns whether there was one. */
  cancel: () => boolean
  readonly running: boolean
}

export function createMacroRunner(deps: MacroRunnerDeps): MacroRunner {
  let active: AbortController | null = null

  const finish = async (macro: Macro, status: MacroRunStatus, stepIndex: number, text: string): Promise<MacroRunResult> => {
    deps.report(null)
    // Best effort: a bridge that is missing or fails must not turn a finished
    // run into an error — only the "last run" line in Settings depends on it.
    try { await deps.recordRun(macro.id, { status, stepIndex }) } catch { /* metadata only */ }
    return { status, stepIndex, text }
  }

  return {
    get running() { return active !== null },

    cancel: () => {
      const current = active
      if (!current) return false
      current.abort()
      return true
    },

    run: async (macro, signal) => {
      if (active) {
        return { status: 'denied', stepIndex: 0, text: 'A macro is already running — stop it first.' }
      }
      const controller = new AbortController()
      active = controller
      const linked = () => controller.abort()
      signal?.addEventListener('abort', linked, { once: true })
      if (signal?.aborted) controller.abort()
      const { signal: runSignal } = controller
      const steps = macro.steps

      try {
        const reason = macroApprovalReason(macro)
        const blocked = await deps.authorize(macro, reason, runSignal)
        if (blocked) return await finish(macro, 'denied', 0, `"${macro.name}" did not run. ${blocked}`)
        if (runSignal.aborted) return await finish(macro, 'cancelled', 0, resultText(macro, 'cancelled', 0, null))
        // Bound "approved" to this exact list right away, so a later run with
        // the same steps and nothing sensitive in it does not ask again.
        if (reason) { try { await deps.approve(macro.id, macroStepsHash(steps)) } catch { /* asks again next time */ } }

        for (let i = 0; i < steps.length; i++) {
          if (runSignal.aborted) return await finish(macro, 'cancelled', i, resultText(macro, 'cancelled', i, null))
          const step = steps[i]
          deps.report({
            macroId: macro.id, name: macro.name, stepIndex: i, stepLabel: stepLabel(step), total: steps.length, waitingForWindow: false,
          })
          const outcome = step.type === 'wait'
            ? { status: (await deps.sleep(step.ms, runSignal)) ? 'executed' as const : 'rejected' as const, text: null }
            : await deps.runStep(step, runSignal, () => deps.report({
              macroId: macro.id, name: macro.name, stepIndex: i, stepLabel: stepLabel(step), total: steps.length, waitingForWindow: true,
            }))
          if (outcome.status === 'executed') continue
          if (runSignal.aborted || outcome.status === 'rejected' && outcome.text === null) {
            return await finish(macro, 'cancelled', i, resultText(macro, 'cancelled', i, null))
          }
          const status: MacroRunStatus = outcome.status === 'rejected' ? 'denied' : 'failed'
          return await finish(macro, status, i, resultText(macro, status, i, outcome.text))
        }
        return await finish(macro, 'completed', steps.length, resultText(macro, 'completed', steps.length, null))
      } finally {
        signal?.removeEventListener('abort', linked)
        if (active === controller) active = null
      }
    },
  }
}

/** Wired to the real action layer; `report` is supplied by whoever shows progress. */
export const defaultMacroDeps: Omit<MacroRunnerDeps, 'report'> = {
  runStep: runMacroStep,
  authorize: authorizeMacroRun,
  approve: async (id, stepsHash) => window.senti?.macroApprove?.(id, stepsHash),
  recordRun: async (id, run) => window.senti?.macroRecordRun?.(id, run),
  sleep: abortableSleep,
}
