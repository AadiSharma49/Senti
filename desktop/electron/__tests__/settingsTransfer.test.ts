import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSettingsTransfer } from '../settingsTransfer'
import { createBackupStore } from '../backup'
import { MacroStore } from '../macros'
import { BACKUP_PERMISSION_KEYS, canonicalJson, type BackupPermissionKey, type BackupSettings } from '../../../shared/backupTypes'
import { macroStepsHash, type Macro, type MacroStep } from '../../../shared/macroTypes'
import type { ProactivePolicy } from '../../../shared/proactiveTypes'
import {
  SECRET_LABEL,
  SETTINGS_BUNDLE_FORMAT,
  SETTINGS_BUNDLE_VERSION,
  readSettingsBundle,
  type BundleMigration,
  type SettingsBundle,
  type SettingsImportPreview,
  type TransferLocalState,
} from '../../../shared/settingsBundleTypes'

/**
 * Settings export and import, as the main process owns it.
 *
 * Four promises are under test. Nothing sensitive reaches a file unless it
 * was asked for and confirmed. A file that is damaged, hand-edited or not a
 * settings file is refused whole. A file from another version of Sentinel is
 * converted, or has the parts this version cannot use set aside and named —
 * never guessed at. And nothing on the PC changes before the plan was shown,
 * or beyond what the plan said.
 */

const NOW = 1_800_000_000_000
const SERVER = 'https://senti.example'

// Values that must never appear in a file by accident. Each is distinctive
// enough that finding it anywhere in the written bytes is a real leak.
const TOKEN = 'dev_tok_3f9a-PRIVATE-do-not-leak'
const TURN_USER = 'relay-user-PRIVATE'
const TURN_PASS = 'relay-pass-PRIVATE'
const MIC_ID = 'a1b2c3d4e5f6-mic-device-id-PRIVATE'
const TYPED = 'hunter2-PRIVATE-password'

type Permissions = Record<BackupPermissionKey, boolean>
const permissions = (on: BackupPermissionKey[] = []): Permissions =>
  Object.fromEntries(BACKUP_PERMISSION_KEYS.map((key) => [key, on.includes(key)])) as Permissions

const settings = (over: Partial<BackupSettings> = {}): BackupSettings => ({
  permissions: permissions(),
  showWork: true,
  confirmActions: false,
  conversationHistory: true,
  dailyBriefing: { enabled: false, time: '09:00' },
  language: '',
  ...over,
})

const local = (over: Partial<TransferLocalState> = {}): TransferLocalState => ({
  settings: settings(),
  turn: null,
  microphone: null,
  ...over,
})

const policy = (over: Partial<ProactivePolicy> = {}): ProactivePolicy => ({
  enabled: false,
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
  ...over,
})

const OPEN: MacroStep = { type: 'open_app', app: 'Chrome' }
const WAIT: MacroStep = { type: 'wait', ms: 1500 }
const TYPE: MacroStep = { type: 'type_text', text: TYPED }
const LOCK: MacroStep = { type: 'run_command', action: 'lock_workstation', args: {} }

const macro = (id: string, name: string, steps: MacroStep[], over: Partial<Macro> = {}): Macro => ({
  id, name, steps, createdAt: 1, approvedStepsHash: macroStepsHash(steps), runCount: 4,
  lastRun: { at: 2, status: 'completed', stepIndex: steps.length },
  ...over,
})

interface Seed {
  policy?: ProactivePolicy | null
  macros?: Macro[]
  token?: string | null
  server?: string
  currentVersion?: number
  migrations?: Readonly<Record<number, BundleMigration>>
}

const dirs: string[] = []

function makePc(name: string, seed: Seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), `senti-transfer-${name}-`))
  dirs.push(dir)
  const files = { proactive: join(dir, 'proactive.json'), macros: join(dir, 'macros.json') }
  if (seed.policy !== undefined) writeFileSync(files.proactive, JSON.stringify({ policy: seed.policy, entries: [] }))
  if (seed.macros) writeFileSync(files.macros, JSON.stringify(seed.macros))
  let ids = 0
  const macros = new MacroStore({ file: files.macros, now: () => NOW, id: () => `new-${++ids}` })
  const pc = {
    dir,
    files,
    macros,
    vault: { token: seed.token ?? null, reads: 0 },
    failPolicySave: false,
    failTokenSave: false,
    failMacroWrite: false,
    transfer: undefined as unknown as ReturnType<typeof createSettingsTransfer>,
  }
  let tokens = 0
  pc.transfer = createSettingsTransfer({
    appVersion: () => '0.2.0',
    policyFile: () => files.proactive,
    policy: {
      save: (value) => {
        if (pc.failPolicySave) return false
        writeFileSync(files.proactive, JSON.stringify({ policy: value, entries: [] }))
        return true
      },
    },
    macros: {
      readStrict: () => macros.readStrict(),
      replaceAll: (list) => {
        if (pc.failMacroWrite) throw new Error('the macros could not be saved')
        macros.replaceAll(list)
      },
    },
    // Stands in for the OS vault. Every read is counted, so a test can prove
    // the token was not even looked at.
    deviceLink: {
      server: () => seed.server ?? SERVER,
      present: () => pc.vault.token !== null,
      read: () => { pc.vault.reads++; return pc.vault.token },
      save: (token) => {
        if (pc.failTokenSave) return false
        pc.vault.token = token
        return true
      },
      clear: () => { pc.vault.token = null },
    },
    now: () => NOW,
    token: () => `preview-${++tokens}`,
    id: () => `imported-${++ids}`,
    currentVersion: seed.currentVersion,
    migrations: seed.migrations,
  })
  return pc
}

type Pc = ReturnType<typeof makePc>

/** A PC with something of every sensitive kind on it. */
const loadedPc = (name = 'old') => makePc(name, {
  policy: policy({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } }),
  macros: [macro('m1', 'Morning setup', [OPEN, WAIT, TYPE, LOCK]), macro('m2', 'Wind down', [LOCK])],
  token: TOKEN,
})

const loadedLocal = (): TransferLocalState => local({
  settings: settings({
    permissions: permissions(['alwaysListening', 'openApps', 'seeScreen', 'typeText']),
    confirmActions: true,
    dailyBriefing: { enabled: true, time: '08:15' },
    language: 'hi-IN',
  }),
  turn: { urls: 'turn:relay.example:3478', username: TURN_USER, credential: TURN_PASS },
  microphone: { deviceId: MIC_ID, label: 'Yeti Stereo Microphone' },
})

/** Everything an import could possibly have changed on a PC. */
const stateOf = (pc: Pc) => ({
  files: Object.values(pc.files).map((file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)),
  token: pc.vault.token,
})

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Re-seal a bundle after changing it, the way a tool that knows the format would. */
function sealed(bundle: Record<string, unknown>): string {
  const { checksum: _old, ...body } = bundle
  return JSON.stringify({ ...body, checksum: `sha256:${sha256(canonicalJson(body))}` })
}

/** A copy of a bundle with one change made to it, re-sealed. */
function edited(bundle: SettingsBundle, change: (draft: any) => void): string {
  const draft = JSON.parse(JSON.stringify(bundle))
  change(draft)
  return sealed(draft)
}

const preview = (result: SettingsImportPreview) => {
  if (!result.ok) throw new Error(`expected a preview, got: ${result.error}`)
  return result
}
const refusal = (result: SettingsImportPreview) => {
  if (result.ok) throw new Error('expected the file to be refused')
  return result.error
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('exporting — secrets are left out unless asked for', () => {
  it('writes voice, quiet-hours, feature and macro settings, and nothing sensitive, by default', () => {
    const pc = loadedPc()
    const file = join(pc.dir, 'settings.json')

    const result = pc.transfer.exportToFile(file, loadedLocal())

    expect(result).toMatchObject({ ok: true, path: file, included: [], macros: 2 })
    const text = readFileSync(file, 'utf8')
    const bundle = JSON.parse(text) as SettingsBundle
    expect(bundle).toMatchObject({ format: SETTINGS_BUNDLE_FORMAT, version: SETTINGS_BUNDLE_VERSION, appVersion: '0.2.0', includesSecrets: false })
    expect('secrets' in bundle).toBe(false)
    // The four things the file is for.
    expect(bundle.settings.voice).toEqual({ language: 'hi-IN', alwaysListening: true })
    expect(bundle.settings.quiet).toEqual({
      proactive: true,
      quietHours: { enabled: true, start: '23:00', end: '06:30' },
      dailyBriefing: { enabled: true, time: '08:15' },
    })
    expect(bundle.settings.features).toMatchObject({ confirmActions: true, permissions: { openApps: true, typeText: true, closeApps: false } })
    expect(bundle.settings.macros?.map((m) => m.name)).toEqual(['Morning setup', 'Wind down'])
    // None of the private values, anywhere in the bytes that were written.
    for (const secret of [TOKEN, TURN_USER, TURN_PASS, MIC_ID, TYPED, 'relay.example', SERVER]) {
      expect(text, secret).not.toContain(secret)
    }
  })

  it('never reads the device token for a default export', () => {
    const pc = loadedPc()
    pc.transfer.exportToFile(join(pc.dir, 'settings.json'), loadedLocal())
    pc.transfer.buildBundle(loadedLocal())
    expect(pc.vault.reads).toBe(0)
  })

  it('keeps a typed-text step in the macro but drops what it types', () => {
    const pc = loadedPc()
    const bundle = pc.transfer.buildBundle(loadedLocal())
    expect(bundle.settings.macros?.[0].steps).toEqual([OPEN, WAIT, { type: 'type_text' }, LOCK])
    // Not even how long it is.
    expect(Object.keys(bundle.settings.macros![0].steps[2])).toEqual(['type'])
  })

  it('leaves macro ids, approvals and run history behind', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true }))
    for (const field of ['approvedStepsHash', 'runCount', 'lastRun', 'createdAt', '"m1"']) expect(text, field).not.toContain(field)
  })

  it('says what was left out, so the choice is an informed one', () => {
    const pc = loadedPc()
    const result = pc.transfer.exportToFile(join(pc.dir, 'settings.json'), loadedLocal())
    expect(result.leftOut).toEqual([SECRET_LABEL.deviceLink, SECRET_LABEL.turn, SECRET_LABEL.microphone, SECRET_LABEL.macroText])
  })

  it.each([
    ['a truthy string', { includeSecrets: 'yes' }],
    ['the number 1', { includeSecrets: 1 }],
    ['nothing at all', undefined],
    ['null', null],
    ['a misspelt key', { includeSecret: true }],
  ])('treats %s as not opted in', async (_what, options) => {
    const pc = loadedPc()
    const file = join(pc.dir, 'settings.json')
    const confirmSecrets = vi.fn(async () => true)

    const result = await pc.transfer.exportWithPrompts(loadedLocal(), options, { confirmSecrets, choosePath: async () => file })

    expect(result).toMatchObject({ ok: true, included: [] })
    expect(confirmSecrets).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
    expect(pc.vault.reads).toBe(0)
  })

  it('has nothing to leave out, and says so, on a PC with nothing sensitive', () => {
    const pc = makePc('plain', { macros: [macro('m1', 'Lock up', [LOCK])] })
    const result = pc.transfer.exportToFile(join(pc.dir, 'settings.json'), local(), { includeSecrets: true })
    expect(result).toMatchObject({ ok: true, included: [], leftOut: [] })
    expect(JSON.parse(readFileSync(join(pc.dir, 'settings.json'), 'utf8'))).toMatchObject({ includesSecrets: false })
  })
})

describe('exporting — the opt-in, and its warning', () => {
  it('asks first, naming exactly what the file will contain, before a path is even chosen', async () => {
    const pc = loadedPc()
    const order: string[] = []
    const confirmSecrets = vi.fn(async (_labels: string[]) => { order.push('warn'); return true })
    const choosePath = vi.fn(async (_name: string) => { order.push('path'); return join(pc.dir, 'with.json') })

    const result = await pc.transfer.exportWithPrompts(loadedLocal(), { includeSecrets: true }, { confirmSecrets, choosePath })

    expect(order).toEqual(['warn', 'path'])
    expect(confirmSecrets).toHaveBeenCalledWith([SECRET_LABEL.deviceLink, SECRET_LABEL.turn, SECRET_LABEL.microphone, SECRET_LABEL.macroText])
    // The warning names kinds of thing, never the values.
    expect(JSON.stringify(confirmSecrets.mock.calls)).not.toContain(TOKEN)
    // And the suggested name says what kind of file this is.
    expect(choosePath.mock.calls[0][0]).toBe(`sentinel-settings-with-credentials-${new Date(NOW).toISOString().slice(0, 10)}.json`)
    expect(result).toMatchObject({ ok: true, leftOut: [] })
    expect(result.included).toHaveLength(4)
  })

  it('writes every sensitive item into the secrets section, and only there', async () => {
    const pc = loadedPc()
    const file = join(pc.dir, 'with.json')
    await pc.transfer.exportWithPrompts(loadedLocal(), { includeSecrets: true }, { confirmSecrets: async () => true, choosePath: async () => file })

    const bundle = JSON.parse(readFileSync(file, 'utf8')) as SettingsBundle
    expect(bundle.includesSecrets).toBe(true)
    expect(bundle.secrets).toEqual({
      deviceLink: { server: SERVER, token: TOKEN },
      turn: { urls: 'turn:relay.example:3478', username: TURN_USER, credential: TURN_PASS },
      microphone: { deviceId: MIC_ID, label: 'Yeti Stereo Microphone' },
      macroText: [{ macro: 'Morning setup', step: 2, text: TYPED }],
    })
    // The public section is byte-for-byte what a default export writes.
    expect(bundle.settings).toEqual(pc.transfer.buildBundle(loadedLocal()).settings)
    expect(JSON.stringify(bundle.settings)).not.toContain(TYPED)
  })

  it('writes nothing, and asks for no path, when the warning is declined', async () => {
    const pc = loadedPc()
    const before = stateOf(pc)
    const choosePath = vi.fn(async () => join(pc.dir, 'never.json'))

    const result = await pc.transfer.exportWithPrompts(loadedLocal(), { includeSecrets: true }, { confirmSecrets: async () => false, choosePath })

    expect(result).toEqual({ ok: false, canceled: true, error: 'No settings file was written.' })
    expect(choosePath).not.toHaveBeenCalled()
    expect(existsSync(join(pc.dir, 'never.json'))).toBe(false)
    expect(pc.vault.reads).toBe(0)
    expect(stateOf(pc)).toEqual(before)
  })

  it('does not warn about credentials there are none of', async () => {
    const pc = makePc('plain', { macros: [macro('m1', 'Lock up', [LOCK])] })
    const confirmSecrets = vi.fn(async () => true)
    const choosePath = vi.fn(async (_name: string) => join(pc.dir, 'plain.json'))

    await pc.transfer.exportWithPrompts(local(), { includeSecrets: true }, { confirmSecrets, choosePath })

    expect(confirmSecrets).not.toHaveBeenCalled()
    expect(choosePath.mock.calls[0][0]).not.toContain('credentials')
  })

  it('refuses to write a file when the token cannot be read, rather than one that quietly lacks it', () => {
    const pc = loadedPc()
    // The vault says a link exists but will not hand it over.
    const transfer = createSettingsTransfer({
      appVersion: () => '0.2.0',
      policyFile: () => pc.files.proactive,
      policy: { save: () => true },
      macros: pc.macros,
      deviceLink: { server: () => SERVER, present: () => true, read: () => null, save: () => true, clear: () => {} },
    })
    const result = transfer.exportToFile(join(pc.dir, 'x.json'), loadedLocal(), { includeSecrets: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('device link could not be read')
    expect(existsSync(join(pc.dir, 'x.json'))).toBe(false)
  })
})

describe('importing — the file is validated before anything else', () => {
  const good = () => loadedPc().transfer.buildBundle(loadedLocal())

  const refusedUntouched = (text: string) => {
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])], token: 'existing-token' })
    const before = stateOf(pc)
    const error = refusal(pc.transfer.inspectText(text, local(), 'settings.json'))
    expect(error).toContain('Nothing was imported.')
    expect(stateOf(pc)).toEqual(before)
    // And there is nothing to apply: a refused file leaves no preview behind.
    expect(pc.transfer.apply('preview-1').ok).toBe(false)
    expect(stateOf(pc)).toEqual(before)
    return error
  }

  it('refuses a file that is not JSON', () => {
    expect(refusedUntouched('{ "format": "sentinel-settings", ')).toContain('not valid JSON')
  })

  it.each([
    ['an array', '[]'],
    ['a bare string', '"sentinel-settings"'],
    ['some other app’s config', JSON.stringify({ name: 'vscode', settings: {} })],
    ['null', 'null'],
  ])('refuses %s', (_what, text) => {
    expect(refusedUntouched(text)).toContain('not a Sentinel settings file')
  })

  it('tells a backup apart from a settings file, and says where it belongs', () => {
    const pc = makePc('backup', { policy: policy() })
    const backup = createBackupStore({
      files: {
        memories: () => join(pc.dir, 'memories.json'),
        conversations: () => join(pc.dir, 'conversations.json'),
        reminders: () => join(pc.dir, 'reminders.json'),
        proactive: () => pc.files.proactive,
      },
      reminders: { list: () => [], replaceAll: () => {} },
      policy: { save: () => true },
    }).buildBundle(settings())

    expect(refusedUntouched(JSON.stringify(backup))).toContain('That is a Sentinel backup, not a settings file')
  })

  it('refuses a file that was edited after it was exported', () => {
    const bundle = good()
    bundle.settings.features!.permissions!.remoteControl = true
    expect(refusedUntouched(JSON.stringify(bundle))).toContain('changed or damaged')
  })

  it('refuses a file whose checksum is missing or malformed', () => {
    const { checksum: _dropped, ...rest } = good()
    expect(refusedUntouched(JSON.stringify(rest))).toContain('changed or damaged')
    expect(refusedUntouched(JSON.stringify({ ...rest, checksum: 'sha256:nope' }))).toContain('changed or damaged')
  })

  it('refuses a file that is too large to be one', () => {
    const pc = makePc('big')
    const file = join(pc.dir, 'big.json')
    writeFileSync(file, `{"format":"sentinel-settings","pad":"${'x'.repeat(1024 * 1024)}"}`)
    expect(refusal(pc.transfer.inspectFile(file, local()))).toContain('too large')
  })

  it('reports a file that cannot be opened instead of throwing', () => {
    const pc = makePc('missing')
    expect(refusal(pc.transfer.inspectFile(join(pc.dir, 'nope.json'), local()))).toContain('could not be read')
  })

  // Each of these is correctly sealed, so only the schema check stands between
  // the value and the PC.
  it.each<[string, (draft: any) => void, string]>([
    ['a switch that is not a boolean', (d) => { d.settings.features.permissions.remoteControl = 'yes' }, '“Allow remote control of this PC” must be on or off'],
    ['a switch set to 1', (d) => { d.settings.features.confirmActions = 1 }, 'must be on or off'],
    ['a time that is not a time', (d) => { d.settings.quiet.quietHours.start = '25:00' }, '“Quiet hours” is not a valid schedule'],
    ['a quiet-hours block with a field missing', (d) => { delete d.settings.quiet.quietHours.end }, '“Quiet hours” is not a valid schedule'],
    ['a briefing with no time', (d) => { d.settings.quiet.dailyBriefing = { enabled: true } }, '“Daily briefing” is not a valid schedule'],
    ['a language that is not a tag', (d) => { d.settings.voice.language = 'English, please' }, '“Reply language” is not a language tag'],
    ['a section that is not a group', (d) => { d.settings.features = [] }, 'is not a group of settings'],
    ['no settings section', (d) => { delete d.settings }, 'it has no settings section'],
    ['no export time', (d) => { d.exportedAt = 'yesterday' }, 'does not say when it was made'],
    ['a setting this version has never heard of', (d) => { d.settings.features.telemetry = true }, '“features.telemetry” is not a setting this version of Sentinel knows'],
    ['a permission this version has never heard of', (d) => { d.settings.features.permissions.rootAccess = true }, '“features.permissions.rootAccess”'],
    ['an unknown section', (d) => { d.settings.plugins = {} }, '“settings.plugins”'],
    ['an unknown top-level field', (d) => { d.signature = 'x' }, '“signature”'],
    ['watching the screen without looking at it', (d) => { d.settings.features.permissions.watchScreen = true; d.settings.features.permissions.seeScreen = false }, 'is on while'],
    ['macros that are not a list', (d) => { d.settings.macros = {} }, 'the macros section is not a list'],
    ['a macro with no name', (d) => { d.settings.macros[0].name = '   ' }, 'has no usable name'],
    ['a macro with no steps', (d) => { d.settings.macros[0].steps = [] }, 'must have between 1 and 40 steps'],
    ['a macro step outside the command allowlist', (d) => { d.settings.macros[0].steps[0] = { type: 'run_command', action: 'format_disk', args: {} } }, 'has a step this version of Sentinel cannot run (step 1)'],
    ['a macro step of an unknown kind', (d) => { d.settings.macros[0].steps[1] = { type: 'run_shell', command: 'del /s *' } }, 'cannot run (step 2)'],
    ['a macro that opens a path instead of an app', (d) => { d.settings.macros[0].steps[0] = { type: 'open_app', app: 'C:\\evil.exe' } }, 'cannot run (step 1)'],
    ['typed text smuggled into the public section', (d) => { d.settings.macros[0].steps[2] = { type: 'type_text', text: 'rm -rf' } }, 'typed text outside the credentials section'],
    ['a macro that arrives already approved', (d) => { d.settings.macros[0].approvedStepsHash = 'abc' }, '“approvedStepsHash” on the macro “Morning setup”'],
    ['two macros with one name', (d) => { d.settings.macros[1].name = 'MORNING SETUP' }, 'appears twice'],
    ['more macros than Sentinel keeps', (d) => { d.settings.macros = Array.from({ length: 51 }, (_, i) => ({ name: `M${i}`, steps: [{ type: 'take_screenshot' }] })) }, 'holds 51 macros'],
    ['a version that is not a number', (d) => { d.version = '1' }, 'does not say which format version'],
    ['a reader version above its own version', (d) => { d.minReaderVersion = 2 }, 'format version information is inconsistent'],
    ['credentials it claims not to have', (d) => { d.secrets = { turn: { urls: 'turn:x' } } }, 'does not match what it holds'],
  ])('refuses a sealed file with %s', (_what, change, message) => {
    expect(refusedUntouched(edited(good(), change))).toContain(message)
  })

  it.each<[string, (draft: any) => void, string]>([
    ['a device link with no token', (d) => { d.secrets.deviceLink = { server: SERVER } }, 'the device link is not a server address and a token'],
    ['a device link for something that is not a server', (d) => { d.secrets.deviceLink.server = 'javascript:alert(1)' }, 'the device link is not'],
    ['a device link with a path on the end', (d) => { d.secrets.deviceLink.server = `${SERVER}/steal?x=1` }, 'the device link is not'],
    ['a TURN relay with an extra field', (d) => { d.secrets.turn.iceTransportPolicy = 'relay' }, 'the TURN relay is not'],
    ['a microphone with no id', (d) => { d.secrets.microphone = { label: 'Yeti' } }, 'the microphone choice is not'],
    ['typed text for a step that is not a typed-text step', (d) => { d.secrets.macroText[0].step = 0 }, 'does not belong to a typed-text step in this file'],
    ['typed text for a macro the file does not define', (d) => { d.secrets.macroText[0].macro = 'Somebody else' }, 'does not belong to a typed-text step in this file'],
    ['typed text given twice for one step', (d) => { d.secrets.macroText.push({ ...d.secrets.macroText[0] }) }, 'does not belong to a typed-text step in this file'],
    ['typed text carrying control characters', (d) => { d.secrets.macroText[0].text = 'ok\u0007bell' }, 'is not text a macro could type'],
    ['an unknown credential', (d) => { d.secrets.sshKey = '-----BEGIN' }, '“secrets.sshKey”'],
    ['credentials that are not a group', (d) => { d.secrets = 'all of them' }, 'the credentials section is not a group of values'],
  ])('refuses a sealed credentials file with %s', (_what, change, message) => {
    const withSecrets = loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true })
    expect(refusedUntouched(edited(withSecrets, change))).toContain(message)
  })

  it('refuses to plan against preferences it was not given', () => {
    const pc = makePc('new')
    expect(refusal(pc.transfer.inspectText(JSON.stringify(good()), { settings: { showWork: 'yes' } }, 's.json'))).toContain("This PC's preferences could not be read")
  })

  it('refuses to plan against a macro file it cannot read, and leaves that file alone', () => {
    const pc = makePc('new')
    writeFileSync(pc.files.macros, '{ this is not what Sentinel wrote')
    expect(refusal(pc.transfer.inspectText(JSON.stringify(good()), local(), 's.json'))).toContain("This PC's macros could not be read")
    expect(readFileSync(pc.files.macros, 'utf8')).toBe('{ this is not what Sentinel wrote')
  })
})

describe('importing — a preview first, then exactly that', () => {
  it('shows every setting that would change, from what to what, and changes nothing yet', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])] })
    const before = stateOf(pc)

    const result = preview(pc.transfer.inspectText(text, local(), 'sentinel-settings.json'))

    expect(stateOf(pc)).toEqual(before)
    expect(result).toMatchObject({ fileName: 'sentinel-settings.json', exportedAt: NOW, appVersion: '0.2.0', compatibility: 'current', versionNote: '', skipped: [], notInFile: 0, secretLabels: [], planWithSecrets: null })
    expect(result.plan.settings.map((c) => [c.section, c.label, c.from, c.to, c.grants])).toEqual([
      ['voice', 'Reply language', 'follows the system', 'hi-IN', false],
      ['voice', 'Talk to Sentinel anywhere', 'off', 'on', true],
      ['quiet', 'Let Sentinel talk to me first', 'off', 'on', true],
      ['quiet', 'Quiet hours', 'off', 'on', false],
      ['quiet', 'Quiet hours start', '22:00', '23:00', false],
      ['quiet', 'Quiet hours end', '07:00', '06:30', false],
      ['quiet', 'Daily briefing', 'off', 'on', false],
      ['quiet', 'Daily briefing time', '09:00', '08:15', false],
      ['features', 'Open & focus apps', 'off', 'on', true],
      ['features', 'Look at my screen when I ask', 'off', 'on', true],
      ['features', 'Type text into other windows', 'off', 'on', true],
      ['features', 'Ask before running desktop actions', 'off', 'on', false],
    ])
    expect(result.plan.unchangedSettings).toBe(BACKUP_PERMISSION_KEYS.length + 10 - 12)
    expect(result.plan.summary).toBe('This will change 12 settings and add 2 macros. Nothing will be deleted.')
    // The renderer's half is the whole preference set as it will be — not a patch it has to interpret.
    expect(result.apply).toEqual({ settings: loadedLocal().settings })
  })

  it('applies what was previewed: policy saved, macros added unapproved, nothing removed', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])], token: 'existing-token' })
    const { token, plan } = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(plan.macros.map((m) => [m.name, m.action, m.leftOut])).toEqual([['Morning setup', 'add', 1], ['Wind down', 'add', 0]])
    expect(plan.macros[0].steps).toEqual(['Open Chrome', 'Wait 1.5 seconds', 'lock workstation'])
    expect(plan.macros[0].detail).toContain('1 typed-text step is not in this file')

    expect(pc.transfer.apply(token)).toEqual({ ok: true, applied: { settings: 12, macrosAdded: 2, macrosReplaced: 0, secrets: [] } })

    expect(JSON.parse(readFileSync(pc.files.proactive, 'utf8')).policy).toEqual({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } })
    const macros = pc.macros.list()
    expect(macros.map((m) => m.name)).toEqual(['Morning setup', 'Wind down', 'Keep me'])
    // New on this PC in every sense: nobody here has approved them or run them.
    for (const added of macros.slice(0, 2)) {
      expect(added).toMatchObject({ approvedStepsHash: null, runCount: 0, lastRun: null, createdAt: NOW })
      expect(added.id).toMatch(/^imported-/)
    }
    expect(macros[0].steps).toEqual([OPEN, WAIT, LOCK])
    // What was here is exactly as it was, approval and history included.
    expect(macros[2]).toEqual(macro('k1', 'Keep me', [OPEN]))
    expect(pc.vault.token).toBe('existing-token')
  })

  it('reports a file that matches this PC as changing nothing', () => {
    const pc = loadedPc()
    const text = JSON.stringify(pc.transfer.buildBundle(loadedLocal()))
    const before = stateOf(pc)

    const result = preview(pc.transfer.inspectText(text, loadedLocal(), 's.json'))

    expect(result.plan.settings).toEqual([])
    expect(result.plan.summary).toBe('This file matches what is already on this PC — nothing will change.')
    // The file's copy of "Morning setup" has its typed text left out; the one here must survive that.
    expect(result.plan.macros.map((m) => [m.name, m.action])).toEqual([['Morning setup', 'kept'], ['Wind down', 'unchanged']])
    expect(pc.transfer.apply(result.token).ok).toBe(true)
    expect(stateOf(pc)).toEqual(before)
    expect(pc.macros.list()[0].steps).toContainEqual(TYPE)
  })

  it('replaces the steps of a macro that differs, and withdraws its approval', () => {
    const source = makePc('old', { macros: [macro('s1', 'wind DOWN', [OPEN, LOCK])] })
    const pc = makePc('new', { macros: [macro('m2', 'Wind down', [LOCK])] })
    const { token, plan } = preview(pc.transfer.inspectText(JSON.stringify(source.transfer.buildBundle(local())), local(), 's.json'))

    expect(plan.macros).toEqual([expect.objectContaining({ name: 'Wind down', action: 'replace', steps: ['Open Chrome', 'lock workstation'] })])
    expect(plan.summary).toBe('This will replace the steps of 1 macro. Nothing will be deleted.')
    pc.transfer.apply(token)

    // Same macro — its id, name and history stay — but nobody has approved these steps.
    expect(pc.macros.list()).toEqual([{ ...macro('m2', 'Wind down', [LOCK]), steps: [OPEN, LOCK], approvedStepsHash: null }])
  })

  it('does not add past the macro limit, and says which ones did not fit', () => {
    const full = Array.from({ length: 49 }, (_, i) => macro(`f${i}`, `Filler ${i}`, [WAIT]))
    const pc = makePc('full', { macros: full })
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const { token, plan } = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(plan.macros.map((m) => m.action)).toEqual(['add', 'no-room'])
    expect(plan.macros[1].detail).toContain('maximum of 50 macros')
    pc.transfer.apply(token)
    expect(pc.macros.list()).toHaveLength(50)
  })

  it('does not add a macro that would be empty without its typed text', () => {
    const source = makePc('old', { macros: [macro('s1', 'Sign in', [TYPE])] })
    const pc = makePc('new')
    const { token, plan } = preview(pc.transfer.inspectText(JSON.stringify(source.transfer.buildBundle(local())), local(), 's.json'))

    expect(plan.macros).toEqual([expect.objectContaining({ name: 'Sign in', action: 'empty', leftOut: 1 })])
    expect(pc.transfer.apply(token).ok).toBe(true)
    expect(pc.macros.list()).toEqual([])
  })

  it('applies a preview once, and only the latest one', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const pc = makePc('new', { policy: policy() })
    const first = preview(pc.transfer.inspectText(text, local(), 's.json'))
    const second = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(pc.transfer.apply(first.token)).toMatchObject({ ok: false, error: expect.stringContaining('no longer available') })
    expect(pc.transfer.apply(second.token).ok).toBe(true)
    expect(pc.transfer.apply(second.token).ok).toBe(false)
    expect(pc.macros.list()).toHaveLength(2)
  })

  it('refuses to apply when the PC changed after the preview was shown', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const pc = makePc('new', { policy: policy() })
    const { token } = preview(pc.transfer.inspectText(text, local(), 's.json'))
    // Someone creates a macro with one of the incoming names in the meantime.
    pc.macros.save({ name: 'Wind down', steps: [OPEN] })
    const before = stateOf(pc)

    const result = pc.transfer.apply(token)

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Something changed on this PC after the preview') })
    expect(stateOf(pc)).toEqual(before)
  })

  it('drops a preview the user cancelled', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal()))
    const pc = makePc('new', { policy: policy() })
    const before = stateOf(pc)
    const { token } = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(pc.transfer.cancel('someone-elses-token')).toBe(false)
    expect(pc.transfer.cancel(token)).toBe(true)
    expect(pc.transfer.apply(token).ok).toBe(false)
    expect(stateOf(pc)).toEqual(before)
  })

  it('puts everything back when the last step fails', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true }))
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])], token: 'existing-token' })
    const before = stateOf(pc)
    const { token } = preview(pc.transfer.inspectText(text, local(), 's.json'))
    pc.failPolicySave = true

    const result = pc.transfer.apply(token, { applySecrets: true })

    expect(result).toEqual({ ok: false, error: 'Nothing was imported: the quiet-hours settings could not be saved. Everything on this PC is as it was.' })
    expect(stateOf(pc)).toEqual(before)
    expect(pc.macros.list()).toEqual([macro('k1', 'Keep me', [OPEN])])
  })

  it('puts the macros back when the device link cannot be stored', () => {
    const text = JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true }))
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])] })
    const before = stateOf(pc)
    const { token } = preview(pc.transfer.inspectText(text, local(), 's.json'))
    pc.failTokenSave = true

    const result = pc.transfer.apply(token, { applySecrets: true })

    expect(result.error).toContain("could not be stored in this PC's secure storage")
    expect(stateOf(pc)).toEqual(before)
  })
})

describe('importing — a file’s credentials are a separate, explicit choice', () => {
  const withSecrets = () => JSON.stringify(loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true }))

  it('previews both outcomes, and says what each credential would do without showing it', () => {
    const pc = makePc('new', { policy: policy() })
    const result = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))

    expect(result.secretLabels).toEqual([SECRET_LABEL.deviceLink, SECRET_LABEL.turn, SECRET_LABEL.microphone, SECRET_LABEL.macroText])
    // Left alone: nothing sensitive is in the plan, and the macro arrives without its typed step.
    expect(result.plan.secrets).toEqual([])
    expect(result.plan.macros[0]).toMatchObject({ action: 'add', leftOut: 1, steps: ['Open Chrome', 'Wait 1.5 seconds', 'lock workstation'] })
    // Applied: each one named, with what it does.
    const applied = result.planWithSecrets!
    expect(applied.secrets.map((s) => [s.key, s.action])).toEqual([['deviceLink', 'set'], ['turn', 'set'], ['microphone', 'set'], ['macroText', 'set']])
    expect(applied.macros[0]).toMatchObject({ action: 'add', leftOut: 0, steps: ['Open Chrome', 'Wait 1.5 seconds', `Type ${TYPED.length} characters`, 'lock workstation'] })
    expect(applied.summary).toBe('This will change 12 settings, add 2 macros and apply 4 credentials. Nothing will be deleted.')
    // No credential of any kind is in a preview — not even the two the renderer
    // will store if they are asked for. Looking at a file hands over nothing.
    const sent = JSON.stringify(result)
    for (const secret of [TOKEN, TYPED, TURN_PASS, TURN_USER, MIC_ID, 'turn:relay.example']) expect(sent, secret).not.toContain(secret)
    expect(result.apply).toEqual({ settings: expect.any(Object) })
  })

  it('leaves every credential alone unless applying them was asked for', () => {
    const pc = makePc('new', { policy: policy(), token: 'existing-token' })
    const { token } = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))

    const result = pc.transfer.apply(token)

    expect(result).toEqual({ ok: true, applied: { settings: 12, macrosAdded: 2, macrosReplaced: 0, secrets: [] } })
    // Nothing for the renderer to store, either.
    expect(result).not.toHaveProperty('renderer')
    expect(JSON.stringify(result)).not.toContain(TURN_PASS)

    expect(pc.vault.token).toBe('existing-token')
    expect(pc.macros.list()[0].steps).toEqual([OPEN, WAIT, LOCK])
    expect(readFileSync(pc.files.macros, 'utf8')).not.toContain(TYPED)
  })

  it.each([['a truthy string', { applySecrets: 'true' }], ['nothing', undefined], ['a misspelt key', { applySecret: true }]])(
    'treats %s as not asked for', async (_what, options) => {
      const pc = makePc('new', { policy: policy() })
      const { token } = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))
      const confirmDeviceLink = vi.fn(async () => true)

      const result = await pc.transfer.applyWithPrompts(token, options, { confirmDeviceLink })

      expect(result).toMatchObject({ ok: true, applied: { secrets: [] } })
      expect(result).not.toHaveProperty('renderer')
      expect(confirmDeviceLink).not.toHaveBeenCalled()
      expect(pc.vault.token).toBeNull()
    })

  it('signs the PC in and restores typed text when they are applied, after asking natively', async () => {
    const pc = makePc('new', { policy: policy() })
    const { token } = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))
    const confirmDeviceLink = vi.fn(async (_info: { server: string; replaces: boolean }) => true)

    const result = await pc.transfer.applyWithPrompts(token, { applySecrets: true }, { confirmDeviceLink })

    expect(confirmDeviceLink).toHaveBeenCalledWith({ server: SERVER, replaces: false })
    expect(result).toMatchObject({ ok: true, applied: { secrets: ['deviceLink', 'turn', 'microphone', 'macroText'] } })
    expect(pc.vault.token).toBe(TOKEN)
    const restored = pc.macros.list()[0]
    expect(restored.steps).toEqual([OPEN, WAIT, TYPE, LOCK])
    // Even with its text back, it is unapproved: it asks before it types anything here.
    expect(restored.approvedStepsHash).toBeNull()
  })

  it('imports nothing when the native prompt is declined, and keeps the preview for a second try', async () => {
    const pc = makePc('new', { policy: policy(), token: 'existing-token' })
    const before = stateOf(pc)
    const { token } = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))

    const declined = await pc.transfer.applyWithPrompts(token, { applySecrets: true }, { confirmDeviceLink: async () => false })

    expect(declined).toEqual({ ok: false, canceled: true, error: 'Nothing was imported.' })
    expect(stateOf(pc)).toEqual(before)
    // Unticking the box and importing still works.
    expect((await pc.transfer.applyWithPrompts(token, { applySecrets: false }, { confirmDeviceLink: async () => false })).ok).toBe(true)
    expect(pc.vault.token).toBe('existing-token')
  })

  it('says "replace" when this PC is already signed in, and "same" when it is the same link', () => {
    const other = makePc('other', { token: 'existing-token' })
    expect(preview(other.transfer.inspectText(withSecrets(), local(), 's.json')).planWithSecrets!.secrets[0])
      .toMatchObject({ key: 'deviceLink', action: 'replace' })

    const same = makePc('same', { token: TOKEN })
    const result = preview(same.transfer.inspectText(withSecrets(), loadedLocal(), 's.json'))
    expect(result.planWithSecrets!.secrets.map((s) => s.action)).toEqual(['same', 'same', 'same', 'set'])
  })

  it('rejects a device link for a different server instead of repointing or mis-signing this PC', async () => {
    const pc = makePc('elsewhere', { policy: policy(), token: 'existing-token', server: 'https://my-own-sentinel.example' })
    const result = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))

    expect(result.planWithSecrets!.secrets[0]).toMatchObject({
      key: 'deviceLink', action: 'rejected',
      detail: `Not applied: it belongs to ${SERVER}, and this PC uses https://my-own-sentinel.example. Change the server address in Settings first, then import again.`,
    })
    const confirmDeviceLink = vi.fn(async () => true)
    const applied = await pc.transfer.applyWithPrompts(result.token, { applySecrets: true }, { confirmDeviceLink })

    // The rest of the file is still imported; the link is simply not among it.
    expect(applied).toMatchObject({ ok: true, applied: { secrets: ['turn', 'microphone', 'macroText'] } })
    expect(confirmDeviceLink).not.toHaveBeenCalled()
    expect(pc.vault.token).toBe('existing-token')
  })

  it('hands the renderer the credentials it stores only with an import that asked for them, and never main’s', async () => {
    const pc = makePc('new', { policy: policy() })
    const { token } = preview(pc.transfer.inspectText(withSecrets(), local(), 's.json'))

    const result = await pc.transfer.applyWithPrompts(token, { applySecrets: true }, { confirmDeviceLink: async () => true })

    expect(result.renderer).toEqual({
      turn: { urls: 'turn:relay.example:3478', username: TURN_USER, credential: TURN_PASS },
      microphone: { deviceId: MIC_ID, label: 'Yeti Stereo Microphone' },
    })
    // The device token and the typed text were applied here, and go no further.
    const sent = JSON.stringify(result)
    expect(sent).not.toContain(TOKEN)
    expect(sent).not.toContain(TYPED)
  })

  it('hands over nothing this PC already has, and nothing when the import fails', async () => {
    // Same relay and microphone as the file: the plan says "same", so there is nothing to store.
    const same = makePc('same', { policy: policy(), token: TOKEN })
    const first = preview(same.transfer.inspectText(withSecrets(), loadedLocal(), 's.json'))
    const applied = same.transfer.apply(first.token, { applySecrets: true })
    expect(applied).toMatchObject({ ok: true, applied: { secrets: ['macroText'] } })
    expect(applied).not.toHaveProperty('renderer')

    const failing = makePc('failing', { policy: policy() })
    const second = preview(failing.transfer.inspectText(withSecrets(), local(), 's.json'))
    failing.failPolicySave = true
    const failed = failing.transfer.apply(second.token, { applySecrets: true })
    expect(failed.ok).toBe(false)
    expect(failed).not.toHaveProperty('renderer')
    expect(JSON.stringify(failed)).not.toContain(TURN_PASS)
  })
})

describe('importing — a file from another version of Sentinel', () => {
  const current = () => loadedPc().transfer.buildBundle(loadedLocal())

  /** What a later Sentinel might write: the same file with a higher version and things this one has not met. */
  const fromTheFuture = (change: (draft: any) => void, minReaderVersion = 1) =>
    edited(current(), (d) => { d.version = SETTINGS_BUNDLE_VERSION + 2; d.minReaderVersion = minReaderVersion; d.appVersion = '0.9.0'; change(d) })

  it('uses what it understands from a newer file and names what it left out', () => {
    const text = fromTheFuture((d) => {
      d.settings.features.permissions.holograms = true
      d.settings.voice.voiceId = 'aria'
      d.settings.wearables = { watch: true }
      d.encryption = { kind: 'none' }
    })
    const pc = makePc('new', { policy: policy() })
    const before = stateOf(pc)

    const result = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(result).toMatchObject({ compatibility: 'newer', formatVersion: SETTINGS_BUNDLE_VERSION + 2, appVersion: '0.9.0' })
    expect(result.versionNote).toBe(
      `Written by a newer version of Sentinel (format ${SETTINGS_BUNDLE_VERSION + 2}). 4 items this version does not understand are left out and listed below; everything else is used.`)
    expect(result.skipped.map((s) => s.path).sort()).toEqual(['encryption', 'features.permissions.holograms', 'settings.wearables', 'voice.voiceId'])
    expect(result.skipped.every((s) => s.reason === 'is not a setting this version of Sentinel knows')).toBe(true)
    // Everything it does understand is planned exactly as from a same-version file.
    expect(result.plan.settings).toHaveLength(12)
    expect(stateOf(pc)).toEqual(before)
    expect(pc.transfer.apply(result.token).ok).toBe(true)
    // Nothing unknown reached a store.
    expect(readFileSync(pc.files.proactive, 'utf8') + readFileSync(pc.files.macros, 'utf8')).not.toMatch(/hologram|aria|wearable/)
  })

  it('rejects a field whose shape changed, keeps this PC’s value for it, and applies the rest', () => {
    const text = fromTheFuture((d) => {
      d.settings.voice.language = { spoken: 'hi-IN', written: 'en-US' }
      d.settings.quiet.quietHours = { enabled: true, start: '23:00', end: '06:30', days: ['sat', 'sun'] }
      d.settings.features.confirmActions = 'always'
    })
    const pc = makePc('new', { policy: policy() })
    const result = preview(pc.transfer.inspectText(text, local({ settings: settings({ language: 'es-ES' }) }), 's.json'))

    expect(result.skipped).toEqual([
      { path: 'voice.language', label: '“Reply language”', reason: 'is not a language tag' },
      { path: 'quiet.quietHours', label: '“Quiet hours”', reason: 'is not a valid schedule' },
      { path: 'features.confirmActions', label: '“Ask before running desktop actions”', reason: 'must be on or off' },
    ])
    const keys = result.plan.settings.map((c) => c.key)
    expect(keys).not.toContain('voice.language')
    expect(keys.some((key) => key.startsWith('quiet.quietHours'))).toBe(false)
    expect(keys).not.toContain('features.confirmActions')
    expect(keys).toContain('quiet.proactive')
    // The values this PC had are the ones it keeps.
    expect(result.apply.settings).toMatchObject({ language: 'es-ES', confirmActions: false })
    pc.transfer.apply(result.token)
    expect(JSON.parse(readFileSync(pc.files.proactive, 'utf8')).policy).toEqual({ enabled: true, quietHours: { enabled: false, start: '22:00', end: '07:00' } })
  })

  it('leaves out a whole macro that uses a step it cannot run, rather than running part of it', () => {
    const text = fromTheFuture((d) => {
      d.settings.macros[0].steps.splice(1, 0, { type: 'click_at', x: 10, y: 20 })
      d.settings.macros[1].hotkey = 'Ctrl+Alt+W'
    })
    const pc = makePc('new', { policy: policy() })
    const result = preview(pc.transfer.inspectText(text, local(), 's.json'))

    expect(result.skipped).toEqual([
      { path: 'settings.macros[0]', label: 'the macro “Morning setup”', reason: 'has a step this version of Sentinel cannot run (step 2)' },
      { path: 'settings.macros[1].hotkey', label: '“hotkey” on the macro “Wind down”', reason: 'is not something this version of Sentinel knows' },
    ])
    expect(result.plan.macros.map((m) => [m.name, m.action])).toEqual([['Wind down', 'add']])
    pc.transfer.apply(result.token)
    expect(pc.macros.list()).toEqual([expect.objectContaining({ name: 'Wind down', steps: [LOCK] })])
    expect(readFileSync(pc.files.macros, 'utf8')).not.toContain('hotkey')
  })

  it('leaves out a credential it cannot read and still offers the ones it can', () => {
    const text = edited(loadedPc().transfer.buildBundle(loadedLocal(), { includeSecrets: true }), (d) => {
      d.version = SETTINGS_BUNDLE_VERSION + 1
      d.secrets.deviceLink = { server: SERVER, token: TOKEN, refreshToken: 'r' }
      d.secrets.apiKeys = { openai: 'sk-…' }
    })
    const result = preview(makePc('new').transfer.inspectText(text, local(), 's.json'))

    expect(result.skipped.map((s) => s.path)).toEqual(['secrets.apiKeys', 'secrets.deviceLink'])
    expect(result.secretLabels).toEqual([SECRET_LABEL.turn, SECRET_LABEL.microphone, SECRET_LABEL.macroText])
    expect(result.planWithSecrets!.secrets.map((s) => s.key)).toEqual(['turn', 'microphone', 'macroText'])
  })

  it('says so when a newer file holds nothing it does not understand', () => {
    const result = preview(makePc('new').transfer.inspectText(fromTheFuture(() => {}), local(), 's.json'))
    expect(result.skipped).toEqual([])
    expect(result.versionNote).toContain('Everything in it is understood by this version.')
  })

  it('refuses a newer file that declares this version cannot read it safely', () => {
    const pc = makePc('new', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])] })
    const before = stateOf(pc)

    const error = refusal(pc.transfer.inspectText(fromTheFuture(() => {}, SETTINGS_BUNDLE_VERSION + 1), local(), 's.json'))

    expect(error).toBe(
      `That settings file was written by a newer version of Sentinel (format ${SETTINGS_BUNDLE_VERSION + 2}) and cannot be read safely by this one, ` +
      `which understands format ${SETTINGS_BUNDLE_VERSION}. Update Sentinel on this PC, then import it again. Nothing was imported.`)
    expect(stateOf(pc)).toEqual(before)
  })

  it('still refuses a newer file that fails its checksum: leniency is about meaning, not integrity', () => {
    const draft = JSON.parse(fromTheFuture(() => {}))
    draft.settings.features.permissions.remoteControl = true
    expect(refusal(makePc('new').transfer.inspectText(JSON.stringify(draft), local(), 's.json'))).toContain('changed or damaged')
  })

  it('keeps this PC’s value for anything an older file does not carry', () => {
    // An earlier build that had not met "Type text into other windows" or the daily briefing.
    const text = edited(current(), (d) => {
      delete d.settings.features.permissions.typeText
      delete d.settings.quiet.dailyBriefing
      delete d.settings.voice
    })
    const here = local({ settings: settings({ permissions: permissions(['typeText']), language: 'es-ES', dailyBriefing: { enabled: true, time: '06:00' } }) })
    const pc = makePc('new', { policy: policy() })

    const result = preview(pc.transfer.inspectText(text, here, 's.json'))

    expect(result.notInFile).toBe(4)
    expect(result.skipped).toEqual([])
    expect(result.apply.settings).toMatchObject({ language: 'es-ES', dailyBriefing: { enabled: true, time: '06:00' } })
    expect(result.apply.settings.permissions).toMatchObject({ typeText: true, alwaysListening: false, openApps: true })
  })

  it('will not turn on background watching when the switch it depends on is off here and absent from the file', () => {
    const text = edited(current(), (d) => {
      d.settings.features.permissions.watchScreen = true
      delete d.settings.features.permissions.seeScreen
    })
    const result = preview(makePc('new').transfer.inspectText(text, local(), 's.json'))

    expect(result.skipped).toEqual([{
      path: 'features.permissions.watchScreen',
      label: '“Watch my screen in the background”',
      reason: 'needs “Look at my screen when I ask”, which is off on this PC',
    }])
    expect(result.apply.settings.permissions).toMatchObject({ watchScreen: false, seeScreen: false })
  })

  describe('an older file, read by a later version', () => {
    // No older format exists yet — version 1 is the first — so the conversion
    // path is driven the way the next format change will drive it: a reader
    // that understands a later version, with the step that gets there.
    // Format "2" here renames quiet.proactive and stores wait steps in seconds.
    const toV2: BundleMigration = (file) => {
      const settings = file.settings as any
      settings.quiet.talkFirst = settings.quiet.proactive
      delete settings.quiet.proactive
      return { ...file, version: 2 }
    }
    const toV3: BundleMigration = (file) => {
      const settings = file.settings as any
      settings.quiet.proactive = settings.quiet.talkFirst
      delete settings.quiet.talkFirst
      return { ...file, version: 3, minReaderVersion: 1 }
    }

    it('converts it one version at a time and then holds it to today’s rules', () => {
      const steps: number[] = []
      const pc = makePc('later', {
        policy: policy(),
        currentVersion: 3,
        migrations: { 1: (file) => { steps.push(1); return toV2(file) }, 2: (file) => { steps.push(2); return toV3(file) } },
      })

      const result = preview(pc.transfer.inspectText(JSON.stringify(current()), local(), 's.json'))

      expect(steps).toEqual([1, 2])
      expect(result).toMatchObject({ compatibility: 'older', formatVersion: 1, skipped: [] })
      expect(result.versionNote).toBe('Written by an older version of Sentinel (format 1). It was converted to the current format before being checked.')
      expect(result.plan.settings).toHaveLength(12)
      expect(pc.transfer.apply(result.token).ok).toBe(true)
      expect(JSON.parse(readFileSync(pc.files.proactive, 'utf8')).policy.enabled).toBe(true)
    })

    it('is strict about the result: a conversion that leaves something unknown rejects the file', () => {
      // toV2 alone leaves `quiet.talkFirst`, which a version-2 reader built on today's table does not know.
      const pc = makePc('later', { policy: policy(), currentVersion: 2, migrations: { 1: toV2 } })
      const before = stateOf(pc)
      expect(refusal(pc.transfer.inspectText(JSON.stringify(current()), local(), 's.json'))).toContain('“quiet.talkFirst” is not a setting this version of Sentinel knows')
      expect(stateOf(pc)).toEqual(before)
    })

    it.each<[string, Readonly<Record<number, BundleMigration>>]>([
      ['there is no conversion for its version', {}],
      ['a step in the chain is missing', { 1: toV2 }],
      ['a conversion throws', { 1: toV2, 2: () => { throw new Error('boom') } }],
      ['a conversion returns nonsense', { 1: toV2, 2: () => 'v3' as unknown as Record<string, unknown> }],
    ])('refuses it cleanly when %s', (_what, migrations) => {
      const pc = makePc('later', { policy: policy(), macros: [macro('k1', 'Keep me', [OPEN])], currentVersion: 3, migrations })
      const before = stateOf(pc)

      const error = refusal(pc.transfer.inspectText(JSON.stringify(current()), local(), 's.json'))

      expect(error).toBe(
        'That settings file was written by an older version of Sentinel (format 1) that this version can no longer convert. ' +
        'Export the settings again from an up-to-date Sentinel. Nothing was imported.')
      expect(stateOf(pc)).toEqual(before)
    })

    it('never lets a conversion see, or change, the file it was given', () => {
      const original = JSON.parse(JSON.stringify(current()))
      const mutate: BundleMigration = (file) => { (file.settings as any).quiet.proactive = 'corrupted'; throw new Error('halfway') }
      const read = readSettingsBundle(original, { current: 2, migrations: { 1: mutate } })
      expect(read.ok).toBe(false)
      expect(original).toEqual(JSON.parse(JSON.stringify(current())))
    })
  })
})

describe('the macro store, as an import uses it', () => {
  it('replaces the list in one write and refuses a list it could not read back', () => {
    const pc = makePc('store', { macros: [macro('m1', 'One', [OPEN])] })
    const next = [macro('m2', 'Two', [LOCK]), macro('m1', 'One', [OPEN])]
    pc.macros.replaceAll(next)
    expect(pc.macros.readStrict()).toEqual(next)

    const raw = readFileSync(pc.files.macros, 'utf8')
    expect(() => pc.macros.replaceAll([macro('a', 'Same', [OPEN]), macro('b', 'same', [OPEN])])).toThrow()
    expect(() => pc.macros.replaceAll([macro('a', 'A', [OPEN]), macro('a', 'B', [OPEN])])).toThrow()
    expect(() => pc.macros.replaceAll([{ ...macro('a', 'A', [OPEN]), steps: [{ type: 'run_shell' }] } as unknown as Macro])).toThrow()
    expect(readFileSync(pc.files.macros, 'utf8')).toBe(raw)
  })

  it('never replaces a file it cannot read', () => {
    const pc = makePc('store')
    writeFileSync(pc.files.macros, 'not json')
    expect(() => pc.macros.readStrict()).toThrow()
    expect(() => pc.macros.replaceAll([macro('m1', 'One', [OPEN])])).toThrow()
    expect(readFileSync(pc.files.macros, 'utf8')).toBe('not json')
  })
})
