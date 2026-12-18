import { normalizeMacroNameInput, type Macro } from '../../../shared/macroTypes'
import { COMMAND_ACTIONS, validateCommand, type CommandAction, type CommandArgs } from '../../../shared/validation'
import { ACTION_LABELS, isKnownSafeAction, isSensitiveAction, SERVICE_ACTION_PERMISSIONS } from './actionPermissions'
import { normalizeTriggerKey } from './wakeParse'

/**
 * Custom voice & text trigger phrases (shortcuts) — pure shape, target
 * validation, storage serialization, and full-string trigger matching.
 *
 * Kept free of imports from `localCommands` and `wakeStore` so both the voice
 * fast-path and the Zustand store can read from here with zero circular
 * dependencies.
 */

export const CUSTOM_SHORTCUTS_KEY = 'senti:customShortcuts'

export const CUSTOM_SHORTCUT_LIMITS = {
  max: 50,
  phraseMin: 2,
  phraseMax: 80,
  queryMin: 2,
  queryMax: 120,
  argMax: 80,
} as const

/**
 * Existing actions a custom shortcut may target. Every entry is a verified
 * member of `ACTION_PERMISSIONS` handled by `actions.ts`, and none is a
 * service-owned internal action (`SERVICE_ACTION_PERMISSIONS`).
 */
export const SHORTCUT_ACTION_NAMES = [
  'daily_briefing',
  'recent_changes',
  'search_conversations',
  'take_screenshot',
  'lock_workstation',
  'show_desktop',
  'set_volume',
  'open_app',
  'focus_window',
  'close_app',
  'close_current',
  'open_folder',
  'open_file',
  'reveal_in_explorer',
  'clean_temp',
  'empty_recycle_bin',
  'screen_share',
  'power',
] as const

export type ShortcutActionName = (typeof SHORTCUT_ACTION_NAMES)[number]

export type ShortcutRecentWindow = 'today' | 'yesterday' | 'week'

export type ShortcutTarget =
  | {
      kind: 'action'
      action: ShortcutActionName
      args: Record<string, string | boolean>
    }
  | {
      kind: 'macro'
      macroId: string
      macroName: string
    }

export interface CustomShortcut {
  id: string
  /** Display phrase as entered (trimmed and single-spaced). */
  phrase: string
  target: ShortcutTarget
  createdAt: number
  updatedAt: number
}

export interface CustomShortcutInput {
  id?: string
  phrase: string
  target: ShortcutTarget
}

export interface TriggerCollision {
  kind: 'invalid' | 'built-in' | 'duplicate'
  reason: string
  /** Human-readable built-in capability when `kind === 'built-in'`. */
  builtInLabel?: string
  /** Conflicting shortcut ID when `kind === 'duplicate'`. */
  conflictingShortcutId?: string
}

export type CustomShortcutSaveError =
  | TriggerCollision
  | {
      kind: 'invalid-target' | 'limit'
      reason: string
    }

export type CustomShortcutSaveResult =
  | { ok: true; shortcut: CustomShortcut }
  | { ok: false; error: CustomShortcutSaveError }

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
}

/** Control-free display phrase with collapsed whitespace, or null when malformed. */
export function normalizeShortcutDisplayPhrase(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\s+/g, ' ')
  if (!trimmed || trimmed.length > CUSTOM_SHORTCUT_LIMITS.phraseMax) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null
  return trimmed
}

/**
 * Canonical comparison key for a shortcut phrase: lowercase alphanumeric tokens
 * separated by single spaces, stripping punctuation and apostrophes so
 * `"Good morning!"`, `"good morning"`, and `"Let's roll"` / `"lets roll"` match.
 */
export function normalizeShortcutPhrase(raw: string): string {
  return normalizeTriggerKey(raw)
}

/** Strip common polite lead-ins, lead fillers, and trailing Sentinel addresses for spoken matching. */
const SPOKEN_LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls)\s+)+/
const SPOKEN_POLITE_LEAD = /^(?:(?:can|could|would|will|shall) (?:you|ya|u) |i (?:want|need) (?:you )?to |just )(?:please )?/
const SPOKEN_TRAILING_ADDRESS = /(?:\s+(?:senti|sentinel|buddy|bro|mate|assistant))$/
const SPOKEN_TRAILING_POLITE = /(?:\s+(?:please|pls))$/

export function normalizeSpokenShortcutCandidate(raw: string): string {
  let text = normalizeShortcutPhrase(raw)
  if (!text) return ''
  text = text.replace(SPOKEN_LEAD_FILLERS, '')
  text = text.replace(SPOKEN_POLITE_LEAD, '')
  text = text.replace(SPOKEN_TRAILING_ADDRESS, '')
  text = text.replace(SPOKEN_TRAILING_POLITE, '')
  text = text.replace(SPOKEN_TRAILING_ADDRESS, '')
  return text.trim()
}

export function isShortcutActionName(raw: unknown): raw is ShortcutActionName {
  return (
    typeof raw === 'string' &&
    (SHORTCUT_ACTION_NAMES as readonly string[]).includes(raw) &&
    isKnownSafeAction(raw) &&
    !Object.prototype.hasOwnProperty.call(SERVICE_ACTION_PERMISSIONS, raw)
  )
}

function isFriendlyAppName(raw: string): boolean {
  const app = raw.trim()
  if (!app || app.length > CUSTOM_SHORTCUT_LIMITS.argMax) return false
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001F\u007F]/.test(app) && !/[\\/:;|&`$<>'"%{}()]/.test(app)
}

/**
 * Validate and normalize a shortcut target against the shared command/action
 * allowlist. Malformed or out-of-allowlist targets return null.
 */
export function validateShortcutTarget(raw: unknown): ShortcutTarget | null {
  if (!isPlainObject(raw)) return null
  if (raw.kind === 'macro') {
    if (typeof raw.macroId !== 'string') return null
    const macroId = raw.macroId.trim()
    // eslint-disable-next-line no-control-regex
    if (!macroId || macroId.length > 128 || /[\u0000-\u001F\u007F]/.test(macroId)) return null
    const macroName = normalizeMacroNameInput(raw.macroName) ?? 'Macro'
    return { kind: 'macro', macroId, macroName }
  }

  if (raw.kind !== 'action' || !isShortcutActionName(raw.action)) return null
  const action = raw.action
  const rawArgs = isPlainObject(raw.args) ? raw.args : {}

  if ((COMMAND_ACTIONS as readonly string[]).includes(action)) {
    const parsed = validateCommand(action as CommandAction, rawArgs as CommandArgs)
    if (!parsed) return null
    if ((action === 'open_app' || action === 'close_app') && typeof parsed.args.name === 'string') {
      if (!isFriendlyAppName(parsed.args.name)) return null
    }
    return { kind: 'action', action, args: { ...parsed.args } }
  }

  switch (action) {
    case 'daily_briefing':
    case 'take_screenshot':
    case 'show_desktop':
    case 'close_current':
      return { kind: 'action', action, args: {} }

    case 'recent_changes': {
      const winRaw = rawArgs.window
      const window: ShortcutRecentWindow | null =
        winRaw === undefined || winRaw === 'today'
          ? 'today'
          : winRaw === 'yesterday'
            ? 'yesterday'
            : winRaw === 'week'
              ? 'week'
              : null
      if (!window) return null
      const args: Record<string, string | boolean> = { window }
      if (typeof rawArgs.full_list === 'boolean') args.full_list = rawArgs.full_list
      return { kind: 'action', action, args }
    }

    case 'search_conversations': {
      if (typeof rawArgs.query !== 'string') return null
      const query = rawArgs.query.trim().replace(/\s+/g, ' ')
      if (
        query.length < CUSTOM_SHORTCUT_LIMITS.queryMin ||
        query.length > CUSTOM_SHORTCUT_LIMITS.queryMax ||
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001F\u007F]/.test(query)
      ) {
        return null
      }
      return { kind: 'action', action, args: { query } }
    }

    default:
      return null
  }
}

export function isCustomShortcut(raw: unknown): raw is CustomShortcut {
  if (!isPlainObject(raw)) return false
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 128) return false
  const phrase = normalizeShortcutDisplayPhrase(raw.phrase)
  if (!phrase || normalizeShortcutPhrase(phrase).length < CUSTOM_SHORTCUT_LIMITS.phraseMin) return false
  if (validateShortcutTarget(raw.target) === null) return false
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return false
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return false
  return true
}

export function loadCustomShortcutsFromStorage(): CustomShortcut[] {
  try {
    if (typeof localStorage === 'undefined') return []
    const parsed: unknown = JSON.parse(localStorage.getItem(CUSTOM_SHORTCUTS_KEY) ?? 'null')
    if (!Array.isArray(parsed)) return []
    const seenIds = new Set<string>()
    const seenKeys = new Set<string>()
    const valid: CustomShortcut[] = []
    for (const entry of parsed) {
      if (!isCustomShortcut(entry)) continue
      const phrase = normalizeShortcutDisplayPhrase(entry.phrase)
      const target = validateShortcutTarget(entry.target)
      if (!phrase || !target) continue
      const key = normalizeShortcutPhrase(phrase)
      if (seenIds.has(entry.id) || seenKeys.has(key)) continue
      seenIds.add(entry.id)
      seenKeys.add(key)
      valid.push({
        id: entry.id,
        phrase,
        target,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      })
      if (valid.length >= CUSTOM_SHORTCUT_LIMITS.max) break
    }
    return valid
  } catch {
    return []
  }
}

export function persistCustomShortcutsToStorage(shortcuts: readonly CustomShortcut[]): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(CUSTOM_SHORTCUTS_KEY, JSON.stringify(shortcuts))
  } catch {
    // Kept in memory for the current session.
  }
}

/**
 * Full-string match of a spoken or typed input against configured custom
 * shortcuts. Checks the exact normalized phrase first (preserving custom
 * phrases that begin with words like "so" or "right"), then the polite/filler-
 * stripped command phrase ("please good morning", "can you lock it down").
 */
export function matchCustomShortcut(
  raw: string,
  shortcuts: readonly CustomShortcut[],
): CustomShortcut | null {
  if (!shortcuts.length) return null
  const exactKey = normalizeShortcutPhrase(raw)
  if (!exactKey) return null
  const withoutPlease = exactKey.replace(/ (?:please|pls)$/, '').trim()
  const spokenKey = normalizeSpokenShortcutCandidate(raw)

  for (const shortcut of shortcuts) {
    const targetKey = normalizeShortcutPhrase(shortcut.phrase)
    if (!targetKey) continue
    if (exactKey === targetKey || withoutPlease === targetKey) return shortcut
  }

  if (spokenKey && spokenKey !== exactKey) {
    for (const shortcut of shortcuts) {
      const targetKey = normalizeShortcutPhrase(shortcut.phrase)
      if (targetKey && spokenKey === targetKey) return shortcut
    }
  }

  return null
}

/** Human-readable description of a shortcut's target for Settings and Quick Commands. */
export function describeShortcutTarget(
  target: ShortcutTarget,
  macros?: readonly Pick<Macro, 'id' | 'name' | 'steps'>[],
): {
  label: string
  missingMacro: boolean
  sensitive: boolean
} {
  if (target.kind === 'macro') {
    const found = macros?.find((m) => m.id === target.macroId)
    const displayName = found?.name ?? target.macroName
    const missingMacro = Array.isArray(macros) && !found
    const sensitive = !!found?.steps.some((step) =>
      step.type === 'type_text'
        ? isSensitiveAction('type_text')
        : step.type === 'run_command'
          ? isSensitiveAction(step.action)
          : false,
    )
    return {
      label: `Macro: ${displayName}`,
      missingMacro,
      sensitive,
    }
  }

  const baseLabel = ACTION_LABELS[target.action] ?? target.action.replace(/_/g, ' ')
  const { args } = target
  let detail = ''
  if (typeof args.name === 'string' && args.name) detail = args.name
  else if (typeof args.query === 'string' && args.query) detail = args.query
  else if (typeof args.root === 'string' && args.root) {
    detail = typeof args.path === 'string' && args.path ? `${args.root}/${args.path}` : args.root
  } else if (typeof args.direction === 'string' && args.direction) detail = args.direction
  else if (typeof args.mode === 'string' && args.mode) detail = args.mode
  else if (typeof args.window === 'string' && args.window) {
    detail = args.window === 'today' ? 'Today' : args.window === 'yesterday' ? 'Yesterday' : 'This week'
  } else if (target.action === 'screen_share') {
    detail = args.on === false ? 'stop' : 'start'
  }

  return {
    label: detail ? `${baseLabel} (${detail})` : baseLabel,
    missingMacro: false,
    sensitive: isSensitiveAction(target.action),
  }
}
