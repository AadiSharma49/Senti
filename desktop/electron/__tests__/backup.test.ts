import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackupStore } from '../backup'
import {
  BACKUP_FORMAT,
  BACKUP_LIMITS,
  BACKUP_MAX_BYTES,
  BACKUP_PERMISSION_KEYS,
  BACKUP_VERSION,
  canonicalJson,
  type BackupBundle,
  type BackupPermissionKey,
  type BackupSettings,
} from '../../../shared/backupTypes'
import type { ConversationTurn } from '../../../shared/conversationTypes'
import type { Reminder } from '../../../shared/reminderTypes'
import type { ProactivePolicy } from '../../../shared/proactiveTypes'

/**
 * Backup and restore, as the main process owns it.
 *
 * The two promises under test: a file that is damaged, hand-edited or simply
 * not a backup is rejected whole — nothing on the PC is touched — and a good
 * file merges into what is already here instead of duplicating or replacing it.
 */

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

const settings = (over: Partial<BackupSettings> = {}): BackupSettings => ({
  permissions: Object.fromEntries(BACKUP_PERMISSION_KEYS.map((key) => [key, false])) as Record<BackupPermissionKey, boolean>,
  showWork: true,
  confirmActions: false,
  conversationHistory: true,
  dailyBriefing: { enabled: false, time: '09:00' },
  language: '',
  ...over,
})

const memory = (id: string, text: string, createdAt = 1) => ({ id, text, createdAt })
const reminder = (id: string, text: string, dueAt = NOW + HOUR): Reminder => ({ id, kind: 'reminder', text, dueAt, createdAt: 1 })
const turn = (id: string, text: string, at = 1): ConversationTurn => ({ id, conversationId: 'c1', role: 'user', text, at })
const policy = (over: Partial<ProactivePolicy> = {}): ProactivePolicy => ({
  enabled: false,
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
  ...over,
})

interface Seed {
  memories?: unknown[]
  conversations?: unknown[]
  reminders?: Reminder[]
  /** undefined leaves the file absent; null is "this PC has no policy yet". */
  policy?: ProactivePolicy | null
}

const dirs: string[] = []

function makePc(name: string, seed: Seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), `senti-backup-${name}-`))
  dirs.push(dir)
  const files = {
    memories: join(dir, 'memories.json'),
    conversations: join(dir, 'conversations.json'),
    reminders: join(dir, 'reminders.json'),
    proactive: join(dir, 'proactive.json'),
  }
  const pc = {
    dir,
    files,
    clock: { at: NOW },
    reminders: [] as Reminder[],
    failPolicySave: false,
    failReminderIds: new Set<string>(),
    store: undefined as unknown as ReturnType<typeof createBackupStore>,
  }
  if (seed.memories) writeFileSync(files.memories, JSON.stringify(seed.memories))
  if (seed.conversations) writeFileSync(files.conversations, JSON.stringify(seed.conversations))
  if (seed.reminders) {
    pc.reminders = seed.reminders.map((r) => ({ ...r }))
    writeFileSync(files.reminders, JSON.stringify(pc.reminders))
  }
  if (seed.policy !== undefined) writeFileSync(files.proactive, JSON.stringify({ policy: seed.policy, entries: [] }))

  // The one object the fake adapters and the test both hold, so a failure
  // injected here is seen by the store and its effect is visible to the test.
  pc.store = createBackupStore({
    files: {
      memories: () => files.memories,
      conversations: () => files.conversations,
      reminders: () => files.reminders,
      proactive: () => files.proactive,
    },
    // Stands in for the scheduler: the list in memory and the file on disk
    // always move together, and a write can be made to fail on demand.
    reminders: {
      list: () => pc.reminders.map((r) => ({ ...r })),
      replaceAll: (list) => {
        if (list.some((r) => pc.failReminderIds.has(r.id))) throw new Error('the reminders could not be saved')
        pc.reminders = list.map((r) => ({ ...r }))
        writeFileSync(files.reminders, JSON.stringify(pc.reminders))
      },
    },
    policy: {
      save: (value) => {
        if (pc.failPolicySave) return false
        writeFileSync(files.proactive, JSON.stringify({ policy: value, entries: [] }))
        return true
      },
    },
    now: () => pc.clock.at,
  })
  return pc
}

/** A record carrying a field no store should ever see; the cast keeps the test honest about the shape. */
const withExtra = <T>(value: T, extra: Record<string, unknown>) => ({ ...(value as object), ...extra }) as T

type Pc = ReturnType<typeof makePc>

/** Everything a restore could possibly have changed, as plain bytes. */
const stateOf = (pc: Pc) => ({
  files: Object.values(pc.files).map((file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)),
  reminders: JSON.stringify(pc.reminders),
})

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** What someone who knows the format would do after editing a file by hand. */
const reseal = (bundle: BackupBundle): BackupBundle => ({ ...bundle, checksum: `sha256:${sha256(canonicalJson(bundle.data))}` })

const writeBundle = (file: string, value: unknown) =>
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))

/** A PC with one of everything, and a backup of it as the starting point for tampering. */
function sourceWithBundle(name = 'source', seed: Seed = {}) {
  const pc = makePc(name, {
    memories: [memory('m1', 'Likes tea')],
    conversations: [turn('t1', 'What time is it?')],
    reminders: [reminder('r1', 'Call Priya')],
    policy: policy(),
    ...seed,
  })
  const bundle = pc.store.buildBundle(settings())
  return { pc, bundle }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('export', () => {
  it('writes one file holding everything a restore needs', () => {
    const pc = makePc('export', {
      memories: [memory('m1', 'Likes tea'), { ...memory('m2', 'Has a dog', 2), source: 'learned' }],
      conversations: [turn('t1', 'What time is it?'), { ...turn('t2', 'Nine.', 2), role: 'assistant' }],
      reminders: [reminder('r1', 'Call Priya'), { ...reminder('r2', 'Pasta', NOW + 2 * HOUR), kind: 'timer', durationMs: 600_000 }],
      policy: policy({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } }),
    })
    const before = stateOf(pc)
    const file = join(pc.dir, 'backup.json')

    const result = pc.store.exportToFile(file, settings({ showWork: false, language: 'fr' }))

    expect(result).toEqual({ ok: true, path: file, counts: { memories: 2, reminders: 2, conversations: 2 } })
    const bundle = readJson(file) as BackupBundle
    expect(Object.keys(bundle).sort()).toEqual(['checksum', 'data', 'exportedAt', 'format', 'version'])
    expect(bundle.format).toBe(BACKUP_FORMAT)
    expect(bundle.version).toBe(BACKUP_VERSION)
    expect(bundle.exportedAt).toBe(NOW)
    expect(Object.keys(bundle.data).sort()).toEqual(['conversations', 'memories', 'policy', 'reminders', 'settings'])
    expect(bundle.checksum).toBe(`sha256:${sha256(canonicalJson(bundle.data))}`)
    expect(bundle.data.settings.showWork).toBe(false)
    expect(bundle.data.settings.language).toBe('fr')
    expect(bundle.data.policy).toEqual({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } })
    // Exporting reads; it never rewrites what is on this PC.
    expect(stateOf(pc)).toEqual(before)
  })

  it('leaves out credentials, the server address and anything else that must not travel in a plain file', () => {
    const pc = makePc('exclusions', {
      // Fields a store might one day carry alongside the known ones.
      memories: [withExtra(memory('m1', 'Likes tea'), { deviceToken: 'SECRET-DEVICE-TOKEN' })],
      reminders: [withExtra(reminder('r1', 'Call Priya'), { pairingKey: 'SECRET-PAIRING-KEY' })],
      conversations: [withExtra(turn('t1', 'Hello'), { turnCredentials: 'SECRET-TURN-CREDENTIAL' })],
      policy: policy(),
    })
    // Files that live next to the data a backup does carry.
    writeFileSync(join(pc.dir, 'device.json'), JSON.stringify({ token: 'SECRET-DEVICE-TOKEN', server: 'https://SECRET-SERVER-ADDRESS' }))
    writeFileSync(join(pc.dir, 'pairing.json'), JSON.stringify({ key: 'SECRET-PAIRING-KEY' }))
    writeFileSync(join(pc.dir, 'mic.json'), JSON.stringify({ id: 'SECRET-MICROPHONE' }))
    const file = join(pc.dir, 'backup.json')

    expect(pc.store.exportToFile(file, settings()).ok).toBe(true)

    const text = readFileSync(file, 'utf8')
    for (const secret of ['SECRET-DEVICE-TOKEN', 'SECRET-PAIRING-KEY', 'SECRET-TURN-CREDENTIAL', 'SECRET-SERVER-ADDRESS', 'SECRET-MICROPHONE']) {
      expect(text).not.toContain(secret)
    }
    const data = (readJson(file) as BackupBundle).data
    expect(Object.keys(data.memories[0]).sort()).toEqual(['createdAt', 'id', 'text'])
    expect(Object.keys(data.reminders[0]).sort()).toEqual(['createdAt', 'dueAt', 'id', 'kind', 'text'])
    expect(Object.keys(data.conversations[0]).sort()).toEqual(['at', 'conversationId', 'id', 'role', 'text'])
    // The proactive switch travels as the policy, not as a second permission.
    expect(Object.keys(data.settings.permissions).sort()).toEqual([...BACKUP_PERMISSION_KEYS].sort())
    expect(Object.keys(data.settings)).toEqual(['permissions', 'showWork', 'confirmActions', 'conversationHistory', 'dailyBriefing', 'language'])
  })

  it('writes no file at all when this PC holds something it cannot read', () => {
    const pc = makePc('unreadable-export', { memories: [memory('m1', 'Likes tea')], policy: policy() })
    writeFileSync(pc.files.memories, '{ not json')
    const file = join(pc.dir, 'backup.json')

    const result = pc.store.exportToFile(file, settings())

    expect(result.ok).toBe(false)
    expect(result.error).toContain('No backup was written')
    expect(existsSync(file)).toBe(false)
  })
})

describe('validation', () => {
  const target = () =>
    makePc('target', {
      memories: [memory('m1', 'Likes tea')],
      conversations: [turn('t1', 'What time is it?')],
      reminders: [reminder('r1', 'Call Priya')],
      policy: policy(),
    })

  it('rejects a damaged, hand-edited or foreign file without touching anything', () => {
    const { bundle } = sourceWithBundle()
    const pc = target()
    const file = join(pc.dir, 'import.json')
    const before = stateOf(pc)

    const oversized = join(pc.dir, 'huge.json')
    writeFileSync(oversized, Buffer.alloc(BACKUP_MAX_BYTES + 1, 0x20))

    const cases: Array<[string, unknown, RegExp]> = [
      ['truncated', JSON.stringify(bundle).slice(0, 120), /not valid JSON/],
      ['not json', 'this is not a backup', /not valid JSON/],
      ['a json array', '[]', /not a Sentinel backup/],
      ['another format', { ...bundle, format: 'some-other-app' }, /not a Sentinel backup/],
      ['a newer format', { ...bundle, version: BACKUP_VERSION + 1 }, /different version of Sentinel/],
      ['an older format', { ...bundle, version: 0 }, /different version of Sentinel/],
      ['an extra top-level field', { ...bundle, note: 'hello' }, /unexpected shape/],
      ['a missing checksum', { format: bundle.format, version: bundle.version, exportedAt: bundle.exportedAt, data: bundle.data }, /unexpected shape/],
      ['a malformed checksum', { ...bundle, checksum: 'sha256:not-a-hash' }, /changed or damaged/],
      ['an edited record', { ...bundle, data: { ...bundle.data, memories: [memory('m1', 'Likes coffee instead')] } }, /changed or damaged/],
      ['an edited preference', { ...bundle, data: { ...bundle.data, settings: settings({ showWork: false }) } }, /changed or damaged/],
      ['a removed record', { ...bundle, data: { ...bundle.data, memories: [] } }, /changed or damaged/],
      // Past the checksum: the file was rewritten by someone who knew the format.
      ['a resealed empty memory', reseal({ ...bundle, data: { ...bundle.data, memories: [memory('m1', '   ')] } }), /memory 1 is not a memory/],
      ['a resealed memory with no id', reseal({ ...bundle, data: { ...bundle.data, memories: [{ text: 'No id', createdAt: 1 }] as unknown as BackupBundle['data']['memories'] } }), /memory 1 is not a memory/],
      ['a resealed memory with a script id', reseal({ ...bundle, data: { ...bundle.data, memories: [memory('<script>', 'Likes tea')] } }), /memory 1 is not a memory/],
      ['a resealed repeated memory id', reseal({ ...bundle, data: { ...bundle.data, memories: [memory('m1', 'One'), memory('m1', 'Two')] } }), /repeats an id/],
      ['a resealed unknown section', reseal({ ...bundle, data: { ...bundle.data, credentials: { token: 'x' } } as BackupBundle['data'] }), /unknown section/],
      ['a resealed missing section', reseal({ ...bundle, data: { ...bundle.data, reminders: undefined } as unknown as BackupBundle['data'] }), /reminders section is missing/],
      ['a resealed reminder with no due time', reseal({ ...bundle, data: { ...bundle.data, reminders: [{ id: 'r1', kind: 'reminder', text: 'x', createdAt: 1 }] as unknown as BackupBundle['data']['reminders'] } }), /reminder 1 is not a reminder/],
      ['a resealed repeated reminder id', reseal({ ...bundle, data: { ...bundle.data, reminders: [reminder('r1', 'One'), reminder('r1', 'Two')] } }), /repeats an id/],
      ['a resealed conversation turn with no text', reseal({ ...bundle, data: { ...bundle.data, conversations: [turn('t1', '')] } }), /conversation turn 1 is not a turn/],
      ['a resealed impossible watch setting', reseal({ ...bundle, data: { ...bundle.data, settings: settings({ permissions: { ...settings().permissions, watchScreen: true } }) } }), /Watch my screen in the background/],
      ['a resealed invalid briefing time', reseal({ ...bundle, data: { ...bundle.data, settings: settings({ dailyBriefing: { enabled: true, time: '25:00' } }) } }), /daily briefing schedule/],
      ['a resealed invalid language', reseal({ ...bundle, data: { ...bundle.data, settings: settings({ language: 'not a language tag' }) } }), /reply language/],
      ['a resealed invalid quiet hours', reseal({ ...bundle, data: { ...bundle.data, policy: { enabled: true, quietHours: { enabled: true, start: '99:99', end: '07:00' } } } }), /proactive policy is not valid/],
      [
        'a resealed file over the memory limit',
        reseal({ ...bundle, data: { ...bundle.data, memories: Array.from({ length: BACKUP_LIMITS.memories + 1 }, (_, i) => memory(`m${i}`, `Fact ${i}`)) } }),
        /Sentinel keeps at most/,
      ],
    ]

    for (const [name, value, message] of cases) {
      writeBundle(file, value)
      const result = pc.store.inspectFile(file, settings())
      expect(result, name).toMatchObject({ ok: false })
      expect((result as { error: string }).error, name).toMatch(message)
      expect((result as { error: string }).error, name).toContain('Nothing was imported')
      expect(stateOf(pc), name).toEqual(before)
      // A rejected file leaves nothing behind that a later confirm could apply.
      expect(pc.store.apply('any-token').ok, name).toBe(false)
    }

    const tooBig = pc.store.inspectFile(oversized, settings())
    expect(tooBig).toMatchObject({ ok: false })
    expect((tooBig as { error: string }).error).toMatch(/too large/)
    expect(stateOf(pc)).toEqual(before)

    const missing = pc.store.inspectFile(join(pc.dir, 'nope.json'), settings())
    expect(missing).toMatchObject({ ok: false })
    expect((missing as { error: string }).error).toContain('Nothing was imported')
  })

  it('rejects a file whose data was swapped for another valid file’s', () => {
    const { bundle } = sourceWithBundle('source-a')
    const { bundle: other } = sourceWithBundle('source-b', { memories: [memory('m9', 'Something else entirely')] })
    const pc = target()
    const file = join(pc.dir, 'import.json')
    const before = stateOf(pc)

    writeBundle(file, { ...bundle, data: other.data })

    const result = pc.store.inspectFile(file, settings())
    expect(result).toMatchObject({ ok: false })
    expect((result as { error: string }).error).toMatch(/changed or damaged/)
    expect(stateOf(pc)).toEqual(before)
  })

  it('refuses to import when this PC’s own files cannot be read, rather than replacing them', () => {
    const { bundle } = sourceWithBundle()

    for (const [fileKey, raw] of [
      ['memories', '{ not json'],
      ['memories', JSON.stringify([{ id: 'm1', text: 'no createdAt' }])],
      ['conversations', JSON.stringify([{ id: 't1' }])],
      ['reminders', JSON.stringify([{ id: 'r1', kind: 'nonsense' }])],
      ['proactive', 'null'],
      ['proactive', JSON.stringify({ policy: { enabled: 'yes' } })],
    ] as const) {
      const pc = makePc(`unreadable-${fileKey}`, {
        memories: [memory('m1', 'Likes tea')],
        conversations: [turn('t1', 'What time is it?')],
        reminders: [reminder('r1', 'Call Priya')],
        policy: policy(),
      })
      const local = join(pc.dir, 'import.json')
      writeBundle(local, bundle)
      writeFileSync(pc.files[fileKey], raw)
      const before = stateOf(pc)

      const result = pc.store.inspectFile(local, settings())
      expect(result, `${fileKey}: ${raw}`).toMatchObject({ ok: false })
      expect((result as { error: string }).error).toContain("This PC's")
      expect((result as { error: string }).error).toContain('Nothing was imported')
      expect(stateOf(pc), `${fileKey}: ${raw}`).toEqual(before)
    }
  })

  it('imports a resealed file’s records without the fields someone added to them', () => {
    const { bundle } = sourceWithBundle()
    const pc = makePc('injected', { policy: policy() })
    const file = join(pc.dir, 'import.json')
    writeBundle(
      file,
      reseal({
        ...bundle,
        data: {
          ...bundle.data,
          memories: [withExtra(memory('m1', 'Likes tea'), { deviceToken: 'SECRET-DEVICE-TOKEN' })],
          reminders: [withExtra(reminder('r1', 'Call Priya'), { pairingKey: 'SECRET-PAIRING-KEY' })],
          conversations: [withExtra(turn('t1', 'What time is it?'), { audio: 'SECRET-AUDIO' })],
        },
      }),
    )

    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    expect(pc.store.apply((preview as { token: string }).token)).toMatchObject({ ok: true })

    expect(readJson(pc.files.memories)).toEqual([memory('m1', 'Likes tea')])
    expect(readJson(pc.files.reminders)).toEqual([reminder('r1', 'Call Priya')])
    expect(readJson(pc.files.conversations)).toEqual([turn('t1', 'What time is it?')])
    const onDisk = `${readFileSync(pc.files.memories, 'utf8')}${readFileSync(pc.files.reminders, 'utf8')}${readFileSync(pc.files.conversations, 'utf8')}`
    expect(onDisk).not.toContain('SECRET')
  })
})

describe('restore', () => {
  it('merges what is missing and leaves what is already here alone', () => {
    const pc = makePc('merge', {
      memories: [memory('m1', 'Likes tea'), memory('keep', 'Only on this PC')],
      conversations: [turn('t1', 'What time is it?'), turn('keep-turn', 'Only here')],
      reminders: [reminder('r1', 'Call Priya'), reminder('keep-reminder', 'Only here')],
      policy: policy(),
    })
    const source = makePc('merge-source', {
      memories: [
        memory('m1', 'Likes tea'), // same id
        memory('m1-again', 'likes   TEA'), // same words, different id and spacing
        memory('m2', 'Has a dog'),
      ],
      conversations: [turn('t1', 'What time is it?'), turn('t2', 'Nine.', 2)],
      reminders: [
        reminder('r1', 'Call Priya'), // same id
        reminder('r1-again', 'Call Priya'), // same kind, words and time
        reminder('r2', 'Water the plants', NOW + 5 * HOUR),
      ],
      policy: policy(),
    })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))
    const before = stateOf(pc)

    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.fileName).toBe('import.json')
    expect(preview.exportedAt).toBe(NOW)
    expect(preview.plan.add).toEqual({ memories: 1, reminders: 1, conversations: 1 })
    expect(preview.plan.present).toEqual({ memories: 2, reminders: 2, conversations: 1 })
    expect(preview.plan.notAdded).toEqual({ memories: 0, reminders: 0, conversations: 0 })
    expect(preview.plan.pastReminders).toBe(0)
    expect(preview.summary).toBe('This will add 1 memory, 1 reminder, 1 conversation turn. Nothing will be deleted.')
    // A preview shows; it does not apply.
    expect(stateOf(pc)).toEqual(before)

    expect(pc.store.apply(preview.token)).toEqual({ ok: true, applied: { memories: 1, reminders: 1, conversations: 1 } })

    expect(readJson(pc.files.memories).map((m: { id: string }) => m.id)).toEqual(['m1', 'keep', 'm2'])
    expect(readJson(pc.files.conversations).map((t: { id: string }) => t.id)).toEqual(['t1', 'keep-turn', 't2'])
    expect(pc.reminders.map((r) => r.id)).toEqual(['r1', 'keep-reminder', 'r2'])
    expect(readJson(pc.files.reminders).map((r: { id: string }) => r.id)).toEqual(['r1', 'keep-reminder', 'r2'])

    // Restoring the same file again has nothing left to do, and still adds nothing twice.
    const second = pc.store.inspectFile(file, settings())
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.plan.add).toEqual({ memories: 0, reminders: 0, conversations: 0 })
    expect(second.plan.present).toEqual({ memories: 3, reminders: 3, conversations: 2 })
    expect(second.summary).toBe('This backup matches what is already on this PC — nothing will change.')
    const afterFirst = stateOf(pc)
    expect(pc.store.apply(second.token)).toEqual({ ok: true, applied: { memories: 0, reminders: 0, conversations: 0 } })
    expect(stateOf(pc)).toEqual(afterFirst)
  })

  it('does not restore reminders whose time has already passed', () => {
    const pc = makePc('past', { policy: policy() })
    const source = makePc('past-source', {
      reminders: [reminder('future', 'Call Priya', NOW + HOUR), reminder('past', 'Old thing', NOW - HOUR)],
      policy: policy(),
    })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))

    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan.add.reminders).toBe(1)
    expect(preview.plan.pastReminders).toBe(1)

    expect(pc.store.apply(preview.token)).toMatchObject({ ok: true, applied: { reminders: 1 } })
    expect(pc.reminders.map((r) => r.id)).toEqual(['future'])
  })

  it('never evicts what is already here to make room, and says what did not fit', () => {
    const full = Array.from({ length: BACKUP_LIMITS.memories }, (_, i) => memory(`local${i}`, `Local fact ${i}`))
    const pc = makePc('full', { memories: full, policy: policy() })
    const source = makePc('full-source', { memories: [memory('new1', 'A new fact'), memory('new2', 'Another new fact')], policy: policy() })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))
    const before = stateOf(pc)

    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan.add.memories).toBe(0)
    expect(preview.plan.notAdded.memories).toBe(2)
    expect(preview.plan.present.memories).toBe(0)

    expect(pc.store.apply(preview.token)).toMatchObject({ ok: true, applied: { memories: 0 } })
    expect(stateOf(pc)).toEqual(before)
  })

  it('shows every preference it would overwrite, and flags the ones that grant new access', () => {
    const current = settings()
    const pc = makePc('settings', { policy: policy() })
    const source = makePc('settings-source', { policy: policy({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } }) })
    const file = join(pc.dir, 'import.json')
    writeBundle(
      file,
      source.store.buildBundle(
        settings({
          permissions: { ...current.permissions, seeScreen: true, clipboardSync: true },
          showWork: false,
          confirmActions: true,
          conversationHistory: false,
          dailyBriefing: { enabled: true, time: '07:30' },
          language: 'fr',
        }),
      ),
    )

    const preview = pc.store.inspectFile(file, current)
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const byKey = Object.fromEntries(preview.plan.settings.map((change) => [change.key, change]))
    expect(Object.keys(byKey).sort()).toEqual([
      'confirmActions',
      'conversationHistory',
      'dailyBriefing.enabled',
      'dailyBriefing.time',
      'language',
      'permissions.clipboardSync',
      'permissions.seeScreen',
      'policy.enabled',
      'policy.quietHours.enabled',
      'policy.quietHours.end',
      'policy.quietHours.start',
      'showWork',
    ])
    expect(byKey['permissions.seeScreen']).toMatchObject({ from: 'off', to: 'on', grants: true })
    expect(byKey['permissions.clipboardSync']).toMatchObject({ from: 'off', to: 'on', grants: true })
    expect(byKey['showWork']).toMatchObject({ from: 'on', to: 'off', grants: false })
    expect(byKey['dailyBriefing.time']).toMatchObject({ from: '09:00', to: '07:30' })
    expect(byKey.language).toMatchObject({ from: 'follows the system', to: 'fr' })
    expect(byKey['policy.enabled']).toMatchObject({ from: 'off', to: 'on', grants: true })
    // The proactive switch is never listed as a permission of its own.
    expect(Object.keys(byKey).some((key) => key.includes('proactive'))).toBe(false)
    expect(preview.plan.unchangedSettings).toBe(BACKUP_PERMISSION_KEYS.length + 10 - preview.plan.settings.length)
    expect(preview.summary).toBe('This will overwrite 12 settings. Nothing will be deleted.')

    expect(pc.store.apply(preview.token).ok).toBe(true)
    expect(readJson(pc.files.proactive).policy).toEqual({ enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } })
  })

  it('leaves a policy that already matches alone', () => {
    const pc = makePc('same-policy', { policy: policy({ enabled: true }) })
    const source = makePc('same-policy-source', { policy: policy({ enabled: true }) })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))
    const before = stateOf(pc)

    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan.settings).toEqual([])
    expect(pc.store.apply(preview.token).ok).toBe(true)
    expect(stateOf(pc)).toEqual(before)
  })
})

describe('applying only what was previewed', () => {
  const setup = (name: string) => {
    const pc = makePc(name, {
      memories: [memory('m1', 'Likes tea')],
      conversations: [turn('t1', 'What time is it?')],
      reminders: [reminder('r1', 'Call Priya')],
      policy: policy(),
    })
    const source = makePc(`${name}-source`, {
      memories: [memory('m1', 'Likes tea'), memory('m2', 'Has a dog')],
      conversations: [turn('t1', 'What time is it?'), turn('t2', 'Nine.', 2)],
      reminders: [reminder('r1', 'Call Priya'), reminder('r2', 'Water the plants', NOW + 5 * HOUR)],
      policy: policy({ enabled: true }),
    })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))
    return { pc, file }
  }

  it('refuses when this PC changed after the preview, and applies nothing', () => {
    const { pc, file } = setup('stale')
    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan.add.memories).toBe(1)

    // Something else wrote to this PC between the preview and the confirm: a
    // memory with the words the preview promised to add is already here, so
    // the plan the user was shown is no longer what would happen.
    writeFileSync(pc.files.memories, JSON.stringify([memory('m1', 'Likes tea'), memory('m3', 'has a  DOG')]))
    const before = stateOf(pc)

    const result = pc.store.apply(preview.token)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Something changed on this PC after the preview/)
    expect(stateOf(pc)).toEqual(before)
    // The preview is spent; a second confirm cannot apply an older plan either.
    expect(pc.store.apply(preview.token).ok).toBe(false)
  })

  it('refuses when the policy changed after the preview, and applies nothing', () => {
    const { pc, file } = setup('stale-policy')
    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return

    writeFileSync(pc.files.proactive, JSON.stringify({ policy: policy({ enabled: true }), entries: [] }))
    const before = stateOf(pc)

    expect(pc.store.apply(preview.token)).toMatchObject({ ok: false })
    expect(stateOf(pc)).toEqual(before)
  })

  it('refuses a preview that has expired', () => {
    const { pc, file } = setup('expiry')
    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const before = stateOf(pc)

    pc.clock.at = NOW + 11 * 60_000

    const result = pc.store.apply(preview.token)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/expired/)
    expect(stateOf(pc)).toEqual(before)
  })

  it('takes a token once, and only the one that was issued', () => {
    const { pc, file } = setup('token')
    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const before = stateOf(pc)

    expect(pc.store.apply('not-the-token')).toMatchObject({ ok: false })
    expect(pc.store.apply(undefined)).toMatchObject({ ok: false })
    expect(pc.store.apply(null)).toMatchObject({ ok: false })
    expect(stateOf(pc)).toEqual(before)

    expect(pc.store.apply(preview.token).ok).toBe(true)
    const after = stateOf(pc)
    expect(pc.store.apply(preview.token)).toMatchObject({ ok: false })
    expect(stateOf(pc)).toEqual(after)
  })

  it('drops a preview the user declined, so it can never be applied afterwards', () => {
    const { pc, file } = setup('cancel')
    const preview = pc.store.inspectFile(file, settings())
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const before = stateOf(pc)

    expect(pc.store.cancel(preview.token)).toBe(true)
    expect(pc.store.cancel(preview.token)).toBe(false)
    expect(pc.store.apply(preview.token)).toMatchObject({ ok: false })
    expect(stateOf(pc)).toEqual(before)
  })

  it('only holds one preview at a time', () => {
    const { pc, file } = setup('single')
    const first = pc.store.inspectFile(file, settings())
    const second = pc.store.inspectFile(file, settings())
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.token).not.toBe(first.token)

    expect(pc.store.apply(first.token)).toMatchObject({ ok: false })
    expect(pc.store.apply(second.token)).toMatchObject({ ok: true })
  })
})

describe('all-or-nothing', () => {
  const setup = (name: string) => {
    const pc = makePc(name, {
      memories: [memory('m1', 'Likes tea')],
      conversations: [turn('t1', 'What time is it?')],
      reminders: [reminder('r1', 'Call Priya')],
      policy: policy(),
    })
    const source = makePc(`${name}-source`, {
      memories: [memory('m1', 'Likes tea'), memory('m2', 'Has a dog')],
      conversations: [turn('t1', 'What time is it?'), turn('t2', 'Nine.', 2)],
      reminders: [reminder('r1', 'Call Priya'), reminder('r2', 'Water the plants', NOW + 5 * HOUR)],
      policy: policy({ enabled: true }),
    })
    const file = join(pc.dir, 'import.json')
    writeBundle(file, source.store.buildBundle(settings()))
    const preview = pc.store.inspectFile(file, settings())
    if (!preview.ok) throw new Error('expected a valid preview')
    return { pc, preview, before: stateOf(pc) }
  }

  it('puts every file back when the last step fails', () => {
    const { pc, preview, before } = setup('policy-failure')
    pc.failPolicySave = true

    const result = pc.store.apply(preview.token)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('Nothing was imported')
    expect(result.error).toContain('Everything on this PC is as it was')
    expect(stateOf(pc)).toEqual(before)
    expect(pc.store.apply(preview.token).ok).toBe(false)
  })

  it('puts every file back when a step in the middle fails', () => {
    const { pc, preview, before } = setup('reminder-failure')
    pc.failReminderIds.add('r2')

    const result = pc.store.apply(preview.token)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('Nothing was imported')
    expect(result.error).toContain('Everything on this PC is as it was')
    // Memories and conversations were already written by then; both are back.
    expect(stateOf(pc)).toEqual(before)
    expect(readJson(pc.files.memories).map((m: { id: string }) => m.id)).toEqual(['m1'])
    expect(readJson(pc.files.conversations).map((t: { id: string }) => t.id)).toEqual(['t1'])
    expect(pc.reminders.map((r) => r.id)).toEqual(['r1'])
  })

  it('says so when the previous state could not be fully put back', () => {
    const { pc, preview } = setup('partial-rollback')
    // The reminders fail on the way in and on the way back out.
    pc.failReminderIds.add('r2')
    pc.failReminderIds.add('r1')

    const result = pc.store.apply(preview.token)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('could not be fully put back')
  })
})
