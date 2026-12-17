/**
 * The settings file — a portable description of how Sentinel is set up, for
 * moving to a new PC or giving a second PC the same configuration.
 *
 * It is not a backup. A backup (`backupTypes.ts`) is disaster recovery: it
 * carries what Sentinel remembers — memories, reminders, conversations. This
 * file carries none of that. It carries how Sentinel behaves:
 *
 *   voice     the reply language, and whether Sentinel listens for its name
 *   quiet     the "talk to me first" switch (which also governs focus mode —
 *             focus mode itself is detected, it has no settings of its own),
 *             quiet hours and the daily briefing schedule
 *   features  every permission switch and the other feature toggles
 *   macros    macro definitions: names and ordered steps
 *
 * Sensitive values are structurally separate. They can only ever appear in
 * `secrets`, and that section is written only when the user explicitly asks
 * for it: the device link (a sign-in token), TURN relay credentials, the
 * microphone device id, and whatever macros type (it may be a password — the
 * public section keeps the step and drops its text). Nothing in `settings`
 * has room for any of them.
 *
 * Never in the file, opted in or not: the VS Code pairing key (pair again on
 * the new PC), the server address (changing it has its own confirmation),
 * first-run state, macro run history and approvals, and this PC's logs.
 *
 * VERSIONING. `version` is bumped by every change to this shape.
 * `minReaderVersion` is the oldest reader that can still use the file safely:
 * an additive change leaves it alone, a change older readers would
 * misunderstand raises it. A reader therefore meets three cases:
 *
 *   older file    converted one version at a time by `SETTINGS_BUNDLE_MIGRATIONS`
 *                 and then held to today's rules; refused if a step is missing
 *   same version  strict — anything unknown or invalid rejects the whole file
 *   newer file    refused outright if it declares a `minReaderVersion` above
 *                 ours; otherwise every field this version does not know, or
 *                 knows under a different shape, is skipped and reported, and
 *                 the rest is used
 *
 * A field that is simply absent always means "leave this PC's value alone".
 *
 * No Node or DOM dependencies: main validates with this, the renderer renders
 * what it returns.
 */
import {
  BACKUP_PERMISSION_KEYS,
  BACKUP_PERMISSION_LABEL,
  isReplyLanguage,
  type BackupPermissionKey,
  type BackupSettings,
} from './backupTypes'
import {
  MACRO_LIMITS,
  describeMacroStep,
  isValidTypeText,
  normalizeMacroNameInput,
  normalizeMacroStep,
  type Macro,
  type MacroStep,
} from './macroTypes'
import { isWallTime, type ProactivePolicy, type QuietHours } from './proactiveTypes'

export const SETTINGS_BUNDLE_FORMAT = 'sentinel-settings' as const
/** Bump on every change to the file's shape. */
export const SETTINGS_BUNDLE_VERSION = 1
/** The oldest reader that can safely use what this version writes. */
export const SETTINGS_BUNDLE_MIN_READER = 1
/** A settings file larger than this is not something Sentinel could have written. */
export const SETTINGS_BUNDLE_MAX_BYTES = 1024 * 1024

// --- Shape -------------------------------------------------------------------

/** `alwaysListening` travels with the voice settings, not with the feature switches. */
export const FEATURE_PERMISSION_KEYS = BACKUP_PERMISSION_KEYS.filter((key) => key !== 'alwaysListening')
export type FeaturePermissionKey = Exclude<BackupPermissionKey, 'alwaysListening'>

/** A `type_text` step as the public section carries it: that it exists, never what it types. */
export interface TypedTextPlaceholder { type: 'type_text' }
export type PortableMacroStep = Exclude<MacroStep, { type: 'type_text' }> | TypedTextPlaceholder

export interface PortableMacro {
  name: string
  steps: PortableMacroStep[]
}

export interface PortableSettings {
  voice?: { language?: string; alwaysListening?: boolean }
  quiet?: {
    proactive?: boolean
    quietHours?: QuietHours
    dailyBriefing?: { enabled: boolean; time: string }
  }
  features?: {
    permissions?: Partial<Record<FeaturePermissionKey, boolean>>
    showWork?: boolean
    confirmActions?: boolean
    conversationHistory?: boolean
  }
  macros?: PortableMacro[]
}

/** The sign-in for this PC and the server it belongs to. A token is only ever valid there. */
export interface DeviceLinkSecret { server: string; token: string }
export interface TurnSecret { urls: string; username?: string; credential?: string }
export interface MicrophoneSecret { deviceId: string; label: string }
/** The text of one `type_text` step, addressed by macro name and step position. */
export interface MacroTextSecret { macro: string; step: number; text: string }

export interface PortableSecrets {
  deviceLink?: DeviceLinkSecret
  turn?: TurnSecret
  microphone?: MicrophoneSecret
  macroText?: MacroTextSecret[]
}

export const SECRET_KEYS = ['deviceLink', 'turn', 'microphone', 'macroText'] as const
export type SecretKey = (typeof SECRET_KEYS)[number]

/** What each sensitive item is, in the words the export warning and the import preview use. */
export const SECRET_LABEL: Record<SecretKey, string> = {
  deviceLink: 'Device link (the sign-in token for this PC)',
  turn: 'TURN relay username and password',
  microphone: 'Microphone choice (a device ID)',
  macroText: 'Text typed by macros',
}

export interface SettingsBundle {
  format: typeof SETTINGS_BUNDLE_FORMAT
  version: number
  minReaderVersion: number
  /** The app that wrote the file. Shown to the user; never used to decide anything. */
  appVersion: string
  exportedAt: number
  includesSecrets: boolean
  settings: PortableSettings
  secrets?: PortableSecrets
  /** `sha256:<hex>` over the canonical form of every other field. */
  checksum: string
}

// --- Field table ---------------------------------------------------------------

export type SettingsSection = 'voice' | 'quiet' | 'features' | 'macros'

export const SETTINGS_SECTION_LABEL: Record<SettingsSection, string> = {
  voice: 'Voice & language',
  quiet: 'Quiet hours & focus',
  features: 'Feature switches',
  macros: 'Macros',
}

interface FieldSpec {
  path: string
  section: Exclude<SettingsSection, 'macros'>
  label: string
  /** Ends the sentence "<label> …" when the value is not usable. */
  problem: string
  valid: (value: unknown) => boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value)

const isBoolean = (value: unknown) => typeof value === 'boolean'
const isQuietHoursValue = (value: unknown) =>
  isRecord(value) && hasOnly(value, ['enabled', 'start', 'end']) &&
  typeof value.enabled === 'boolean' && isWallTime(value.start) && isWallTime(value.end)
const isBriefingValue = (value: unknown) =>
  isRecord(value) && hasOnly(value, ['enabled', 'time']) && typeof value.enabled === 'boolean' && isWallTime(value.time)

const SWITCH = 'must be on or off'

/** Every non-macro setting the file can carry, by its path inside `settings`. */
export const SETTINGS_FIELDS: readonly FieldSpec[] = [
  { path: 'voice.language', section: 'voice', label: 'Reply language', problem: 'is not a language tag', valid: isReplyLanguage },
  { path: 'voice.alwaysListening', section: 'voice', label: BACKUP_PERMISSION_LABEL.alwaysListening, problem: SWITCH, valid: isBoolean },
  { path: 'quiet.proactive', section: 'quiet', label: 'Let Sentinel talk to me first', problem: SWITCH, valid: isBoolean },
  { path: 'quiet.quietHours', section: 'quiet', label: 'Quiet hours', problem: 'is not a valid schedule', valid: isQuietHoursValue },
  { path: 'quiet.dailyBriefing', section: 'quiet', label: 'Daily briefing', problem: 'is not a valid schedule', valid: isBriefingValue },
  ...FEATURE_PERMISSION_KEYS.map((key): FieldSpec => ({
    path: `features.permissions.${key}`, section: 'features', label: BACKUP_PERMISSION_LABEL[key], problem: SWITCH, valid: isBoolean,
  })),
  { path: 'features.showWork', section: 'features', label: 'Show me the work', problem: SWITCH, valid: isBoolean },
  { path: 'features.confirmActions', section: 'features', label: 'Ask before running desktop actions', problem: SWITCH, valid: isBoolean },
  { path: 'features.conversationHistory', section: 'features', label: 'Keep a searchable history of conversations', problem: SWITCH, valid: isBoolean },
]

type SpecTree = { [key: string]: FieldSpec | SpecTree }
const isLeaf = (node: FieldSpec | SpecTree): node is FieldSpec => typeof (node as FieldSpec).valid === 'function'

const SPEC_TREE: SpecTree = (() => {
  const root: SpecTree = {}
  for (const field of SETTINGS_FIELDS) {
    const parts = field.path.split('.')
    let node = root
    for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as SpecTree
    node[parts[parts.length - 1]] = field
  }
  return root
})()

// --- Reading -------------------------------------------------------------------

/** One thing in the file that was not used, and why. */
export interface SkippedField {
  path: string
  label: string
  reason: string
}

export type BundleCompatibility = 'current' | 'older' | 'newer'

export interface BundleContents {
  /** The version the file was written as. */
  version: number
  appVersion: string
  exportedAt: number
  compatibility: BundleCompatibility
  /** Validated values by field path. A path that is absent keeps this PC's value. */
  values: Record<string, unknown>
  /** null when the file has no macros section at all. */
  macros: PortableMacro[] | null
  /** Only the entries that validated. Empty when the file carries nothing sensitive. */
  secrets: PortableSecrets
  /** Fields from a newer version that were left out. Always empty for a same-version file. */
  skipped: SkippedField[]
}

export type BundleReadResult = { ok: true; contents: BundleContents } | { ok: false; error: string }

/** Converts a file written as version N into version N + 1. Keyed by N. */
export type BundleMigration = (file: Record<string, unknown>) => Record<string, unknown>

/**
 * Empty because version 1 is the first: there is nothing older to convert.
 * The next change to this file's shape adds `1: (file) => …` here.
 */
export const SETTINGS_BUNDLE_MIGRATIONS: Readonly<Record<number, BundleMigration>> = {}

export interface BundleReadOptions {
  /** The version this reader understands. Overridable so the conversion path can be exercised. */
  current?: number
  migrations?: Readonly<Record<number, BundleMigration>>
}

const NOT_IMPORTED = 'Nothing was imported.'
const ENVELOPE_KEYS = ['format', 'version', 'minReaderVersion', 'appVersion', 'exportedAt', 'includesSecrets', 'settings', 'secrets', 'checksum']
const SETTINGS_KEYS = ['voice', 'quiet', 'features', 'macros']
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/

const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value < 1_000_000

const boundedText = (value: unknown, max: number, min = 0): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max && !CONTROL.test(value)

/** A bare http(s) origin, exactly as main stores the server address. */
export const isServerOrigin = (value: unknown): value is string =>
  boundedText(value, 300, 8) && /^https?:\/\/[^\s/?#@]+$/i.test(value)

/** Each sensitive value, rebuilt from its known fields only, or null when it is not one. */
export function parseDeviceLinkSecret(value: unknown): DeviceLinkSecret | null {
  if (!isRecord(value) || !hasOnly(value, ['server', 'token']) || !isServerOrigin(value.server)) return null
  const token = value.token
  if (!boundedText(token, 4096, 1) || token.trim() !== token) return null
  return { server: value.server, token }
}

export function parseTurnSecret(value: unknown): TurnSecret | null {
  if (!isRecord(value) || !Object.keys(value).every((key) => ['urls', 'username', 'credential'].includes(key))) return null
  const { urls, username, credential } = value
  if (!boundedText(urls, 500, 1) || urls.trim() === '') return null
  if (username !== undefined && !boundedText(username, 500)) return null
  if (credential !== undefined && !boundedText(credential, 500)) return null
  return { urls, ...(username !== undefined ? { username } : {}), ...(credential !== undefined ? { credential } : {}) }
}

export function parseMicrophoneSecret(value: unknown): MicrophoneSecret | null {
  if (!isRecord(value) || !hasOnly(value, ['deviceId', 'label'])) return null
  const { deviceId, label } = value
  return boundedText(deviceId, 300, 1) && boundedText(label, 300) ? { deviceId, label } : null
}

class Rejected extends Error {}

/** The macro-name comparison the macro store uses to refuse a duplicate. */
export const macroNameKey = (name: string) => name.toLowerCase()

/**
 * Read a parsed settings file into validated contents.
 *
 * The caller has already checked that the file is JSON, is an object, and
 * that its checksum matches — this decides what its fields mean to THIS
 * version of Sentinel. It never throws.
 */
export function readSettingsBundle(input: unknown, options: BundleReadOptions = {}): BundleReadResult {
  const current = options.current ?? SETTINGS_BUNDLE_VERSION
  const migrations = options.migrations ?? SETTINGS_BUNDLE_MIGRATIONS
  const invalid = (what: string): BundleReadResult => ({ ok: false, error: `That settings file is not valid: ${what}. ${NOT_IMPORTED}` })

  if (!isRecord(input) || input.format !== SETTINGS_BUNDLE_FORMAT) {
    return { ok: false, error: `That file is not a Sentinel settings file. ${NOT_IMPORTED}` }
  }
  const written = input.version
  if (!isVersion(written)) return invalid('it does not say which format version it is')
  const minReader = input.minReaderVersion
  if (!isVersion(minReader) || minReader > written) return invalid('its format version information is inconsistent')

  let file = input
  let compatibility: BundleCompatibility = 'current'
  if (written > current) {
    if (minReader > current) {
      return {
        ok: false,
        error:
          `That settings file was written by a newer version of Sentinel (format ${written}) and cannot be read safely by this one, ` +
          `which understands format ${current}. Update Sentinel on this PC, then import it again. ${NOT_IMPORTED}`,
      }
    }
    compatibility = 'newer'
  } else if (written < current) {
    compatibility = 'older'
    const tooOld: BundleReadResult = {
      ok: false,
      error:
        `That settings file was written by an older version of Sentinel (format ${written}) that this version can no longer convert. ` +
        `Export the settings again from an up-to-date Sentinel. ${NOT_IMPORTED}`,
    }
    for (let version = written; version < current; version++) {
      const migrate = Object.prototype.hasOwnProperty.call(migrations, version) ? migrations[version] : undefined
      if (!migrate) return tooOld
      try {
        // Each step gets its own copy: a conversion that fails halfway must not leave a half-converted file behind.
        const next: unknown = migrate(JSON.parse(JSON.stringify(file)) as Record<string, unknown>)
        if (!isRecord(next)) return tooOld
        file = next
      } catch {
        return tooOld
      }
    }
  }

  // A newer file is read leniently: what this version cannot use is set aside
  // and reported. Any other file was written to rules this version knows in
  // full, so anything unexpected means damage or a hand edit and rejects it.
  const lenient = compatibility === 'newer'
  const skipped: SkippedField[] = []
  const fail = (path: string, label: string, reason: string): void => {
    if (!lenient) throw new Rejected(`${label} ${reason}`)
    skipped.push({ path, label, reason })
  }
  const unknown = (path: string) => fail(path, `“${path}”`, 'is not a setting this version of Sentinel knows')

  try {
    for (const key of Object.keys(file)) {
      if (!ENVELOPE_KEYS.includes(key)) unknown(key)
    }
    if (typeof file.exportedAt !== 'number' || !Number.isFinite(file.exportedAt)) return invalid('it does not say when it was made')
    const settings = file.settings
    if (!isRecord(settings)) return invalid('it has no settings section')

    // Plain settings.
    const values: Record<string, unknown> = {}
    const walk = (node: Record<string, unknown>, tree: SpecTree, prefix: string): void => {
      for (const [key, value] of Object.entries(node)) {
        const path = prefix ? `${prefix}.${key}` : key
        const spec = Object.prototype.hasOwnProperty.call(tree, key) ? tree[key] : undefined
        if (!spec) unknown(path)
        else if (isLeaf(spec)) {
          if (spec.valid(value)) values[path] = value
          else fail(path, `“${spec.label}”`, spec.problem)
        } else if (isRecord(value)) walk(value, spec, path)
        else fail(path, `“${path}”`, 'is not a group of settings')
      }
    }
    const plain: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(settings)) {
      if (key === 'macros') continue
      if (SETTINGS_KEYS.includes(key)) plain[key] = value
      else unknown(`settings.${key}`)
    }
    walk(plain, SPEC_TREE, '')
    // The one rule that spans two switches. Watching without looking is a
    // state the app never produces, so a file that asks for it is refused.
    if (values['features.permissions.watchScreen'] === true && values['features.permissions.seeScreen'] === false) {
      fail(
        'features.permissions.watchScreen',
        `“${BACKUP_PERMISSION_LABEL.watchScreen}”`,
        `is on while “${BACKUP_PERMISSION_LABEL.seeScreen}” is off`,
      )
      delete values['features.permissions.watchScreen']
    }

    // Macros.
    let macros: PortableMacro[] | null = null
    if ('macros' in settings) {
      if (!Array.isArray(settings.macros)) fail('settings.macros', 'the macros section', 'is not a list')
      else {
        macros = []
        const names = new Set<string>()
        if (settings.macros.length > MACRO_LIMITS.macros) {
          fail('settings.macros', 'the macros section', `holds ${settings.macros.length} macros; Sentinel keeps at most ${MACRO_LIMITS.macros}`)
        }
        for (const [index, raw] of settings.macros.slice(0, MACRO_LIMITS.macros).entries()) {
          const where = `settings.macros[${index}]`
          const read = readPortableMacro(raw)
          if (typeof read === 'string') { fail(where, macroLabel(raw, index), read); continue }
          if (names.has(macroNameKey(read.macro.name))) { fail(where, `the macro “${read.macro.name}”`, 'appears twice'); continue }
          for (const extra of read.extraKeys) fail(`${where}.${extra}`, `“${extra}” on the macro “${read.macro.name}”`, 'is not something this version of Sentinel knows')
          names.add(macroNameKey(read.macro.name))
          macros.push(read.macro)
        }
      }
    }

    // Secrets.
    const secrets: PortableSecrets = {}
    if ('secrets' in file) {
      const raw = file.secrets
      if (!isRecord(raw)) fail('secrets', 'the credentials section', 'is not a group of values')
      else {
        for (const key of Object.keys(raw)) {
          if (!(SECRET_KEYS as readonly string[]).includes(key)) unknown(`secrets.${key}`)
        }
        if ('deviceLink' in raw) {
          const link = parseDeviceLinkSecret(raw.deviceLink)
          if (link) secrets.deviceLink = link
          else fail('secrets.deviceLink', 'the device link', 'is not a server address and a token')
        }
        if ('turn' in raw) {
          const turn = parseTurnSecret(raw.turn)
          if (turn) secrets.turn = turn
          else fail('secrets.turn', 'the TURN relay', 'is not a relay address with an optional username and password')
        }
        if ('microphone' in raw) {
          const mic = parseMicrophoneSecret(raw.microphone)
          if (mic) secrets.microphone = mic
          else fail('secrets.microphone', 'the microphone choice', 'is not a device ID and a name')
        }
        if ('macroText' in raw) {
          if (!Array.isArray(raw.macroText) || raw.macroText.length > MACRO_LIMITS.macros * MACRO_LIMITS.steps) {
            fail('secrets.macroText', 'the text typed by macros', 'is not a list')
          } else {
            const texts: MacroTextSecret[] = []
            const seen = new Set<string>()
            for (const [index, entry] of raw.macroText.entries()) {
              const where = `secrets.macroText[${index}]`
              const { macro: macroName, step: stepIndex, text } = isRecord(entry) ? entry : ({} as Record<string, unknown>)
              if (!isRecord(entry) || !hasOnly(entry, ['macro', 'step', 'text']) || typeof macroName !== 'string' ||
                  typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || !isValidTypeText(text)) {
                fail(where, `typed text ${index + 1}`, 'is not text a macro could type')
                continue
              }
              // Text can only fill a step the public section left empty: it can
              // never add a step, or reach a macro the file does not define.
              const target = macros?.find((m) => macroNameKey(m.name) === macroNameKey(macroName))
              const id = `${macroNameKey(macroName)}#${stepIndex}`
              if (!target || target.steps[stepIndex]?.type !== 'type_text' || seen.has(id)) {
                fail(where, `typed text ${index + 1}`, 'does not belong to a typed-text step in this file')
                continue
              }
              seen.add(id)
              texts.push({ macro: target.name, step: stepIndex, text: text.trim() })
            }
            if (texts.length) secrets.macroText = texts
          }
        }
      }
    }
    const hasSecrets = Object.keys(secrets).length > 0
    if (!lenient && (typeof file.includesSecrets !== 'boolean' || file.includesSecrets !== hasSecrets)) {
      return invalid('what it says about credentials does not match what it holds')
    }

    return {
      ok: true,
      contents: {
        version: written,
        appVersion: boundedText(file.appVersion, 40) ? file.appVersion : '',
        exportedAt: file.exportedAt,
        compatibility,
        values,
        macros,
        secrets,
        skipped,
      },
    }
  } catch (err) {
    if (err instanceof Rejected) return invalid(err.message)
    return invalid('it could not be read')
  }
}

const macroLabel = (raw: unknown, index: number) =>
  isRecord(raw) && typeof raw.name === 'string' && normalizeMacroNameInput(raw.name)
    ? `the macro “${normalizeMacroNameInput(raw.name)}”`
    : `macro ${index + 1}`

/** A macro from the file, or the reason it cannot be used. */
function readPortableMacro(raw: unknown): { macro: PortableMacro; extraKeys: string[] } | string {
  if (!isRecord(raw)) return 'is not a macro'
  const name = normalizeMacroNameInput(raw.name)
  if (!name) return 'has no usable name'
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MACRO_LIMITS.steps) {
    return `must have between 1 and ${MACRO_LIMITS.steps} steps`
  }
  const steps: PortableMacroStep[] = []
  for (const [index, item] of raw.steps.entries()) {
    if (isRecord(item) && item.type === 'type_text') {
      // The public section never carries what is typed. A file that puts text
      // here is not one Sentinel wrote, and is not allowed to slip it past the
      // credentials opt-in.
      if (Object.keys(item).length !== 1) return `has typed text outside the credentials section (step ${index + 1})`
      steps.push({ type: 'type_text' })
      continue
    }
    const step = normalizeMacroStep(item)
    if (!step || step.type === 'type_text') return `has a step this version of Sentinel cannot run (step ${index + 1})`
    steps.push(step)
  }
  return { macro: { name, steps }, extraKeys: Object.keys(raw).filter((key) => key !== 'name' && key !== 'steps') }
}

// --- Writing ---------------------------------------------------------------------

/** The three plain sections, from the state they are stored as on a PC. */
export function portableSettingsFrom(settings: BackupSettings, policy: ProactivePolicy): Required<Omit<PortableSettings, 'macros'>> {
  const permissions = {} as Record<FeaturePermissionKey, boolean>
  for (const key of FEATURE_PERMISSION_KEYS) permissions[key] = settings.permissions[key] === true
  return {
    voice: { language: settings.language, alwaysListening: settings.permissions.alwaysListening === true },
    quiet: {
      proactive: policy.enabled,
      quietHours: { enabled: policy.quietHours.enabled, start: policy.quietHours.start, end: policy.quietHours.end },
      dailyBriefing: { enabled: settings.dailyBriefing.enabled, time: settings.dailyBriefing.time },
    },
    features: {
      permissions,
      showWork: settings.showWork,
      confirmActions: settings.confirmActions,
      conversationHistory: settings.conversationHistory,
    },
  }
}

/**
 * Macro definitions with everything typed taken out and handed back
 * separately. Ids, run history and approvals stay behind: a macro that arrives
 * from a file is a new macro, and asks before its first run like any other.
 */
export function portableMacros(macros: readonly Macro[]): { macros: PortableMacro[]; texts: MacroTextSecret[] } {
  const texts: MacroTextSecret[] = []
  const portable = macros.map((macro): PortableMacro => ({
    name: macro.name,
    steps: macro.steps.map((step, index): PortableMacroStep => {
      if (step.type !== 'type_text') return { ...step, ...(step.type === 'run_command' ? { args: { ...step.args } } : {}) } as PortableMacroStep
      texts.push({ macro: macro.name, step: index, text: step.text })
      return { type: 'type_text' }
    }),
  }))
  return { macros: portable, texts }
}

/**
 * The runnable steps of a macro from a file: each placeholder filled from
 * `texts` when its text is available, and dropped (and counted) when it is not.
 */
export function restoreMacroSteps(macro: PortableMacro, texts: readonly MacroTextSecret[]): { steps: MacroStep[]; leftOut: number } {
  const steps: MacroStep[] = []
  let leftOut = 0
  macro.steps.forEach((step, index) => {
    if (step.type !== 'type_text') { steps.push(step); return }
    const text = texts.find((t) => macroNameKey(t.macro) === macroNameKey(macro.name) && t.step === index)
    if (text) steps.push({ type: 'type_text', text: text.text })
    else leftOut++
  })
  return { steps, leftOut }
}

// --- Resolving and comparing -------------------------------------------------------

export interface PortableState {
  settings: BackupSettings
  policy: ProactivePolicy
}

const get = (values: Record<string, unknown>, path: string): unknown =>
  Object.prototype.hasOwnProperty.call(values, path) ? values[path] : undefined

/**
 * What this PC's settings become when a file's values are laid over them.
 * Anything the file does not carry keeps its current value.
 */
export function resolvePortableState(current: PortableState, values: Record<string, unknown>): { target: PortableState; skipped: SkippedField[] } {
  const skipped: SkippedField[] = []
  const pick = <T,>(path: string, fallback: T): T => (get(values, path) === undefined ? fallback : (get(values, path) as T))

  const permissions = { ...current.settings.permissions }
  permissions.alwaysListening = pick('voice.alwaysListening', permissions.alwaysListening)
  for (const key of FEATURE_PERMISSION_KEYS) permissions[key] = pick(`features.permissions.${key}`, permissions[key])

  if (permissions.watchScreen && !permissions.seeScreen) {
    if (get(values, 'features.permissions.seeScreen') === false) {
      // The file turns looking off; watching cannot outlive it.
      permissions.watchScreen = false
    } else {
      // The file turns watching on, but looking is off on this PC and the file
      // says nothing about it. Granting it on the file's behalf is not ours to do.
      permissions.watchScreen = false
      skipped.push({
        path: 'features.permissions.watchScreen',
        label: `“${BACKUP_PERMISSION_LABEL.watchScreen}”`,
        reason: `needs “${BACKUP_PERMISSION_LABEL.seeScreen}”, which is off on this PC`,
      })
    }
  }

  const briefing = pick('quiet.dailyBriefing', current.settings.dailyBriefing)
  const quietHours = pick('quiet.quietHours', current.policy.quietHours)
  return {
    target: {
      settings: {
        permissions,
        showWork: pick('features.showWork', current.settings.showWork),
        confirmActions: pick('features.confirmActions', current.settings.confirmActions),
        conversationHistory: pick('features.conversationHistory', current.settings.conversationHistory),
        dailyBriefing: { enabled: briefing.enabled, time: briefing.time },
        language: pick('voice.language', current.settings.language),
      },
      policy: {
        enabled: pick('quiet.proactive', current.policy.enabled),
        quietHours: { enabled: quietHours.enabled, start: quietHours.start, end: quietHours.end },
      },
    },
    skipped,
  }
}

export interface TransferSettingChange {
  key: string
  section: Exclude<SettingsSection, 'macros'>
  label: string
  from: string
  to: string
  /** True when this turns on something Sentinel cannot do on this PC right now. */
  grants: boolean
}

const onOff = (value: boolean) => (value ? 'on' : 'off')
const language = (tag: string) => (tag === '' ? 'follows the system' : tag)

/** Every setting that differs between two states, in the order Settings lists them. */
export function diffPortableState(from: PortableState, to: PortableState): TransferSettingChange[] {
  const changes: TransferSettingChange[] = []
  const compare = (key: string, section: TransferSettingChange['section'], label: string, a: string, b: string, grants = false) => {
    if (a !== b) changes.push({ key, section, label, from: a, to: b, grants })
  }
  const toggle = (key: string, section: TransferSettingChange['section'], label: string, a: boolean, b: boolean, grantable = false) =>
    compare(key, section, label, onOff(a), onOff(b), grantable && !a && b)

  compare('voice.language', 'voice', 'Reply language', language(from.settings.language), language(to.settings.language))
  toggle('voice.alwaysListening', 'voice', BACKUP_PERMISSION_LABEL.alwaysListening, from.settings.permissions.alwaysListening, to.settings.permissions.alwaysListening, true)

  toggle('quiet.proactive', 'quiet', 'Let Sentinel talk to me first', from.policy.enabled, to.policy.enabled, true)
  toggle('quiet.quietHours.enabled', 'quiet', 'Quiet hours', from.policy.quietHours.enabled, to.policy.quietHours.enabled)
  compare('quiet.quietHours.start', 'quiet', 'Quiet hours start', from.policy.quietHours.start, to.policy.quietHours.start)
  compare('quiet.quietHours.end', 'quiet', 'Quiet hours end', from.policy.quietHours.end, to.policy.quietHours.end)
  toggle('quiet.dailyBriefing.enabled', 'quiet', 'Daily briefing', from.settings.dailyBriefing.enabled, to.settings.dailyBriefing.enabled)
  compare('quiet.dailyBriefing.time', 'quiet', 'Daily briefing time', from.settings.dailyBriefing.time, to.settings.dailyBriefing.time)

  for (const key of FEATURE_PERMISSION_KEYS) {
    toggle(`features.permissions.${key}`, 'features', BACKUP_PERMISSION_LABEL[key], from.settings.permissions[key], to.settings.permissions[key], true)
  }
  toggle('features.showWork', 'features', 'Show me the work', from.settings.showWork, to.settings.showWork)
  toggle('features.confirmActions', 'features', 'Ask before running desktop actions', from.settings.confirmActions, to.settings.confirmActions)
  toggle('features.conversationHistory', 'features', 'Keep a searchable history of conversations', from.settings.conversationHistory, to.settings.conversationHistory)
  return changes
}

/** How many individually comparable settings there are — what "N already match" is counted against. */
export const COMPARABLE_SETTINGS = FEATURE_PERMISSION_KEYS.length + 11

// --- The plan a preview shows -----------------------------------------------------

export type MacroChangeAction =
  /** Not on this PC: will be added. */
  | 'add'
  /** On this PC with different steps: its steps will be replaced. */
  | 'replace'
  /** On this PC with the same steps. */
  | 'unchanged'
  /** On this PC, and the file's copy is missing typed text — this PC's copy is kept. */
  | 'kept'
  /** Nothing left to add once the typed text is taken out. */
  | 'empty'
  /** This PC already holds the maximum number of macros. */
  | 'no-room'

export interface MacroChange {
  name: string
  action: MacroChangeAction
  /** One line per step that will exist after the import. Typed text is a character count. */
  steps: string[]
  /** Typed-text steps the file does not carry text for. */
  leftOut: number
  detail: string
}

export type SecretChangeAction = 'set' | 'replace' | 'same' | 'rejected'

export interface SecretChange {
  key: SecretKey
  label: string
  action: SecretChangeAction
  /** What will happen, in words. Never a value. */
  detail: string
}

export interface TransferPlan {
  settings: TransferSettingChange[]
  macros: MacroChange[]
  /** Empty in the plan that leaves the file's credentials alone. */
  secrets: SecretChange[]
  unchangedSettings: number
  summary: string
}

/** What the renderer holds that main cannot see: its preferences, and the credentials kept in its storage. */
export interface TransferLocalState {
  settings: BackupSettings
  turn: TurnSecret | null
  microphone: MicrophoneSecret | null
}

export interface SettingsExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  /** Labels of the sensitive items written to the file. Empty unless they were asked for. */
  included?: string[]
  /** Labels of the sensitive items this PC has that were left out. */
  leftOut?: string[]
  macros?: number
  error?: string
}

export type SettingsImportPreview =
  | {
      ok: true
      token: string
      fileName: string
      exportedAt: number
      appVersion: string
      formatVersion: number
      compatibility: BundleCompatibility
      /** '' for a file of this version; otherwise what was done about the difference. */
      versionNote: string
      skipped: SkippedField[]
      /** Settings the file does not carry, which stay as they are. */
      notInFile: number
      /** Labels of the sensitive items the file holds. Empty when it holds none. */
      secretLabels: string[]
      /** What importing does when the file's credentials are left alone. */
      plan: TransferPlan
      /** What importing does when they are applied too. null when the file holds none. */
      planWithSecrets: TransferPlan | null
      /**
       * The renderer's half: its preferences as they will be. A preview carries
       * no credential of any kind — the ones the renderer stores arrive with
       * the result of an import that asked for them (`SettingsImportResult.renderer`).
       */
      apply: { settings: BackupSettings }
    }
  | { ok: false; canceled?: boolean; error: string }

export interface SettingsImportResult {
  ok: boolean
  canceled?: boolean
  applied?: { settings: number; macrosAdded: number; macrosReplaced: number; secrets: SecretKey[] }
  /**
   * The credentials the renderer keeps in its own storage, for it to store now.
   * Present only when the import was confirmed with the file's credentials and
   * the plan changes them; main has already applied everything else.
   */
  renderer?: { turn?: TurnSecret; microphone?: MicrophoneSecret }
  error?: string
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

export function describeTransferPlan(plan: Pick<TransferPlan, 'settings' | 'macros' | 'secrets'>): string {
  const added = plan.macros.filter((m) => m.action === 'add').length
  const replaced = plan.macros.filter((m) => m.action === 'replace').length
  const secrets = plan.secrets.filter((s) => s.action === 'set' || s.action === 'replace').length
  const clauses: string[] = []
  if (plan.settings.length) clauses.push(`change ${plural(plan.settings.length, 'setting', 'settings')}`)
  if (added) clauses.push(`add ${plural(added, 'macro', 'macros')}`)
  if (replaced) clauses.push(`replace the steps of ${plural(replaced, 'macro', 'macros')}`)
  if (secrets) clauses.push(`apply ${plural(secrets, 'credential', 'credentials')}`)
  if (clauses.length === 0) return 'This file matches what is already on this PC — nothing will change.'
  const last = clauses.pop()!
  return `This will ${clauses.length ? `${clauses.join(', ')} and ${last}` : last}. Nothing will be deleted.`
}

/** One line per step, for the preview. A placeholder says so; typed text is never shown. */
export function describePortableSteps(steps: readonly MacroStep[]): string[] {
  return steps.map((step) => describeMacroStep(step))
}
