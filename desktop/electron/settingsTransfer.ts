import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { BACKUP_FORMAT, CLOSED_POLICY, canonicalJson, parseBackupSettings } from '../../shared/backupTypes'
import { MACRO_LIMITS, macroStepsHash, normalizeMacroSteps, type Macro, type MacroStep } from '../../shared/macroTypes'
import type { ProactivePolicy } from '../../shared/proactiveTypes'
import {
  COMPARABLE_SETTINGS,
  SECRET_LABEL,
  SETTINGS_BUNDLE_FORMAT,
  SETTINGS_BUNDLE_MAX_BYTES,
  SETTINGS_BUNDLE_MIN_READER,
  SETTINGS_BUNDLE_VERSION,
  SETTINGS_FIELDS,
  describePortableSteps,
  describeTransferPlan,
  diffPortableState,
  macroNameKey,
  parseMicrophoneSecret,
  parseTurnSecret,
  portableMacros,
  portableSettingsFrom,
  readSettingsBundle,
  resolvePortableState,
  restoreMacroSteps,
  type BundleContents,
  type BundleMigration,
  type MacroChange,
  type MacroTextSecret,
  type PortableMacro,
  type PortableSecrets,
  type PortableState,
  type SecretChange,
  type SecretKey,
  type SettingsBundle,
  type SettingsExportResult,
  type SettingsImportPreview,
  type SettingsImportResult,
  type TransferLocalState,
  type TransferPlan,
} from '../../shared/settingsBundleTypes'
import { readPolicyStrict, sha256, writeAtomic } from './backup'

/**
 * Settings export and import, as the main process owns it — the way a setup
 * moves to a new PC. (Backup and restore, next door in `backup.ts`, is the
 * way what Sentinel remembers survives a disaster. They share no file format.)
 *
 * What holds everywhere in this file:
 *
 *  1. Nothing sensitive is written unless it was asked for. The renderer may
 *     hand over everything it stores; what reaches the file is decided here,
 *     and without the opt-in the device token is not even read.
 *  2. A file is validated whole — size, JSON, format, checksum, version, then
 *     every field — before anything is planned, and nothing is applied until
 *     the user has seen the plan. The plan is recomputed at the moment of
 *     applying; if this PC changed in between, the import is refused.
 *  3. A file's credentials are never applied by default. Importing them is a
 *     second, separate choice, and the plan says what each one would do. A
 *     preview carries none of them: the two the renderer stores are handed
 *     over only by an import that asked for them and succeeded, and the
 *     device token and macro text never leave this process.
 *  4. Applying is all-or-nothing: what was there is put back if a step fails.
 *  5. A macro that arrives from a file is a new macro. It carries no approval
 *     and no run history, so it asks before its first run on this PC.
 *
 * The checksum is an integrity check, not a signature — it catches damage and
 * hand edits, not a deliberate forgery. That is why every change is shown
 * before it is applied, why credentials need their own opt-in, and why a
 * device link is only accepted for the server this PC already uses.
 */

export class TransferError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransferError'
  }
}

/** How long a preview stays valid. */
const PENDING_TTL_MS = 10 * 60_000
const NOT_IMPORTED = 'Nothing was imported.'

export interface SettingsTransferDeps {
  appVersion: () => string
  /** `proactive.json` — read strictly here, written through `policy.save`. */
  policyFile: () => string
  policy: { save: (value: unknown) => boolean }
  macros: {
    readStrict: () => Macro[]
    replaceAll: (list: Macro[]) => void
  }
  /**
   * The device token vault. On export, `read` is called only after the opt-in.
   * On import it is called only to compare with, or put back, the token this
   * PC already holds — never to hand it anywhere.
   */
  deviceLink: {
    server: () => string
    present: () => boolean
    read: () => string | null
    save: (token: string) => boolean
    clear: () => void
  }
  now?: () => number
  token?: () => string
  id?: () => string
  /** The format version this build reads, and how it converts older ones. Injectable for tests. */
  currentVersion?: number
  migrations?: Readonly<Record<number, BundleMigration>>
}

/** The native prompts an export or import may need. Main supplies dialogs; tests supply answers. */
export interface ExportPrompts {
  /** "This file will contain …" — asked only when something sensitive would be written. */
  confirmSecrets: (labels: string[]) => Promise<boolean>
  choosePath: (suggestedName: string) => Promise<string | null>
}

export interface ImportPrompts {
  confirmDeviceLink: (info: { server: string; replaces: boolean }) => Promise<boolean>
}

interface PcState {
  policy: ProactivePolicy | null
  macros: Macro[]
  server: string
  linked: boolean
}

interface MacroOps {
  adds: Array<{ name: string; steps: MacroStep[] }>
  replaces: Array<{ id: string; steps: MacroStep[] }>
}

interface Variant {
  plan: TransferPlan
  macros: MacroOps
  /** Set when the device link in the file would be stored on this PC. */
  link: { token: string; replaces: boolean } | null
  secrets: SecretKey[]
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err))
const asSentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What the renderer handed over, rebuilt from known fields. null when its preferences are unusable. */
function parseLocal(raw: unknown): TransferLocalState | null {
  if (!isRecord(raw)) return null
  const settings = parseBackupSettings(raw.settings)
  if (!settings) return null
  return { settings, turn: parseTurnSecret(raw.turn), microphone: parseMicrophoneSecret(raw.microphone) }
}

export function createSettingsTransfer(deps: SettingsTransferDeps) {
  const now = deps.now ?? Date.now
  const newToken = deps.token ?? (() => randomBytes(16).toString('hex'))
  const newId = deps.id ?? randomUUID
  const readOptions = { current: deps.currentVersion ?? SETTINGS_BUNDLE_VERSION, migrations: deps.migrations }

  let pending: {
    token: string
    contents: BundleContents
    local: TransferLocalState
    fingerprint: string
    expiresAt: number
  } | null = null

  /** Strict: a file this PC cannot fully read is never exported from, merged into or replaced. */
  function pcState(): PcState {
    let macros: Macro[]
    try { macros = deps.macros.readStrict() } catch { throw new TransferError("this PC's macros could not be read") }
    return { policy: readPolicyStrict(deps.policyFile()), macros, server: deps.deviceLink.server(), linked: deps.deviceLink.present() }
  }

  /** The labels of every sensitive thing this PC holds — what an export would include, or leave out. */
  function sensitiveHere(local: TransferLocalState, pc: PcState, texts: readonly MacroTextSecret[]): string[] {
    const labels: string[] = []
    if (pc.linked) labels.push(SECRET_LABEL.deviceLink)
    if (local.turn) labels.push(SECRET_LABEL.turn)
    if (local.microphone) labels.push(SECRET_LABEL.microphone)
    if (texts.length) labels.push(SECRET_LABEL.macroText)
    return labels
  }

  function bundleFor(localRaw: unknown, includeSecrets: boolean) {
    const local = parseLocal(localRaw)
    if (!local) throw new TransferError("this PC's preferences could not be read")
    const pc = pcState()
    const { macros, texts } = portableMacros(pc.macros)
    const sensitive = sensitiveHere(local, pc, texts)

    const secrets: PortableSecrets = {}
    if (includeSecrets) {
      // The only place the device token is read for a file — and only here, after the opt-in.
      const token = pc.linked ? deps.deviceLink.read() : null
      if (pc.linked && !token) throw new TransferError("this PC's device link could not be read from secure storage")
      if (token) secrets.deviceLink = { server: pc.server, token }
      if (local.turn) secrets.turn = local.turn
      if (local.microphone) secrets.microphone = local.microphone
      if (texts.length) secrets.macroText = texts
    }
    const hasSecrets = Object.keys(secrets).length > 0
    const body = {
      format: SETTINGS_BUNDLE_FORMAT,
      version: SETTINGS_BUNDLE_VERSION,
      minReaderVersion: SETTINGS_BUNDLE_MIN_READER,
      appVersion: deps.appVersion().slice(0, 40),
      exportedAt: now(),
      includesSecrets: hasSecrets,
      settings: { ...portableSettingsFrom(local.settings, pc.policy ?? CLOSED_POLICY), macros },
      ...(hasSecrets ? { secrets } : {}),
    }
    const bundle: SettingsBundle = { ...body, checksum: `sha256:${sha256(canonicalJson(body))}` }
    // Never write a file this same build would refuse to read back.
    const check = readSettingsBundle(JSON.parse(JSON.stringify(bundle)))
    if (!check.ok) throw new TransferError("this PC's settings could not be written in a form Sentinel can read back")
    return { bundle, included: hasSecrets ? sensitive : [], leftOut: hasSecrets ? [] : sensitive, macros: macros.length }
  }

  function planMacros(incoming: readonly PortableMacro[], texts: readonly MacroTextSecret[], local: readonly Macro[]) {
    const changes: MacroChange[] = []
    const ops: MacroOps = { adds: [], replaces: [] }
    let room = Math.max(0, MACRO_LIMITS.macros - local.length)
    for (const macro of incoming) {
      const restored = restoreMacroSteps(macro, texts)
      const steps = normalizeMacroSteps(restored.steps)
      const { leftOut } = restored
      const existing = local.find((m) => macroNameKey(m.name) === macroNameKey(macro.name))
      const change = (action: MacroChange['action'], detail: string, shown: readonly MacroStep[] = steps ?? []): void => {
        changes.push({ name: existing?.name ?? macro.name, action, steps: describePortableSteps(shown), leftOut, detail })
      }
      const missing = `${plural(leftOut, 'typed-text step is', 'typed-text steps are')} not in this file`

      if (existing) {
        if (leftOut > 0) {
          change('kept', `Already on this PC. ${asSentence(missing)}, so this PC’s copy is kept as it is.`, existing.steps)
        } else if (steps && macroStepsHash(steps) === macroStepsHash(existing.steps)) {
          change('unchanged', 'Already on this PC with the same steps.')
        } else if (steps) {
          ops.replaces.push({ id: existing.id, steps })
          change('replace', `Its ${plural(existing.steps.length, 'step is', 'steps are')} replaced by ${plural(steps.length, 'step', 'steps')} from the file. It will ask again before its next run.`)
        }
      } else if (!steps) {
        change('empty', 'Not added: it only types text, and this file leaves typed text out.')
      } else if (room <= 0) {
        change('no-room', `Not added: this PC already holds the maximum of ${MACRO_LIMITS.macros} macros.`)
      } else {
        room--
        ops.adds.push({ name: macro.name, steps })
        change('add', leftOut > 0
          ? `New, with ${plural(steps.length, 'step', 'steps')}. ${asSentence(missing)} — add ${leftOut === 1 ? 'it' : 'them'} again in Macros. It will ask before its first run.`
          : `New, with ${plural(steps.length, 'step', 'steps')}. It will ask before its first run.`)
      }
    }
    return { changes, ops }
  }

  /** What importing `contents` would do on top of this PC, with and without its credentials. */
  function planAgainst(contents: BundleContents, local: TransferLocalState, pc: PcState) {
    const current: PortableState = { settings: local.settings, policy: pc.policy ?? CLOSED_POLICY }
    const { target, skipped } = resolvePortableState(current, contents.values)
    const settings = diffPortableState(current, target)
    const policyChanged = canonicalJson(current.policy) !== canonicalJson(target.policy)
    const incoming = contents.macros ?? []
    const secrets = contents.secrets

    const variant = (withSecrets: boolean): Variant => {
      const macro = planMacros(incoming, withSecrets ? secrets.macroText ?? [] : [], pc.macros)
      const changes: SecretChange[] = []
      let link: Variant['link'] = null
      if (withSecrets) {
        if (secrets.deviceLink) {
          const { server, token } = secrets.deviceLink
          const add = (action: SecretChange['action'], detail: string) =>
            changes.push({ key: 'deviceLink', label: SECRET_LABEL.deviceLink, action, detail })
          if (server !== pc.server) {
            add('rejected', `Not applied: it belongs to ${server}, and this PC uses ${pc.server}. Change the server address in Settings first, then import again.`)
          } else if (pc.linked && deps.deviceLink.read() === token) {
            add('same', 'This PC is already signed in with it.')
          } else if (pc.linked) {
            link = { token, replaces: true }
            add('replace', 'Replaces the sign-in on this PC with the one in the file.')
          } else {
            link = { token, replaces: false }
            add('set', 'Signs this PC in to your Sentinel account. Unlink the PC it came from: two PCs sharing one link both answer remote commands.')
          }
        }
        if (secrets.turn) {
          const same = local.turn !== null && canonicalJson(local.turn) === canonicalJson(secrets.turn)
          changes.push({
            key: 'turn', label: SECRET_LABEL.turn, action: same ? 'same' : local.turn ? 'replace' : 'set',
            detail: same ? 'This PC already uses this relay.' : local.turn ? 'Replaces the relay saved on this PC.' : 'Saves the relay on this PC.',
          })
        }
        if (secrets.microphone) {
          const same = local.microphone !== null && canonicalJson(local.microphone) === canonicalJson(secrets.microphone)
          changes.push({
            key: 'microphone', label: SECRET_LABEL.microphone, action: same ? 'same' : local.microphone ? 'replace' : 'set',
            detail: same
              ? 'This PC already uses this microphone.'
              : `Chooses “${secrets.microphone.label || 'the microphone in the file'}”. If it is not connected to this PC, Sentinel uses the Windows default and says so.`,
          })
        }
        if (secrets.macroText?.length) {
          changes.push({
            key: 'macroText', label: SECRET_LABEL.macroText, action: 'set',
            detail: `${plural(secrets.macroText.length, 'typed-text step is', 'typed-text steps are')} filled in for the macros listed above.`,
          })
        }
      }
      const parts = { settings, macros: macro.changes, secrets: changes }
      return {
        plan: { ...parts, unchangedSettings: COMPARABLE_SETTINGS - settings.length, summary: describeTransferPlan(parts) },
        macros: macro.ops,
        link,
        secrets: changes.filter((c) => c.action === 'set' || c.action === 'replace').map((c) => c.key),
      }
    }

    const plain = variant(false)
    const withSecrets = Object.keys(secrets).length > 0 ? variant(true) : null
    // Everything either preview showed and everything either apply would do,
    // so a plan that no longer matches this PC is caught before a write.
    const fingerprint = sha256(canonicalJson({ policy: policyChanged ? target.policy : null, plain, withSecrets }))
    return { target, policyChanged, skipped, plain, withSecrets, fingerprint }
  }

  function versionNote(contents: BundleContents, skipped: number): string {
    if (contents.compatibility === 'older') {
      return `Written by an older version of Sentinel (format ${contents.version}). It was converted to the current format before being checked.`
    }
    if (contents.compatibility === 'newer') {
      return skipped
        ? `Written by a newer version of Sentinel (format ${contents.version}). ${asSentence(plural(skipped, 'item', 'items'))} this version does not understand ${skipped === 1 ? 'is' : 'are'} left out and listed below; everything else is used.`
        : `Written by a newer version of Sentinel (format ${contents.version}). Everything in it is understood by this version.`
    }
    return ''
  }

  function inspectText(text: string, localRaw: unknown, fileName: string): SettingsImportPreview {
    if (Buffer.byteLength(text, 'utf8') > SETTINGS_BUNDLE_MAX_BYTES) {
      return { ok: false, error: `That file is too large to be a Sentinel settings file. ${NOT_IMPORTED}` }
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      return { ok: false, error: `That file is not a Sentinel settings file — it is not valid JSON. ${NOT_IMPORTED}` }
    }
    if (isRecord(parsed) && parsed.format === BACKUP_FORMAT) {
      return { ok: false, error: `That is a Sentinel backup, not a settings file. Use “Restore from a backup” under Backup & restore instead. ${NOT_IMPORTED}` }
    }
    if (!isRecord(parsed) || parsed.format !== SETTINGS_BUNDLE_FORMAT) {
      return { ok: false, error: `That file is not a Sentinel settings file. ${NOT_IMPORTED}` }
    }
    // Integrity first, and over the whole file: it does not depend on this
    // version understanding what the fields mean.
    const { checksum, ...body } = parsed
    if (typeof checksum !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(checksum) || checksum !== `sha256:${sha256(canonicalJson(body))}`) {
      return { ok: false, error: `That settings file has been changed or damaged since it was exported. ${NOT_IMPORTED}` }
    }
    const read = readSettingsBundle(parsed, readOptions)
    if (!read.ok) return read
    const { contents } = read

    const local = parseLocal(localRaw)
    if (!local) return { ok: false, error: `This PC's preferences could not be read, so nothing was imported.` }
    let pc: PcState
    try { pc = pcState() } catch (err) {
      return { ok: false, error: `${asSentence(describeError(err))}. ${NOT_IMPORTED}` }
    }
    const computed = planAgainst(contents, local, pc)
    const skipped = [...contents.skipped, ...computed.skipped]
    const notInFile = SETTINGS_FIELDS.filter((field) =>
      !(field.path in contents.values) && !skipped.some((s) => s.path === field.path || field.path.startsWith(`${s.path}.`))).length
    const token = newToken()
    pending = { token, contents, local, fingerprint: computed.fingerprint, expiresAt: now() + PENDING_TTL_MS }
    return {
      ok: true,
      token,
      fileName,
      exportedAt: contents.exportedAt,
      appVersion: contents.appVersion,
      formatVersion: contents.version,
      compatibility: contents.compatibility,
      versionNote: versionNote(contents, contents.skipped.length),
      skipped,
      notInFile,
      secretLabels: (Object.keys(contents.secrets) as SecretKey[]).map((key) => SECRET_LABEL[key]),
      plan: computed.plain.plan,
      planWithSecrets: computed.withSecrets?.plan ?? null,
      // Preferences only. The file's credentials stay in this process until an
      // import that asked for them has gone through (see `apply`).
      apply: { settings: computed.target.settings },
    }
  }

  function exportToFile(file: string, local: unknown, options: { includeSecrets?: boolean } = {}): SettingsExportResult {
    try {
      const { bundle, included, leftOut, macros } = bundleFor(local, options.includeSecrets === true)
      writeAtomic(file, `${JSON.stringify(bundle, null, 2)}\n`)
      return { ok: true, path: file, included, leftOut, macros }
    } catch (err) {
      return { ok: false, error: `No settings file was written: ${describeError(err)}.` }
    }
  }

  /** Apply a previewed import. Everything the chosen plan described, or nothing. */
  function apply(token: unknown, options: { applySecrets?: boolean } = {}): SettingsImportResult {
    if (typeof token !== 'string' || !pending || pending.token !== token) {
      return { ok: false, error: 'That preview is no longer available. Choose the file again.' }
    }
    if (now() > pending.expiresAt) {
      pending = null
      return { ok: false, error: 'That preview has expired. Choose the file again.' }
    }
    const slot = pending
    let pc: PcState
    let computed: ReturnType<typeof planAgainst>
    try {
      pc = pcState()
      computed = planAgainst(slot.contents, slot.local, pc)
    } catch (err) {
      pending = null
      return { ok: false, error: `${asSentence(describeError(err))}. ${NOT_IMPORTED}` }
    }
    if (computed.fingerprint !== slot.fingerprint) {
      pending = null
      return {
        ok: false,
        error: 'Something changed on this PC after the preview was shown, so nothing was imported. Choose the file again to see a fresh preview.',
      }
    }
    // Credentials are applied only when that was asked for, in so many words.
    const chosen = options.applySecrets === true && computed.withSecrets ? computed.withSecrets : computed.plain

    const at = now()
    const replaced = new Map(chosen.macros.replaces.map((r) => [r.id, r.steps]))
    const nextMacros: Macro[] = [
      // New on this PC in every sense: its own id, no approval, no history.
      ...chosen.macros.adds.map((add): Macro => ({
        id: newId(), name: add.name, steps: add.steps, createdAt: at, approvedStepsHash: null, runCount: 0, lastRun: null,
      })),
      // Replaced steps are steps nobody on this PC has approved yet.
      ...pc.macros.map((macro): Macro => (replaced.has(macro.id) ? { ...macro, steps: replaced.get(macro.id)!, approvedStepsHash: null } : macro)),
    ]
    const macrosChange = chosen.macros.adds.length > 0 || chosen.macros.replaces.length > 0

    let previousToken: string | null = null
    let wroteMacros = false
    let wroteToken = false
    try {
      if (chosen.link) previousToken = pc.linked ? deps.deviceLink.read() : null
      if (macrosChange) {
        wroteMacros = true
        deps.macros.replaceAll(nextMacros)
      }
      if (chosen.link) {
        wroteToken = true
        if (!deps.deviceLink.save(chosen.link.token)) throw new TransferError("the device link could not be stored in this PC's secure storage")
      }
      // Last, because it is the only step with nothing after it to undo.
      if (computed.policyChanged && !deps.policy.save(computed.target.policy)) throw new TransferError('the quiet-hours settings could not be saved')
    } catch (err) {
      let restored = true
      if (wroteMacros) {
        try { deps.macros.replaceAll(pc.macros) } catch { restored = false }
      }
      if (wroteToken) {
        try {
          if (previousToken) { if (!deps.deviceLink.save(previousToken)) restored = false }
          else deps.deviceLink.clear()
        } catch { restored = false }
      }
      pending = null
      const tail = restored
        ? 'Everything on this PC is as it was.'
        : 'The previous state could not be fully put back — check your macros and device link before trying again.'
      return { ok: false, error: `Nothing was imported: ${describeError(err)}. ${tail}` }
    }
    pending = null
    // The two credentials the renderer keeps leave this process only now: the
    // import asked for them, the plan changes them, and everything else is in.
    const { turn, microphone } = slot.contents.secrets
    const renderer = {
      ...(turn && chosen.secrets.includes('turn') ? { turn } : {}),
      ...(microphone && chosen.secrets.includes('microphone') ? { microphone } : {}),
    }
    return {
      ok: true,
      applied: {
        settings: chosen.plan.settings.length,
        macrosAdded: chosen.macros.adds.length,
        macrosReplaced: chosen.macros.replaces.length,
        secrets: chosen.secrets,
      },
      ...(Object.keys(renderer).length ? { renderer } : {}),
    }
  }

  return {
    /** The bundle that would be written, for tests and for callers that write it themselves. */
    buildBundle(local: unknown, options: { includeSecrets?: boolean } = {}): SettingsBundle {
      return bundleFor(local, options.includeSecrets === true).bundle
    },

    exportToFile,

    /**
     * The whole export, prompts included. Something sensitive is only written
     * after the person at the keyboard has agreed to exactly that, in a prompt
     * the renderer cannot answer; declining writes nothing and asks for no path.
     */
    async exportWithPrompts(local: unknown, options: unknown, prompts: ExportPrompts): Promise<SettingsExportResult> {
      // Strictly `true`: nothing truthy-by-accident can opt in.
      const includeSecrets = isRecord(options) && options.includeSecrets === true
      try {
        let sensitive: string[] = []
        if (includeSecrets) {
          const parsed = parseLocal(local)
          if (!parsed) throw new TransferError("this PC's preferences could not be read")
          const pc = pcState()
          sensitive = sensitiveHere(parsed, pc, portableMacros(pc.macros).texts)
          if (sensitive.length && !(await prompts.confirmSecrets(sensitive))) {
            return { ok: false, canceled: true, error: 'No settings file was written.' }
          }
        }
        const day = new Date(now()).toISOString().slice(0, 10)
        const file = await prompts.choosePath(`sentinel-settings${sensitive.length ? '-with-credentials' : ''}-${day}.json`)
        if (!file) return { ok: false, canceled: true, error: 'No settings file was written.' }
        return exportToFile(file, local, { includeSecrets })
      } catch (err) {
        return { ok: false, error: `No settings file was written: ${describeError(err)}.` }
      }
    },

    inspectText,

    inspectFile(file: string, local: unknown): SettingsImportPreview {
      try {
        if (statSync(file).size > SETTINGS_BUNDLE_MAX_BYTES) {
          return { ok: false, error: `That file is too large to be a Sentinel settings file. ${NOT_IMPORTED}` }
        }
        return inspectText(readFileSync(file, 'utf8'), local, basename(file))
      } catch (err) {
        return { ok: false, error: `That file could not be read (${describeError(err)}). ${NOT_IMPORTED}` }
      }
    },

    apply,

    /**
     * Apply, asking first — natively — when the import would sign this PC in
     * with the file's device link. Declining leaves the preview open, so the
     * import can still go ahead without the credentials.
     */
    async applyWithPrompts(token: unknown, options: unknown, prompts: ImportPrompts): Promise<SettingsImportResult> {
      const applySecrets = isRecord(options) && options.applySecrets === true
      if (applySecrets && pending && pending.token === token && now() <= pending.expiresAt) {
        let link: Variant['link'] = null
        let server = ''
        try {
          const pc = pcState()
          server = pc.server
          link = planAgainst(pending.contents, pending.local, pc).withSecrets?.link ?? null
        } catch {
          // `apply` reports the same failure in full.
        }
        if (link && !(await prompts.confirmDeviceLink({ server, replaces: link.replaces }))) {
          return { ok: false, canceled: true, error: NOT_IMPORTED }
        }
      }
      return apply(token, { applySecrets })
    },

    /** Drop a preview the user declined. */
    cancel(token: unknown): boolean {
      if (!pending || pending.token !== token) return false
      pending = null
      return true
    },
  }
}
