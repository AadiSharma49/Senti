import type { Macro } from '../../../shared/macroTypes'
import { ACTION_LABELS } from './actionPermissions'
import { clipboardReference } from './clipboardContext'
import { documentIntent, wantsADocument } from './documentContext'
import { editorIntent } from './editorContext'
import { matchBuiltInExactCommand, matchBuiltInKnownAppCommand, type LocalCommand } from './localCommands'
import { isMacroCancelPhrase } from './macros'
import { matchOfflineAction } from './offlineActions'
import { QUICK_COMMANDS } from './quickCommands'
import { isRecentChangesFollowUpList } from './recentChanges'
import { executeCustomShortcut, type CustomShortcutOutcome } from './shortcutExecution'
import {
  CUSTOM_SHORTCUTS_KEY,
  CUSTOM_SHORTCUT_LIMITS,
  SHORTCUT_ACTION_NAMES,
  describeShortcutTarget,
  isCustomShortcut,
  isShortcutActionName,
  loadCustomShortcutsFromStorage,
  matchCustomShortcut,
  normalizeShortcutDisplayPhrase,
  normalizeShortcutPhrase,
  normalizeSpokenShortcutCandidate,
  persistCustomShortcutsToStorage,
  validateShortcutTarget,
  type CustomShortcut,
  type CustomShortcutInput,
  type CustomShortcutSaveError,
  type CustomShortcutSaveResult,
  type ShortcutActionName,
  type ShortcutRecentWindow,
  type ShortcutTarget,
  type TriggerCollision,
} from './shortcutMatcher'
import { isSystemContextQuery } from './systemInfo'
import { detectBuiltInWakeCollision } from './wakeParse'
import { useCustomShortcutStore } from '../state/customShortcutStore'
import { useMacroStore } from '../state/macroStore'

export {
  CUSTOM_SHORTCUTS_KEY,
  CUSTOM_SHORTCUT_LIMITS,
  SHORTCUT_ACTION_NAMES,
  describeShortcutTarget,
  executeCustomShortcut,
  isCustomShortcut,
  isShortcutActionName,
  loadCustomShortcutsFromStorage,
  matchCustomShortcut,
  normalizeShortcutDisplayPhrase,
  normalizeShortcutPhrase,
  normalizeSpokenShortcutCandidate,
  persistCustomShortcutsToStorage,
  validateShortcutTarget,
  type CustomShortcut,
  type CustomShortcutInput,
  type CustomShortcutOutcome,
  type CustomShortcutSaveError,
  type CustomShortcutSaveResult,
  type ShortcutActionName,
  type ShortcutRecentWindow,
  type ShortcutTarget,
  type TriggerCollision,
}

const DOCUMENT_CONTINUE_RE =
  /^(?:please )?(?:keep|continue|carry on)(?: reading| going)?(?: the (?:file|document))?$|^(?:read (?:the )?)?next (?:part|chunk|page|section)$|^more of (?:it|that|the (?:file|document))$/i

const BUILT_IN_QUICK_COMMAND_LABELS: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const command of QUICK_COMMANDS) {
    const key = normalizeShortcutPhrase(command.label)
    if (key) map.set(key, command.label)
  }
  map.set(normalizeShortcutPhrase('Unmute the microphone'), 'Unmute the microphone')
  return map
})()

function stripTrailingPolite(key: string): string {
  return key.replace(/ (?:please|pls)$/, '').trim()
}

function canonicalCollisionKey(raw: string): string {
  const key = normalizeShortcutPhrase(raw)
  return stripTrailingPolite(key) || key
}

function describeLocalCommandKind(
  command: Exclude<LocalCommand, { kind: 'open_app' | 'close_app' | 'custom_shortcut' }>,
): string {
  switch (command.kind) {
    case 'time':
      return 'Ask the current time'
    case 'date':
      return 'Ask today’s date'
    case 'battery':
      return 'Check battery level'
    case 'volume':
      return 'Check system volume'
    case 'quick_command':
      return 'Open quick commands'
    case 'screenshot':
      return 'Take screenshot'
    case 'reminder':
      return 'Reminders and timers'
    case 'recent_changes':
      return 'Summarize recent changes'
    case 'daily_briefing':
      return 'Deliver daily briefing'
    case 'search_conversations':
      return 'Search past conversations'
    case 'run_macro':
      return `Run macro "${command.name}"`
    case 'casual':
      return 'Built-in conversational reply'
  }
}

function builtInCollisionReason(label: string, customReason?: string): TriggerCollision {
  return {
    kind: 'built-in',
    builtInLabel: label,
    reason:
      customReason ??
      `That phrase is already reserved for a built-in Sentinel trigger (${label}). Choose a distinct phrase.`,
  }
}

function inspectSingleBuiltInCandidate(
  candidate: string,
  macroNames: readonly string[],
): TriggerCollision | null {
  const wakeCollision = detectBuiltInWakeCollision(candidate)
  if (wakeCollision) {
    return builtInCollisionReason(wakeCollision.label, wakeCollision.reason)
  }

  if (isMacroCancelPhrase(candidate)) {
    return builtInCollisionReason('Stop running macro')
  }

  const exactLocal = matchBuiltInExactCommand(candidate, macroNames)
  if (exactLocal) {
    return builtInCollisionReason(describeLocalCommandKind(exactLocal))
  }

  if (isRecentChangesFollowUpList(candidate)) {
    return builtInCollisionReason('Summarize recent changes')
  }

  const knownApp = matchBuiltInKnownAppCommand(candidate)
  if (knownApp) {
    const label =
      knownApp.kind === 'open_app'
        ? `Open application (${knownApp.app})`
        : `Close application (${knownApp.app})`
    return builtInCollisionReason(label)
  }

  const offline = matchOfflineAction(candidate)
  if (offline) {
    const label = ACTION_LABELS[offline.name] ?? offline.name.replace(/_/g, ' ')
    return builtInCollisionReason(label)
  }

  if (isSystemContextQuery(candidate)) {
    return builtInCollisionReason('Check PC vitals')
  }

  if (editorIntent(candidate)) {
    return builtInCollisionReason('Read editor code')
  }

  if (clipboardReference(candidate)) {
    return builtInCollisionReason('Use clipboard')
  }

  if (
    documentIntent(candidate) ||
    wantsADocument(candidate) ||
    DOCUMENT_CONTINUE_RE.test(candidate.trim().replace(/[.!?]+$/, ''))
  ) {
    return builtInCollisionReason('Read a document')
  }

  const normalizedKey = normalizeShortcutPhrase(candidate)
  const quickLabel = BUILT_IN_QUICK_COMMAND_LABELS.get(normalizedKey)
  if (quickLabel) {
    return builtInCollisionReason(`Quick command "${quickLabel}"`)
  }

  return null
}

/**
 * Check whether a candidate trigger phrase collides with any built-in voice or
 * quick-command trigger across Sentinel's existing command pipeline.
 */
export function detectBuiltInTriggerCollision(
  rawPhrase: string,
  macroNames: readonly string[] = useMacroStore.getState().macros.map((m) => m.name),
): TriggerCollision | null {
  const trimmed = rawPhrase.trim().replace(/\s+/g, ' ')
  if (!trimmed) return null

  const direct = inspectSingleBuiltInCandidate(trimmed, macroNames)
  if (direct) return direct

  const withoutPolite = trimmed.replace(/[,.!?;:\s]+(?:please|pls)[.!?,\s]*$/i, '').trim()
  if (withoutPolite && withoutPolite !== trimmed) {
    return inspectSingleBuiltInCandidate(withoutPolite, macroNames)
  }

  return null
}

/**
 * Validate a user-entered trigger phrase for format, duplicate custom triggers,
 * and built-in Sentinel command collisions. Returns `null` when valid.
 */
export function validateShortcutTrigger(
  rawPhrase: string,
  options: {
    existing?: readonly CustomShortcut[]
    excludeId?: string
    macroNames?: readonly string[]
  } = {},
): TriggerCollision | null {
  if (typeof rawPhrase !== 'string') {
    return { kind: 'invalid', reason: 'Enter a trigger phrase.' }
  }
  const rawTrimmed = rawPhrase.trim()
  if (!rawTrimmed) {
    return { kind: 'invalid', reason: 'Enter a trigger phrase.' }
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(rawTrimmed)) {
    return { kind: 'invalid', reason: 'Trigger phrases cannot contain control characters.' }
  }
  const collapsed = rawTrimmed.replace(/\s+/g, ' ')
  if (collapsed.length > CUSTOM_SHORTCUT_LIMITS.phraseMax) {
    return {
      kind: 'invalid',
      reason: `Keep the trigger phrase to ${CUSTOM_SHORTCUT_LIMITS.phraseMax} characters or fewer.`,
    }
  }

  const key = normalizeShortcutPhrase(collapsed)
  if (key.length < CUSTOM_SHORTCUT_LIMITS.phraseMin || !/[a-z]/.test(key)) {
    return {
      kind: 'invalid',
      reason: 'Enter a trigger phrase with at least two letters.',
    }
  }

  const builtIn = detectBuiltInTriggerCollision(
    collapsed,
    options.macroNames ?? useMacroStore.getState().macros.map((m) => m.name),
  )
  if (builtIn) return builtIn

  const collisionKey = canonicalCollisionKey(collapsed)
  if (collisionKey.length < CUSTOM_SHORTCUT_LIMITS.phraseMin || !/[a-z]/.test(collisionKey)) {
    return {
      kind: 'invalid',
      reason: 'Enter a trigger phrase beyond just a polite word.',
    }
  }

  const existing = options.existing ?? useCustomShortcutStore.getState().shortcuts
  for (const item of existing) {
    if (options.excludeId && item.id === options.excludeId) continue
    if (canonicalCollisionKey(item.phrase) === collisionKey) {
      return {
        kind: 'duplicate',
        conflictingShortcutId: item.id,
        reason: `Another shortcut already uses "${item.phrase}".`,
      }
    }
  }

  return null
}

function generateShortcutId(now: number, existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = Math.random().toString(36).slice(2, 8)
    const id = `sc_${now.toString(36)}_${rand}`
    if (!existingIds.has(id)) return id
  }
  return `sc_${now}_${existingIds.size + 1}`
}

/**
 * Create or update a custom shortcut after validating both its trigger phrase
 * and its target action/macro.
 */
export function saveCustomShortcut(
  input: CustomShortcutInput,
  options: {
    macroNames?: readonly string[]
    now?: number
  } = {},
): CustomShortcutSaveResult {
  const existing = useCustomShortcutStore.getState().shortcuts
  const editingItem = input.id ? existing.find((item) => item.id === input.id) : undefined

  if (!editingItem && existing.length >= CUSTOM_SHORTCUT_LIMITS.max) {
    return {
      ok: false,
      error: {
        kind: 'limit',
        reason: `You can keep at most ${CUSTOM_SHORTCUT_LIMITS.max} custom shortcuts.`,
      },
    }
  }

  const collision = validateShortcutTrigger(input.phrase, {
    existing,
    excludeId: editingItem?.id,
    macroNames: options.macroNames,
  })
  if (collision) {
    return { ok: false, error: collision }
  }

  const displayPhrase = normalizeShortcutDisplayPhrase(input.phrase)
  if (!displayPhrase) {
    return {
      ok: false,
      error: { kind: 'invalid', reason: 'Enter a valid trigger phrase.' },
    }
  }

  let target = validateShortcutTarget(input.target)
  if (!target) {
    return {
      ok: false,
      error: {
        kind: 'invalid-target',
        reason: 'Choose a valid action or macro and fill in any required details.',
      },
    }
  }

  if (target.kind === 'macro') {
    const macroId = target.macroId
    const macro = useMacroStore.getState().macros.find((m) => m.id === macroId)
    if (macro) {
      target = { kind: 'macro', macroId: macro.id, macroName: macro.name }
    }
  }

  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const existingIds = new Set(existing.map((item) => item.id))
  const shortcut: CustomShortcut = {
    id: editingItem?.id ?? generateShortcutId(now, existingIds),
    phrase: displayPhrase,
    target,
    createdAt: editingItem?.createdAt ?? now,
    updatedAt: now,
  }

  const next = editingItem
    ? existing.map((item) => (item.id === editingItem.id ? shortcut : item))
    : [...existing, shortcut]

  useCustomShortcutStore.getState().setShortcuts(next)
  return { ok: true, shortcut }
}

export function deleteCustomShortcut(id: string): boolean {
  return useCustomShortcutStore.getState().remove(id)
}

/**
 * Filter custom shortcuts for the Quick Command Palette.
 *
 * When the query is an exact match for a custom shortcut trigger phrase (e.g.
 * `"good morning"` or `"lock it down"`), that shortcut is placed first so
 * pressing Enter executes it immediately.
 */
export function filterCustomShortcutsForPalette(
  shortcuts: readonly CustomShortcut[],
  query: string,
  macros?: readonly Pick<Macro, 'id' | 'name' | 'steps'>[],
): { shortcuts: CustomShortcut[]; exactMatchId: string | null } {
  if (shortcuts.length === 0) return { shortcuts: [], exactMatchId: null }

  const trimmed = query.trim()
  if (!trimmed) {
    return { shortcuts: [...shortcuts], exactMatchId: null }
  }

  const exact = matchCustomShortcut(trimmed, shortcuts)
  const rawWords = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
  const normWords = normalizeShortcutPhrase(trimmed).split(/\s+/).filter(Boolean)

  const matched = shortcuts.filter((shortcut) => {
    if (exact && shortcut.id === exact.id) return true
    const desc = describeShortcutTarget(shortcut.target, macros)
    const rawHaystack = `${shortcut.phrase} ${desc.label} custom shortcut`.toLowerCase()
    if (rawWords.every((word) => rawHaystack.includes(word))) return true
    if (normWords.length > 0) {
      const normHaystack = `${normalizeShortcutPhrase(shortcut.phrase)} ${normalizeShortcutPhrase(desc.label)} custom shortcut`
      return normWords.every((word) => normHaystack.includes(word))
    }
    return false
  })

  if (!exact) return { shortcuts: matched, exactMatchId: null }

  return {
    shortcuts: [exact, ...matched.filter((item) => item.id !== exact.id)],
    exactMatchId: exact.id,
  }
}
