import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  BACKUP_FORMAT,
  BACKUP_LIMITS,
  BACKUP_MAX_BYTES,
  BACKUP_PERMISSION_KEYS,
  BACKUP_PERMISSION_LABEL,
  BACKUP_VERSION,
  CLOSED_POLICY,
  backupDataProblem,
  canonicalJson,
  cleanBackupData,
  describePlan,
  isBackupMemory,
  memoryKey,
  parseBackupSettings,
  type BackupApplyResult,
  type BackupBundle,
  type BackupCounts,
  type BackupData,
  type BackupExportResult,
  type BackupInspectResult,
  type BackupMemory,
  type BackupPlan,
  type BackupSettingChange,
  type BackupSettings,
} from '../../shared/backupTypes'
import { isConversationTurn, type ConversationTurn } from '../../shared/conversationTypes'
import { isReminder, type Reminder } from '../../shared/reminderTypes'
import { isProactivePolicy, type ProactivePolicy } from '../../shared/proactiveTypes'

/**
 * Backup and restore, as the main process owns it.
 *
 * Three rules hold everywhere in this file:
 *
 *  1. A file is validated whole before anything is touched — structure,
 *     version, checksum, then every record. One bad record rejects the file.
 *  2. Nothing is applied until the user has seen a plan, and the plan is
 *     recomputed at the moment of applying. If the PC changed in between, the
 *     import is refused rather than applying something nobody was shown.
 *  3. Applying is all-or-nothing. Every file is snapshotted first and put
 *     back byte-for-byte if any later step fails.
 *
 * Restore merges: it adds what is missing and overwrites preferences, and it
 * never deletes or evicts anything already on the PC.
 *
 * The checksum is an integrity check, not a signature. It catches a damaged
 * download, a truncated copy and an edit made by hand or by a tool that did
 * not know about it. Someone who rewrites a file and recomputes the checksum
 * gets past it — which is why every change is shown before it is applied and
 * why no credential or server address is ever carried in a backup.
 */

export class BackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupError'
  }
}

/** How long a preview stays valid. */
const PENDING_TTL_MS = 10 * 60_000

export interface BackupStoreDeps {
  files: {
    memories: () => string
    conversations: () => string
    reminders: () => string
    proactive: () => string
  }
  /** The scheduler owns the reminder list and its clock; a restore goes through it. */
  reminders: {
    list: () => Reminder[]
    replaceAll: (list: Reminder[]) => void
  }
  policy: {
    save: (value: unknown) => boolean
  }
  now?: () => number
  token?: () => string
}

interface LocalState {
  memories: BackupMemory[]
  conversations: ConversationTurn[]
  reminders: Reminder[]
  /** null until this PC has a policy of its own. */
  policy: ProactivePolicy | null
}

interface Changes {
  memories: BackupMemory[]
  reminders: Reminder[]
  conversations: ConversationTurn[]
  policy: ProactivePolicy | null
}

const onOff = (value: boolean) => (value ? 'on' : 'off')

export function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
    throw err
  }
}

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** "this PC's memory file could not be read" → "This PC's memory file could not be read" */
const asSentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/**
 * The proactive policy as it is stored on this PC: null until the PC has one
 * of its own, and a throw — never a guess — when the file cannot be understood.
 */
export function readPolicyStrict(file: string): ProactivePolicy | null {
  const raw = readText(file)
  if (raw === null) return null
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BackupError("this PC's proactive settings could not be read")
  }
  const value = (parsed as Record<string, unknown>).policy
  if (value !== null && !isProactivePolicy(value)) {
    throw new BackupError("this PC's proactive settings could not be read")
  }
  return value as ProactivePolicy | null
}

export function createBackupStore(deps: BackupStoreDeps) {
  const now = deps.now ?? Date.now
  const newToken = deps.token ?? (() => randomBytes(16).toString('hex'))
  const { files } = deps

  let pending: {
    token: string
    data: BackupData
    currentSettings: BackupSettings
    fingerprint: string
    expiresAt: number
  } | null = null

  function readListStrict<T>(file: string, what: string, valid: (value: unknown) => value is T): T[] {
    const raw = readText(file)
    if (raw === null) return []
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { parsed = undefined }
    if (!Array.isArray(parsed) || !parsed.every(valid)) {
      throw new BackupError(`this PC's ${what} could not be read`)
    }
    return parsed
  }

  /**
   * What is on this PC right now. Strict on purpose: a local file we cannot
   * fully understand is never merged into or replaced by an import, and never
   * written out into a backup that would quietly be missing those rows.
   */
  function localState(): LocalState {
    const memories = readListStrict(files.memories(), 'memory file', isBackupMemory)
    const conversations = readListStrict(files.conversations(), 'conversation history', isConversationTurn)

    const reminderRaw = readText(files.reminders())
    if (reminderRaw !== null) {
      let parsed: unknown
      try { parsed = JSON.parse(reminderRaw) } catch { parsed = undefined }
      if (!Array.isArray(parsed) || !parsed.every(isReminder)) {
        throw new BackupError("this PC's reminders file could not be read")
      }
    }

    return { memories, conversations, reminders: deps.reminders.list(), policy: readPolicyStrict(files.proactive()) }
  }

  /** What an import of `data` would do on top of `local`, and a fingerprint of exactly that. */
  function planAgainst(data: BackupData, local: LocalState, current: BackupSettings) {
    // Memories: the same id, or the same words, is already here.
    const memoryIds = new Set(local.memories.map((m) => m.id))
    const memoryTexts = new Set(local.memories.map((m) => memoryKey(m.text)))
    const memoryRoom = Math.max(0, BACKUP_LIMITS.memories - local.memories.length)
    const memoryAdditions: BackupMemory[] = []
    let memoriesPresent = 0
    let memoriesOverflow = 0
    for (const memory of data.memories) {
      const key = memoryKey(memory.text)
      if (memoryIds.has(memory.id) || memoryTexts.has(key)) { memoriesPresent++; continue }
      memoryIds.add(memory.id)
      memoryTexts.add(key)
      if (memoryAdditions.length < memoryRoom) memoryAdditions.push(memory)
      else memoriesOverflow++
    }

    // Reminders: same id or same kind/text/time is already here; one whose
    // time has passed is not restored, because it would only fire as missed.
    const reminderIds = new Set(local.reminders.map((r) => r.id))
    const reminderKeys = new Set(local.reminders.map((r) => `${r.kind}|${r.text}|${r.dueAt}`))
    const reminderRoom = Math.max(0, BACKUP_LIMITS.reminders - local.reminders.length)
    const reminderAdditions: Reminder[] = []
    let remindersPresent = 0
    let remindersPast = 0
    let remindersOverflow = 0
    const at = now()
    for (const reminder of data.reminders) {
      const key = `${reminder.kind}|${reminder.text}|${reminder.dueAt}`
      if (reminderIds.has(reminder.id) || reminderKeys.has(key)) { remindersPresent++; continue }
      if (reminder.dueAt <= at) { remindersPast++; continue }
      reminderIds.add(reminder.id)
      reminderKeys.add(key)
      if (reminderAdditions.length < reminderRoom) reminderAdditions.push(reminder)
      else remindersOverflow++
    }

    const turnIds = new Set(local.conversations.map((turn) => turn.id))
    const turnRoom = Math.max(0, BACKUP_LIMITS.conversations - local.conversations.length)
    const turnAdditions: ConversationTurn[] = []
    let turnsPresent = 0
    let turnsOverflow = 0
    for (const turn of data.conversations) {
      if (turnIds.has(turn.id)) { turnsPresent++; continue }
      turnIds.add(turn.id)
      if (turnAdditions.length < turnRoom) turnAdditions.push(turn)
      else turnsOverflow++
    }

    const settings: BackupSettingChange[] = []
    const compare = (key: string, label: string, from: string, to: string, grants = false) => {
      if (from !== to) settings.push({ key, label, from, to, grants })
    }
    for (const key of BACKUP_PERMISSION_KEYS) {
      const from = current.permissions[key]
      const to = data.settings.permissions[key]
      compare(`permissions.${key}`, BACKUP_PERMISSION_LABEL[key], onOff(from), onOff(to), !from && to)
    }
    compare('showWork', 'Show me the work', onOff(current.showWork), onOff(data.settings.showWork))
    compare('confirmActions', 'Ask before running desktop actions', onOff(current.confirmActions), onOff(data.settings.confirmActions))
    compare('conversationHistory', 'Keep a searchable history of conversations', onOff(current.conversationHistory), onOff(data.settings.conversationHistory))
    compare('dailyBriefing.enabled', 'Daily briefing', onOff(current.dailyBriefing.enabled), onOff(data.settings.dailyBriefing.enabled))
    compare('dailyBriefing.time', 'Daily briefing time', current.dailyBriefing.time, data.settings.dailyBriefing.time)
    const language = (tag: string) => (tag === '' ? 'follows the system' : tag)
    compare('language', 'Reply language', language(current.language), language(data.settings.language))

    const localPolicy = local.policy ?? CLOSED_POLICY
    const policyChanged =
      localPolicy.enabled !== data.policy.enabled ||
      localPolicy.quietHours.enabled !== data.policy.quietHours.enabled ||
      localPolicy.quietHours.start !== data.policy.quietHours.start ||
      localPolicy.quietHours.end !== data.policy.quietHours.end
    compare('policy.enabled', 'Let Sentinel talk to me first', onOff(localPolicy.enabled), onOff(data.policy.enabled), !localPolicy.enabled && data.policy.enabled)
    compare('policy.quietHours.enabled', 'Quiet hours', onOff(localPolicy.quietHours.enabled), onOff(data.policy.quietHours.enabled))
    compare('policy.quietHours.start', 'Quiet hours start', localPolicy.quietHours.start, data.policy.quietHours.start)
    compare('policy.quietHours.end', 'Quiet hours end', localPolicy.quietHours.end, data.policy.quietHours.end)

    const changes: Changes = {
      memories: memoryAdditions,
      reminders: reminderAdditions,
      conversations: turnAdditions,
      policy: policyChanged ? data.policy : null,
    }
    const plan: BackupPlan = {
      add: { memories: memoryAdditions.length, reminders: reminderAdditions.length, conversations: turnAdditions.length },
      present: { memories: memoriesPresent, reminders: remindersPresent, conversations: turnsPresent },
      notAdded: { memories: memoriesOverflow, reminders: remindersOverflow, conversations: turnsOverflow },
      pastReminders: remindersPast,
      settings,
      unchangedSettings: BACKUP_PERMISSION_KEYS.length + 10 - settings.length,
    }
    // Everything the preview showed and everything the apply step will do, so
    // a plan that no longer matches the PC can be detected before a single
    // file is written.
    const fingerprint = sha256(
      canonicalJson({
        add: {
          memories: changes.memories.map((m) => m.id),
          reminders: changes.reminders.map((r) => r.id),
          conversations: changes.conversations.map((turn) => turn.id),
        },
        policy: changes.policy,
        plan,
      })
    )
    return { plan, changes, fingerprint }
  }

  function bundleFor(settingsInput: unknown): { bundle: BackupBundle; counts: BackupCounts } {
    const settings = parseBackupSettings(settingsInput)
    if (!settings) throw new BackupError("this PC's preferences could not be read, so no backup was written")
    const local = localState()
    const data = cleanBackupData({
      memories: local.memories,
      reminders: local.reminders,
      conversations: local.conversations,
      policy: local.policy ?? CLOSED_POLICY,
      settings,
    })
    const problem = backupDataProblem(data)
    if (problem) throw new BackupError(`this PC's data could not be exported: ${problem}`)
    const bundle: BackupBundle = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: now(),
      data,
      checksum: `sha256:${sha256(canonicalJson(data))}`,
    }
    return { bundle, counts: { memories: data.memories.length, reminders: data.reminders.length, conversations: data.conversations.length } }
  }

  function inspectText(text: string, currentSettingsInput: unknown, fileName: string): BackupInspectResult {
    if (Buffer.byteLength(text, 'utf8') > BACKUP_MAX_BYTES) {
      return { ok: false, error: 'That file is too large to be a Sentinel backup. Nothing was imported.' }
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      return { ok: false, error: 'That file is not a Sentinel backup — it is not valid JSON. Nothing was imported.' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: 'That file is not a Sentinel backup. Nothing was imported.' }
    }
    const file = parsed as Record<string, unknown>
    if (file.format !== BACKUP_FORMAT) {
      return { ok: false, error: 'That file is not a Sentinel backup. Nothing was imported.' }
    }
    if (file.version !== BACKUP_VERSION) {
      return {
        ok: false,
        error: `That backup was written by a different version of Sentinel (format ${String(file.version)}). Nothing was imported.`,
      }
    }
    const expected = ['format', 'version', 'exportedAt', 'data', 'checksum']
    if (Object.keys(file).length !== expected.length || !expected.every((key) => key in file)) {
      return { ok: false, error: 'That backup file has an unexpected shape. Nothing was imported.' }
    }
    if (typeof file.exportedAt !== 'number' || !Number.isFinite(file.exportedAt)) {
      return { ok: false, error: 'That backup file is missing when it was made. Nothing was imported.' }
    }
    const checksum = typeof file.checksum === 'string' ? file.checksum : ''
    if (!/^sha256:[0-9a-f]{64}$/.test(checksum) || checksum !== `sha256:${sha256(canonicalJson(file.data))}`) {
      return {
        ok: false,
        error: 'That backup file has been changed or damaged since it was exported. Nothing was imported.',
      }
    }
    const problem = backupDataProblem(file.data)
    if (problem) return { ok: false, error: `That backup is damaged: ${problem}. Nothing was imported.` }

    const currentSettings = parseBackupSettings(currentSettingsInput)
    if (!currentSettings) {
      return { ok: false, error: "This PC's preferences could not be read, so nothing was imported." }
    }
    let local: LocalState
    try { local = localState() } catch (err) {
      return { ok: false, error: `${asSentence(describeError(err))}. Nothing was imported.` }
    }
    const data = cleanBackupData(file.data as BackupData)
    const { plan, fingerprint } = planAgainst(data, local, currentSettings)
    const token = newToken()
    pending = { token, data, currentSettings, fingerprint, expiresAt: now() + PENDING_TTL_MS }
    return {
      ok: true,
      token,
      fileName,
      exportedAt: file.exportedAt,
      plan,
      summary: describePlan(plan),
      settings: data.settings,
    }
  }

  return {
    /** The bundle that would be written, for tests and for callers that write it themselves. */
    buildBundle(settings: unknown): BackupBundle {
      return bundleFor(settings).bundle
    },

    exportToFile(file: string, settings: unknown): BackupExportResult {
      try {
        const { bundle, counts } = bundleFor(settings)
        writeAtomic(file, `${JSON.stringify(bundle, null, 2)}\n`)
        return { ok: true, path: file, counts }
      } catch (err) {
        return { ok: false, error: `No backup was written: ${describeError(err)}.` }
      }
    },

    inspectFile(file: string, currentSettings: unknown): BackupInspectResult {
      try {
        if (statSync(file).size > BACKUP_MAX_BYTES) {
          return { ok: false, error: 'That file is too large to be a Sentinel backup. Nothing was imported.' }
        }
        return inspectText(readFileSync(file, 'utf8'), currentSettings, basename(file))
      } catch (err) {
        return { ok: false, error: `That file could not be read (${describeError(err)}). Nothing was imported.` }
      }
    },

    /** Apply a previewed import. Everything the plan described, or nothing. */
    apply(token: unknown): BackupApplyResult {
      if (typeof token !== 'string' || !pending || pending.token !== token) {
        return { ok: false, error: 'That backup preview is no longer available. Choose the file again.' }
      }
      if (now() > pending.expiresAt) {
        pending = null
        return { ok: false, error: 'That backup preview has expired. Choose the file again.' }
      }
      const slot = pending
      let local: LocalState
      let computed: ReturnType<typeof planAgainst>
      try {
        local = localState()
        computed = planAgainst(slot.data, local, slot.currentSettings)
      } catch (err) {
        pending = null
        return { ok: false, error: `${asSentence(describeError(err))}. Nothing was imported.` }
      }
      const { changes, fingerprint } = computed
      if (fingerprint !== slot.fingerprint) {
        pending = null
        return {
          ok: false,
          error: 'Something changed on this PC after the preview was shown, so nothing was imported. Choose the file again to see a fresh preview.',
        }
      }

      const snapshots = [files.memories(), files.conversations(), files.reminders(), files.proactive()]
        .map((file) => ({ file, raw: readText(file) }))
      try {
        if (changes.memories.length) writeAtomic(files.memories(), JSON.stringify([...local.memories, ...changes.memories]))
        if (changes.conversations.length) writeAtomic(files.conversations(), JSON.stringify([...local.conversations, ...changes.conversations]))
        if (changes.reminders.length) deps.reminders.replaceAll([...local.reminders, ...changes.reminders])
        // Last, because it is the only step that can fail without a later one to undo it.
        if (changes.policy && !deps.policy.save(changes.policy)) throw new BackupError('the proactive settings could not be saved')
      } catch (err) {
        let restored = true
        try { deps.reminders.replaceAll(local.reminders) } catch { restored = false }
        for (const snapshot of snapshots) {
          try {
            if (snapshot.raw === null) {
              if (existsSync(snapshot.file)) unlinkSync(snapshot.file)
            } else {
              writeAtomic(snapshot.file, snapshot.raw)
            }
          } catch { restored = false }
        }
        pending = null
        const tail = restored
          ? 'Everything on this PC is as it was.'
          : 'The previous state could not be fully put back — check the affected files before trying again.'
        return { ok: false, error: `Nothing was imported: ${describeError(err)}. ${tail}` }
      }
      pending = null
      return {
        ok: true,
        applied: { memories: changes.memories.length, reminders: changes.reminders.length, conversations: changes.conversations.length },
      }
    },

    /** Drop a preview the user declined. */
    cancel(token: unknown): boolean {
      if (!pending || pending.token !== token) return false
      pending = null
      return true
    },
  }
}
