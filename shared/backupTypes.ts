/**
 * The backup file — one JSON document holding everything Sentinel keeps on a
 * PC that is worth moving to another one: memories, pending reminders, the
 * conversation log, the proactive policy, and preferences.
 *
 * What is deliberately NOT in it: the device token, the VS Code pairing key,
 * TURN credentials, the server URL, the microphone choice, first-run setup
 * state, and this PC's action and proactive history. A backup is a plain file
 * a user can email to themselves, so nothing that would let someone else act
 * as this device — or silently repoint where it sends data — belongs in it.
 *
 * This module is the contract: the main process validates a file against it
 * before anything is applied, and the renderer builds and applies the
 * preferences half. It has no Node or DOM dependencies.
 */
import { CONVERSATION_LOG_LIMIT, isConversationTurn, type ConversationTurn } from './conversationTypes'
import { REMINDER_LIMIT, isReminder, type Reminder } from './reminderTypes'
import { DEFAULT_QUIET_HOURS, isProactivePolicy, isWallTime, type ProactivePolicy } from './proactiveTypes'

export const BACKUP_FORMAT = 'sentinel-backup' as const
export const BACKUP_VERSION = 1
/** A backup larger than this is not something Sentinel could have written. */
export const BACKUP_MAX_BYTES = 8 * 1024 * 1024

/** The same caps the stores themselves enforce. An import never exceeds them and never evicts. */
export const BACKUP_LIMITS = {
  memories: 200,
  reminders: REMINDER_LIMIT,
  conversations: CONVERSATION_LOG_LIMIT,
} as const

/**
 * The permission switches a backup carries. `proactive` is absent on purpose:
 * it lives with the quiet-hours policy, which the main process owns.
 */
export const BACKUP_PERMISSION_KEYS = [
  'alwaysListening',
  'openApps',
  'files',
  'readDocuments',
  'remoteFiles',
  'seeScreen',
  'watchScreen',
  'screenShare',
  'clipboardSync',
  'remoteControl',
  'systemControl',
  'closeApps',
  'cleanup',
  'codeBridge',
  'typeText',
] as const

export type BackupPermissionKey = (typeof BACKUP_PERMISSION_KEYS)[number]

/** Plain-language names, so a preview can say what changes without the renderer. */
export const BACKUP_PERMISSION_LABEL: Record<BackupPermissionKey, string> = {
  alwaysListening: 'Talk to Sentinel anywhere',
  openApps: 'Open & focus apps',
  files: 'Open & reveal local files and folders',
  readDocuments: 'Read & summarize my documents when I ask',
  remoteFiles: 'Let my other devices browse and download files',
  seeScreen: 'Look at my screen when I ask',
  watchScreen: 'Watch my screen in the background',
  screenShare: 'Share screen to my devices',
  clipboardSync: 'Sync clipboard between my devices',
  remoteControl: 'Allow remote control of this PC',
  systemControl: 'Volume and locking',
  closeApps: 'Close running apps',
  cleanup: 'Delete temporary files',
  codeBridge: 'Use the VS Code bridge',
  typeText: 'Type text into other windows',
}

export interface BackupSettings {
  permissions: Record<BackupPermissionKey, boolean>
  showWork: boolean
  confirmActions: boolean
  conversationHistory: boolean
  /** Only the schedule. Whether today's briefing already ran is this PC's business. */
  dailyBriefing: { enabled: boolean; time: string }
  /** '' means "follow the system". */
  language: string
}

export interface BackupMemory {
  id: string
  text: string
  createdAt: number
  source?: 'manual' | 'learned'
}

export interface BackupData {
  memories: BackupMemory[]
  reminders: Reminder[]
  conversations: ConversationTurn[]
  policy: ProactivePolicy
  settings: BackupSettings
}

export interface BackupBundle {
  format: typeof BACKUP_FORMAT
  version: number
  exportedAt: number
  data: BackupData
  /** `sha256:<hex>` over the canonical form of `data`. */
  checksum: string
}

export interface BackupCounts {
  memories: number
  reminders: number
  conversations: number
}

export interface BackupSettingChange {
  key: string
  label: string
  from: string
  to: string
  /** True when this turns on something Sentinel cannot do right now. */
  grants: boolean
}

export interface BackupPlan {
  /** What will be added. */
  add: BackupCounts
  /** What the file holds that is already on this PC and will be left alone. */
  present: BackupCounts
  /** What could not be added because this PC is at its limit. Nothing is evicted to make room. */
  notAdded: BackupCounts
  /** Reminders whose time has already passed; restoring them would only fire a burst of missed alerts. */
  pastReminders: number
  /** Preferences that differ and will be overwritten. */
  settings: BackupSettingChange[]
  unchangedSettings: number
}

export interface BackupExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  counts?: BackupCounts
  error?: string
}

export type BackupInspectResult =
  | { ok: true; token: string; fileName: string; exportedAt: number; plan: BackupPlan; summary: string; settings: BackupSettings }
  | { ok: false; canceled?: boolean; error: string }

export interface BackupApplyResult {
  ok: boolean
  applied?: BackupCounts
  error?: string
}

const MEMORY_ID = /^[\w:-]{1,80}$/
const MEMORY_TEXT_MAX = 300
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/

/** A reply language as Settings stores it: a language tag, or '' for "follow the system". */
export function isReplyLanguage(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 35 && (value === '' || LANGUAGE_TAG.test(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isBackupMemory(value: unknown): value is BackupMemory {
  if (!isRecord(value)) return false
  const source = value.source
  return (
    typeof value.id === 'string' && MEMORY_ID.test(value.id) &&
    typeof value.text === 'string' && value.text.trim().length > 0 && value.text.length <= MEMORY_TEXT_MAX &&
    typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) &&
    (source === undefined || source === 'manual' || source === 'learned')
  )
}

/** The same comparison the memory store uses to decide a fact is already known. */
export const memoryKey = (text: string) => text.toLowerCase().replace(/\s+/g, ' ')

/**
 * Why `value` is not usable as backup settings, or null when it is.
 * A sentence, because it is shown to the user.
 */
export function backupSettingsProblem(value: unknown): string | null {
  if (!isRecord(value)) return 'the settings section is missing'
  for (const key of ['showWork', 'confirmActions', 'conversationHistory']) {
    if (typeof value[key] !== 'boolean') return `settings.${key} must be true or false`
  }
  const permissions = value.permissions
  if (!isRecord(permissions)) return 'settings.permissions is missing'
  for (const key of BACKUP_PERMISSION_KEYS) {
    if (typeof permissions[key] !== 'boolean') return `the “${BACKUP_PERMISSION_LABEL[key]}” switch must be true or false`
  }
  // Background watching without on-demand looking is a state the app never
  // produces, and one where the watcher would sit switched on doing nothing.
  if (permissions.watchScreen === true && permissions.seeScreen !== true) {
    return '“Watch my screen in the background” is on while “Look at my screen when I ask” is off'
  }
  const briefing = value.dailyBriefing
  if (!isRecord(briefing) || typeof briefing.enabled !== 'boolean' || !isWallTime(briefing.time)) {
    return 'the daily briefing schedule is not valid'
  }
  const language = value.language
  if (!isReplyLanguage(language)) {
    return 'the reply language is not a language tag'
  }
  return null
}

export function parseBackupSettings(value: unknown): BackupSettings | null {
  if (backupSettingsProblem(value) !== null) return null
  const raw = value as BackupSettings
  const permissions = {} as Record<BackupPermissionKey, boolean>
  for (const key of BACKUP_PERMISSION_KEYS) permissions[key] = raw.permissions[key] === true
  return {
    permissions,
    showWork: raw.showWork,
    confirmActions: raw.confirmActions,
    conversationHistory: raw.conversationHistory,
    dailyBriefing: { enabled: raw.dailyBriefing.enabled, time: raw.dailyBriefing.time },
    language: raw.language,
  }
}

const SECTIONS = ['memories', 'reminders', 'conversations', 'policy', 'settings'] as const

/**
 * The first thing wrong with a backup's data, as a sentence, or null.
 *
 * This is all-or-nothing on purpose. A file with one unreadable memory is
 * rejected whole rather than imported minus that memory: a restore that
 * quietly drops what it could not read is worse than one that refuses.
 */
export function backupDataProblem(data: unknown): string | null {
  if (!isRecord(data)) return 'it has no data section'
  for (const section of SECTIONS) {
    if (!(section in data)) return `the ${section} section is missing`
  }
  for (const section of Object.keys(data)) {
    if (!(SECTIONS as readonly string[]).includes(section)) return `it has an unknown section “${section}”`
  }

  const memories = data.memories
  if (!Array.isArray(memories)) return 'the memories section is not a list'
  if (memories.length > BACKUP_LIMITS.memories) {
    return `it holds ${memories.length} memories; Sentinel keeps at most ${BACKUP_LIMITS.memories}`
  }
  const memoryIds = new Set<string>()
  for (let i = 0; i < memories.length; i++) {
    if (!isBackupMemory(memories[i])) return `memory ${i + 1} is not a memory Sentinel could have stored`
    if (memoryIds.has((memories[i] as BackupMemory).id)) return `memory ${i + 1} repeats an id`
    memoryIds.add((memories[i] as BackupMemory).id)
  }

  const reminders = data.reminders
  if (!Array.isArray(reminders)) return 'the reminders section is not a list'
  if (reminders.length > BACKUP_LIMITS.reminders) {
    return `it holds ${reminders.length} reminders; Sentinel keeps at most ${BACKUP_LIMITS.reminders}`
  }
  const reminderIds = new Set<string>()
  for (let i = 0; i < reminders.length; i++) {
    if (!isReminder(reminders[i])) return `reminder ${i + 1} is not a reminder Sentinel could have stored`
    if (reminderIds.has((reminders[i] as Reminder).id)) return `reminder ${i + 1} repeats an id`
    reminderIds.add((reminders[i] as Reminder).id)
  }

  const conversations = data.conversations
  if (!Array.isArray(conversations)) return 'the conversations section is not a list'
  if (conversations.length > BACKUP_LIMITS.conversations) {
    return `it holds ${conversations.length} conversation turns; Sentinel keeps at most ${BACKUP_LIMITS.conversations}`
  }
  const turnIds = new Set<string>()
  for (let i = 0; i < conversations.length; i++) {
    if (!isConversationTurn(conversations[i])) return `conversation turn ${i + 1} is not a turn Sentinel could have stored`
    if (turnIds.has((conversations[i] as ConversationTurn).id)) return `conversation turn ${i + 1} repeats an id`
    turnIds.add((conversations[i] as ConversationTurn).id)
  }

  if (!isProactivePolicy(data.policy)) return 'the proactive policy is not valid'
  return backupSettingsProblem(data.settings)
}

/**
 * Rebuild the data from its known fields only. Validation has already
 * passed; this is what makes an unknown or injected field unable to travel
 * into the app's stores even if it got past the checksum.
 */
export function cleanBackupData(data: BackupData): BackupData {
  const policy = data.policy
  return {
    memories: data.memories.map((m) => ({
      id: m.id,
      text: m.text,
      createdAt: m.createdAt,
      ...(m.source ? { source: m.source } : {}),
    })),
    reminders: data.reminders.map((r) => ({
      id: r.id,
      kind: r.kind,
      text: r.text,
      dueAt: r.dueAt,
      createdAt: r.createdAt,
      ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
    })),
    conversations: data.conversations.map((turn) => ({
      id: turn.id,
      conversationId: turn.conversationId,
      role: turn.role,
      text: turn.text,
      at: turn.at,
    })),
    policy: { enabled: policy.enabled, quietHours: { enabled: policy.quietHours.enabled, start: policy.quietHours.start, end: policy.quietHours.end } },
    settings: parseBackupSettings(data.settings)!,
  }
}

export const CLOSED_POLICY: ProactivePolicy = { enabled: false, quietHours: DEFAULT_QUIET_HOURS }

/**
 * JSON with every object's keys in sorted order, so the same data always
 * serialises to the same bytes and a checksum can be compared across
 * formatting, key order and whitespace.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, v]) => `${JSON.stringify(key)}:${canonicalJson(v)}`).join(',')}}`
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** "This will add 12 memories, 3 reminders and overwrite 5 settings." */
export function describePlan(plan: BackupPlan): string {
  const parts: string[] = []
  if (plan.add.memories) parts.push(plural(plan.add.memories, 'memory', 'memories'))
  if (plan.add.reminders) parts.push(plural(plan.add.reminders, 'reminder', 'reminders'))
  if (plan.add.conversations) parts.push(plural(plan.add.conversations, 'conversation turn', 'conversation turns'))
  const settings = plan.settings.length
  const clauses: string[] = []
  if (parts.length) clauses.push(`add ${parts.join(', ')}`)
  if (settings) clauses.push(`overwrite ${plural(settings, 'setting', 'settings')}`)
  if (clauses.length === 0) return 'This backup matches what is already on this PC — nothing will change.'
  const last = clauses.pop()!
  const sentence = clauses.length ? `${clauses.join(', ')} and ${last}` : last
  return `This will ${sentence}. Nothing will be deleted.`
}
