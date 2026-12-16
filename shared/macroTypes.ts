import { COMMAND_ACTIONS, validateCommand, type CommandAction, type CommandArgs } from './validation'

/**
 * Macros — an ordered list of desktop actions you record once and replay with
 * one voice or button trigger ("run my morning setup").
 *
 * This module is the shape of a macro and nothing else: no storage, no
 * execution, no framework. Every step is one of five kinds, and every kind
 * that touches the PC is a request for an action that already exists in the
 * sandboxed action layer — a macro never introduces a new way to run things.
 * `run_command` is restricted to the same allowlist the phone / remote queue
 * uses (`COMMAND_ACTIONS`), so there is deliberately no step that installs
 * software, deletes arbitrary files or opens a shell.
 */

export const MACRO_STEP_TYPES = ['open_app', 'type_text', 'run_command', 'wait', 'take_screenshot'] as const
export type MacroStepType = (typeof MACRO_STEP_TYPES)[number]

export type MacroStep =
  /** Open an allowlisted application by its friendly name. */
  | { type: 'open_app'; app: string }
  /** Type text into whatever window is focused. One injector write, never backspaced. */
  | { type: 'type_text'; text: string }
  /** Run one of the existing allowlisted desktop commands with validated arguments. */
  | { type: 'run_command'; action: CommandAction; args: CommandArgs }
  /** Pause before the next step. Touches nothing. */
  | { type: 'wait'; ms: number }
  /** Save a screenshot to the screenshots folder. */
  | { type: 'take_screenshot' }

export type MacroRunStatus = 'completed' | 'cancelled' | 'failed' | 'denied'

/** What happened the last time this macro ran, so Settings can show it. */
export interface MacroLastRun {
  at: number
  status: MacroRunStatus
  /** Index of the step that stopped it, or the step count when it completed. */
  stepIndex: number
}

export interface Macro {
  id: string
  name: string
  steps: MacroStep[]
  createdAt: number
  /** Hash of the steps the user explicitly approved running. Null until the first run is approved. */
  approvedStepsHash: string | null
  runCount: number
  lastRun: MacroLastRun | null
}

/** Bounds for everything a stored macro may contain. */
export const MACRO_LIMITS = {
  macros: 50,
  steps: 40,
  name: 60,
  text: 500,
  app: 80,
  waitMsMin: 100,
  waitMsMax: 60_000,
} as const

const NAME_MAX = MACRO_LIMITS.name

/** A macro name reduced for matching: lowercase, letters and digits only. */
export function normalizeMacroName(raw: unknown): string {
  return typeof raw === 'string' ? raw.toLowerCase().replace(/[^a-z0-9]/g, '') : ''
}

/** Control characters are never typed. A newline is the one exception: it means Enter. */
export function isValidTypeText(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (!text || text.length > MACRO_LIMITS.text) return false
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u0009\u000B-\u001F\u007F]/.test(text)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Validate and normalise one step. Anything unknown, malformed or out of
 * range returns null: a macro file edited by hand must not be able to smuggle
 * in an action the rest of the system would refuse.
 */
export function normalizeMacroStep(raw: unknown): MacroStep | null {
  if (!isPlainObject(raw)) return null
  switch (raw.type) {
    case 'open_app': {
      if (typeof raw.app !== 'string') return null
      const app = raw.app.trim()
      if (!app || app.length > MACRO_LIMITS.app) return null
      // Same rule as the app resolver: friendly names only, never a path or URL.
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001F\u007F]/.test(app) || /[\\/:;|&`$<>'"%{}()]/.test(app)) return null
      return { type: 'open_app', app }
    }
    case 'type_text': {
      if (!isValidTypeText(raw.text)) return null
      return { type: 'type_text', text: raw.text.trim() }
    }
    case 'run_command': {
      const command = validateCommand(raw.action, raw.args)
      if (!command) return null
      return { type: 'run_command', action: command.action, args: command.args }
    }
    case 'wait': {
      if (typeof raw.ms !== 'number' || !Number.isInteger(raw.ms)) return null
      if (raw.ms < MACRO_LIMITS.waitMsMin || raw.ms > MACRO_LIMITS.waitMsMax) return null
      return { type: 'wait', ms: raw.ms }
    }
    case 'take_screenshot':
      return { type: 'take_screenshot' }
    default:
      return null
  }
}

export function normalizeMacroSteps(raw: unknown): MacroStep[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MACRO_LIMITS.steps) return null
  const steps: MacroStep[] = []
  for (const item of raw) {
    const step = normalizeMacroStep(item)
    if (!step) return null
    steps.push(step)
  }
  return steps
}

/** What the editor sends when a macro is created or changed. */
export interface MacroInput {
  id?: string
  name: string
  steps: MacroStep[]
}

export type MacroSaveError = 'invalid' | 'limit' | 'duplicate-name' | 'storage' | 'denied'
export type MacroSaveResult = { ok: true; macro: Macro } | { ok: false; error: MacroSaveError }

/** A whole macro as received over the bridge, validated field by field. */
export function normalizeMacroInput(raw: unknown): MacroInput | null {
  if (!isPlainObject(raw)) return null
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !raw.id)) return null
  const name = normalizeMacroNameInput(raw.name)
  const steps = normalizeMacroSteps(raw.steps)
  if (!name || !steps) return null
  return { ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}), name, steps }
}

export function normalizeMacroNameInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.trim().replace(/\s+/g, ' ')
  if (!name || name.length > NAME_MAX) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(name)) return null
  return name
}

/** True when `raw` is a macro as this module writes it — used to read the file back. */
export function isMacro(raw: unknown): raw is Macro {
  if (!isPlainObject(raw)) return false
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return false
  if (normalizeMacroNameInput(raw.name) === null) return false
  if (normalizeMacroSteps(raw.steps) === null) return false
  if (raw.approvedStepsHash !== null && typeof raw.approvedStepsHash !== 'string') return false
  if (typeof raw.runCount !== 'number' || raw.runCount < 0) return false
  if (raw.lastRun !== null) {
    const last = raw.lastRun
    if (!isPlainObject(last) || typeof last.at !== 'number' || typeof last.stepIndex !== 'number') return false
    if (last.status !== 'completed' && last.status !== 'cancelled' && last.status !== 'failed' && last.status !== 'denied') return false
  }
  return true
}

// --- Steps hash ------------------------------------------------------------
//
// The approval of a macro is bound to its exact step list. The hash answers one
// question: "is this the list the user approved?" It is not a secret or a
// signature — the file is the user's own — so a few independent FNV-1a passes
// over the canonical JSON are enough to tell any edit, reorder or swap apart.

function fnv1a(text: string, offset: number): string {
  let h = offset >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** Canonical text of a step list: key order fixed, whitespace stripped, nothing else. */
export function canonicalSteps(steps: readonly MacroStep[]): string {
  return JSON.stringify(steps.map(step => {
    switch (step.type) {
      case 'open_app': return { type: step.type, app: step.app }
      case 'type_text': return { type: step.type, text: step.text }
      case 'run_command': return { type: step.type, action: step.action, args: Object.keys(step.args).sort().map(k => [k, step.args[k]]) }
      case 'wait': return { type: step.type, ms: step.ms }
      case 'take_screenshot': return { type: step.type }
    }
  }))
}

export function macroStepsHash(steps: readonly MacroStep[]): string {
  const text = canonicalSteps(steps)
  return [0x811c9dc5, 0x9e3779b9, 0x7f4a7c15, 0x94d049bb].map(offset => fnv1a(text, offset)).join('')
}

// --- Plain-language descriptions -------------------------------------------

export const MACRO_STEP_TYPE_LABELS: Record<MacroStepType, string> = {
  open_app: 'Open app',
  type_text: 'Type text',
  run_command: 'Run command',
  wait: 'Wait',
  take_screenshot: 'Take screenshot',
}

/** How long a step is, in whole seconds: "1 second", "2.5 seconds". */
export function describeWait(ms: number): string {
  const seconds = Math.round(ms / 100) / 10
  return `${seconds} second${seconds === 1 ? '' : 's'}`
}

/**
 * One line per step for the confirmation prompt, the editor and the result.
 * Typed text is described by LENGTH only — a prompt, a log line or a spoken
 * reply must never repeat what may be a password.
 */
export function describeMacroStep(step: MacroStep, actionLabels: Readonly<Record<string, string>> = {}): string {
  switch (step.type) {
    case 'open_app': return `Open ${step.app}`
    case 'type_text': return `Type ${step.text.length} character${step.text.length === 1 ? '' : 's'}`
    case 'run_command': {
      const label = actionLabels[step.action] ?? step.action.replace(/_/g, ' ')
      const detail = typeof step.args.name === 'string' ? step.args.name
        : typeof step.args.mode === 'string' ? step.args.mode
        : typeof step.args.direction === 'string' ? step.args.direction
        : ''
      return detail ? `${label} (${detail})` : label
    }
    case 'wait': return `Wait ${describeWait(step.ms)}`
    case 'take_screenshot': return 'Take a screenshot'
  }
}

/** Every command a `run_command` step may use — the shared allowlist, nothing local to macros. */
export const MACRO_COMMAND_ACTIONS: readonly CommandAction[] = COMMAND_ACTIONS
