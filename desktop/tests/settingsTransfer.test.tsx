// @vitest-environment jsdom
/**
 * Settings export and import, end to end: the Control Center card driving the
 * real main-process logic over a bridge shaped like the IPC one, with a real
 * file in between. Only the native dialogs are stand-ins.
 *
 * The questions asked here are the user's: is anything private in the file I
 * was not warned about, was I warned when I asked for it, and did anything
 * change before I saw what would.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SettingsTransferSection from '../src/components/common/SettingsTransferSection'
import { createSettingsTransfer } from '../electron/settingsTransfer'
import { MacroStore } from '../electron/macros'
import { AudioCapture } from '../src/services/audioCapture'
import { LANG_KEY } from '../src/services/greetingService'
import { applyTransferSecrets, collectTransferState } from '../src/services/settingsTransfer'
import { getTurn, setTurn } from '../src/services/webrtc'
import { useMacroStore } from '../src/state/macroStore'
import {
  CONFIRM_ACTIONS_KEY,
  DAILY_BRIEFING_KEY,
  DEFAULT_PERMISSIONS,
  PERMISSIONS_KEY,
  useSettingsStore,
} from '../src/state/settingsStore'
import { canonicalJson } from '../../shared/backupTypes'
import { macroStepsHash, type Macro, type MacroStep } from '../../shared/macroTypes'
import type { ProactivePolicy } from '../../shared/proactiveTypes'
import { SECRET_KEYS, SECRET_LABEL, SETTINGS_BUNDLE_VERSION, type SettingsBundle } from '../../shared/settingsBundleTypes'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SERVER = 'https://senti.example'
const TOKEN = 'dev_tok_3f9a-PRIVATE-do-not-leak'
const TURN_PASS = 'relay-pass-PRIVATE'
const MIC_ID = 'a1b2c3d4-mic-device-id-PRIVATE'
const TYPED = 'hunter2-PRIVATE-password'
const PRIVATE = [TOKEN, TURN_PASS, 'relay-user-PRIVATE', MIC_ID, TYPED]

const OPEN: MacroStep = { type: 'open_app', app: 'Chrome' }
const TYPE: MacroStep = { type: 'type_text', text: TYPED }
const LOCK: MacroStep = { type: 'run_command', action: 'lock_workstation', args: {} }
const macro = (id: string, name: string, steps: MacroStep[]): Macro => ({
  id, name, steps, createdAt: 1, approvedStepsHash: macroStepsHash(steps), runCount: 2, lastRun: null,
})

const QUIET: ProactivePolicy = { enabled: true, quietHours: { enabled: true, start: '23:00', end: '06:30' } }
const CLOSED: ProactivePolicy = { enabled: false, quietHours: { enabled: false, start: '22:00', end: '07:00' } }

const dirs: string[] = []

/** One PC's main process: its files, its token vault, and the answers its native dialogs will give. */
function makeMain(seed: { policy?: ProactivePolicy; macros?: Macro[]; token?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'senti-transfer-ui-'))
  dirs.push(dir)
  const files = { proactive: join(dir, 'proactive.json'), macros: join(dir, 'macros.json') }
  writeFileSync(files.proactive, JSON.stringify({ policy: seed.policy ?? CLOSED, entries: [] }))
  if (seed.macros) writeFileSync(files.macros, JSON.stringify(seed.macros))
  const macros = new MacroStore({ file: files.macros })
  const main = {
    dir,
    files,
    macros,
    vault: { token: seed.token ?? null as string | null },
    /** Where the save dialog "chose", and which file the open dialog "chose". */
    savePath: join(dir, 'exported.json') as string | null,
    openPath: join(dir, 'exported.json'),
    confirmSecrets: vi.fn(async (_labels: string[]) => true),
    choosePath: vi.fn(async (_name: string) => main.savePath),
    confirmDeviceLink: vi.fn(async (_info: { server: string; replaces: boolean }) => true),
    failPolicySave: false,
    transfer: undefined as unknown as ReturnType<typeof createSettingsTransfer>,
  }
  const policy = () => JSON.parse(readFileSync(files.proactive, 'utf8')).policy as ProactivePolicy
  main.transfer = createSettingsTransfer({
    appVersion: () => '0.2.0',
    policyFile: () => files.proactive,
    policy: {
      save: (value) => {
        if (main.failPolicySave) return false
        writeFileSync(files.proactive, JSON.stringify({ policy: value, entries: [] }))
        return true
      },
    },
    macros,
    deviceLink: {
      server: () => SERVER,
      present: () => main.vault.token !== null,
      read: () => main.vault.token,
      save: (token) => { main.vault.token = token; return true },
      clear: () => { main.vault.token = null },
    },
  })
  // Everything crosses the bridge by value, as it does over IPC.
  const wire = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const bridge = {
    settingsExport: vi.fn(async (local: unknown, options: unknown) =>
      wire(await main.transfer.exportWithPrompts(wire(local), wire(options), { confirmSecrets: main.confirmSecrets, choosePath: main.choosePath }))),
    settingsImportInspect: vi.fn(async (local: unknown) => wire(main.transfer.inspectFile(main.openPath, wire(local)))),
    settingsImportApply: vi.fn(async (token: unknown, options: unknown) =>
      wire(await main.transfer.applyWithPrompts(token, wire(options), { confirmDeviceLink: main.confirmDeviceLink }))),
    settingsImportCancel: vi.fn(async (token: unknown) => main.transfer.cancel(token)),
    readProactiveData: () => ({ policy: policy(), entries: [] }),
    saveProactivePolicy: (value: unknown) => { writeFileSync(files.proactive, JSON.stringify({ policy: value, entries: [] })); return true },
    macroList: async () => wire(macros.list()),
    tokenPresent: async () => main.vault.token !== null,
  }
  return { ...main, bridge, policy, main }
}

/** A window as a fresh install has it. */
function freshWindow() {
  localStorage.clear()
  useSettingsStore.setState({
    permissions: { ...DEFAULT_PERMISSIONS, proactive: false },
    showWork: true,
    confirmActions: false,
    conversationHistory: true,
    dailyBriefing: { enabled: false, time: '09:00', skippedDate: null, lastRunDate: null, lastDeliveredDate: null },
    quietHours: { ...CLOSED.quietHours },
    proactivePolicySaveFailed: false,
  })
  useMacroStore.setState({ macros: [] })
}

/** The window of a PC that has been lived in: changed switches, a language, a relay, a chosen microphone. */
function livedInWindow() {
  freshWindow()
  useSettingsStore.setState({
    permissions: { ...DEFAULT_PERMISSIONS, closeApps: true, typeText: true, files: false },
    confirmActions: true,
    dailyBriefing: { enabled: true, time: '08:15', skippedDate: null, lastRunDate: null, lastDeliveredDate: null },
  })
  localStorage.setItem(LANG_KEY, 'hi-IN')
  setTurn({ urls: 'turn:relay.example:3478', username: 'relay-user-PRIVATE', credential: TURN_PASS })
  AudioCapture.chooseMic(MIC_ID, 'Yeti Stereo Microphone')
}

const livedInMain = () => makeMain({
  policy: QUIET,
  macros: [macro('m1', 'Morning setup', [OPEN, TYPE, LOCK]), macro('m2', 'Wind down', [LOCK])],
  token: TOKEN,
})

let container: HTMLDivElement
let root: Root

const q = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)]
const text = (testId: string) => q(testId)?.textContent ?? ''
const click = async (el: HTMLElement | null) => {
  expect(el, 'expected an element to click').not.toBeNull()
  await act(async () => {
    el!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mount(bridge: unknown) {
  window.senti = bridge as Window['senti']
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(<SettingsTransferSection />)
  })
}

async function unmount() {
  await act(async () => {
    root.unmount()
  })
  container.remove()
}

/** Export from a lived-in PC through the card, and hand back the file it wrote. */
async function exportFromOldPc(withSecrets: boolean) {
  livedInWindow()
  const old = livedInMain()
  await mount(old.bridge)
  if (withSecrets) await click(q('transfer-include-secrets'))
  await click(q('transfer-export'))
  await unmount()
  return { old, file: old.savePath!, text: readFileSync(old.savePath!, 'utf8') }
}

/** Sit down at a new PC with a file from the old one. */
async function atNewPc(file: string, seed: Parameters<typeof makeMain>[0] = {}) {
  freshWindow()
  const pc = makeMain(seed)
  pc.main.openPath = file
  await mount(pc.bridge)
  return pc
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
/** Change an exported file the way another version of Sentinel would have written it. */
function rewrite(file: string, change: (draft: any) => void) {
  const { checksum: _old, ...draft } = JSON.parse(readFileSync(file, 'utf8'))
  change(draft)
  writeFileSync(file, JSON.stringify({ ...draft, checksum: `sha256:${sha256(canonicalJson(draft))}` }))
}

beforeEach(() => {
  freshWindow()
})

afterEach(async () => {
  if (container?.isConnected) await unmount()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('exporting from the card', () => {
  it('leaves credentials out unless the box is ticked — and the box starts unticked', async () => {
    livedInWindow()
    const old = livedInMain()
    await mount(old.bridge)

    const box = q('transfer-include-secrets') as HTMLInputElement
    expect(box.checked).toBe(false)
    expect(q('transfer-secrets-warning')).toBeNull()
    expect(text('transfer-export')).toBe('Export settings…')

    await click(q('transfer-export'))

    expect(old.bridge.settingsExport.mock.calls[0][1]).toEqual({ includeSecrets: false })
    // Main was never asked to warn, because there was nothing to warn about.
    expect(old.confirmSecrets).not.toHaveBeenCalled()
    const written = readFileSync(old.savePath!, 'utf8')
    for (const secret of PRIVATE) expect(written, secret).not.toContain(secret)
    const bundle = JSON.parse(written) as SettingsBundle
    expect(bundle.includesSecrets).toBe(false)
    expect(bundle).not.toHaveProperty('secrets')
    // What it is for is all there.
    expect(bundle.settings.voice).toEqual({ language: 'hi-IN', alwaysListening: true })
    expect(bundle.settings.quiet).toMatchObject({ proactive: true, quietHours: QUIET.quietHours, dailyBriefing: { enabled: true, time: '08:15' } })
    expect(bundle.settings.features).toMatchObject({ confirmActions: true, permissions: { closeApps: true, typeText: true, files: false } })
    expect(bundle.settings.macros).toEqual([
      { name: 'Morning setup', steps: [OPEN, { type: 'type_text' }, LOCK] },
      { name: 'Wind down', steps: [LOCK] },
    ])
    // And the card says what stayed behind, by name.
    for (const key of SECRET_KEYS) expect(text('transfer-status')).toContain(SECRET_LABEL[key])
    expect(text('transfer-status')).toMatch(/^Settings exported\. Left out: /)
  })

  it('warns the moment the box is ticked, naming everything the file would then hold', async () => {
    livedInWindow()
    await mount(livedInMain().bridge)

    await click(q('transfer-include-secrets'))

    const warning = q('transfer-secrets-warning')!
    expect(warning.getAttribute('role')).toBe('alert')
    for (const key of SECRET_KEYS) expect(warning.textContent).toContain(SECRET_LABEL[key])
    expect(warning.textContent).toContain('not encrypted')
    expect(warning.textContent).toContain('Anyone who gets the file can act as this PC')
    // The checkbox is tied to its warning, and the button says what it will now do.
    expect(q('transfer-include-secrets')!.getAttribute('aria-describedby')).toBe(warning.id)
    expect(text('transfer-export')).toBe('Export settings with credentials…')

    // Unticking takes the warning — and the opt-in — away again.
    await click(q('transfer-include-secrets'))
    expect(q('transfer-secrets-warning')).toBeNull()
    expect(text('transfer-export')).toBe('Export settings…')
  })

  it('includes them once ticked and confirmed, says so, and unticks itself for next time', async () => {
    livedInWindow()
    const old = livedInMain()
    await mount(old.bridge)

    await click(q('transfer-include-secrets'))
    await click(q('transfer-export'))

    expect(old.bridge.settingsExport.mock.calls[0][1]).toEqual({ includeSecrets: true })
    // Main's own prompt names the same four things before any path is chosen.
    expect(old.confirmSecrets).toHaveBeenCalledWith(SECRET_KEYS.map((key) => SECRET_LABEL[key]))
    expect(old.choosePath.mock.calls[0][0]).toContain('with-credentials')
    const bundle = JSON.parse(readFileSync(old.savePath!, 'utf8')) as SettingsBundle
    expect(bundle.includesSecrets).toBe(true)
    expect(bundle.secrets).toEqual({
      deviceLink: { server: SERVER, token: TOKEN },
      turn: { urls: 'turn:relay.example:3478', username: 'relay-user-PRIVATE', credential: TURN_PASS },
      microphone: { deviceId: MIC_ID, label: 'Yeti Stereo Microphone' },
      macroText: [{ macro: 'Morning setup', step: 1, text: TYPED }],
    })
    expect(text('transfer-status')).toContain('Settings exported WITH credentials')
    expect(text('transfer-status')).toContain('delete it once the other PC is set up')
    // The next export is a safe one again unless asked otherwise.
    expect((q('transfer-include-secrets') as HTMLInputElement).checked).toBe(false)
    expect(q('transfer-secrets-warning')).toBeNull()
  })

  it('writes nothing when main’s prompt is declined, and does not call that an error', async () => {
    livedInWindow()
    const old = livedInMain()
    old.confirmSecrets.mockResolvedValue(false)
    await mount(old.bridge)

    await click(q('transfer-include-secrets'))
    await click(q('transfer-export'))

    expect(old.choosePath).not.toHaveBeenCalled()
    expect(existsSync(old.savePath!)).toBe(false)
    expect(q('transfer-error')).toBeNull()
    expect(text('transfer-status')).toBe('')
  })

  it('never puts the device token within the renderer’s reach', async () => {
    livedInWindow()
    const old = livedInMain()
    await mount(old.bridge)
    await click(q('transfer-include-secrets'))
    await click(q('transfer-export'))

    expect(JSON.stringify(collectTransferState())).not.toContain(TOKEN)
    const crossed = JSON.stringify([old.bridge.settingsExport.mock.calls, await old.bridge.settingsExport.mock.results[0].value])
    expect(crossed).not.toContain(TOKEN)
    expect(container.textContent).not.toContain(TOKEN)
  })

  it('reports a failure to write, and says the app is needed when there is no bridge', async () => {
    const old = livedInMain()
    old.main.savePath = join(old.dir, 'no-such-folder', 'deeper', '\0bad.json')
    await mount(old.bridge)
    await click(q('transfer-export'))
    expect(text('transfer-error')).toContain('No settings file was written')
    await unmount()

    await mount(undefined)
    await click(q('transfer-export'))
    expect(text('transfer-error')).toBe('Settings can only be exported from the Sentinel desktop app.')
  })
})

describe('importing from the card', () => {
  it('shows what would change, grouped and from → to, and changes nothing until it is confirmed', async () => {
    const { file } = await exportFromOldPc(false)
    const pc = await atNewPc(file, { macros: [macro('k1', 'Keep me', [OPEN])] })
    const before = { files: [readFileSync(pc.files.proactive, 'utf8'), readFileSync(pc.files.macros, 'utf8')], storage: JSON.stringify(localStorage) }

    await click(q('transfer-import'))

    expect(q('transfer-preview')).not.toBeNull()
    // The safe choice has the focus, so a stray Enter cannot import.
    expect(document.activeElement).toBe(q('transfer-cancel'))
    expect(text('transfer-preview-file')).toBe('exported.json')
    expect(q('transfer-preview')!.textContent).toContain('by Sentinel 0.2.0')
    expect(text('transfer-plan-summary')).toBe('This will change 11 settings and add 2 macros. Nothing will be deleted.')
    const rows = (section: string) => [...q(`transfer-changes-${section}`)!.querySelectorAll('li')].map((li) => li.textContent)
    expect(rows('voice')).toEqual(['Reply languagefollows the system→tohi-IN'])
    expect(rows('quiet')).toEqual([
      'Let Sentinel talk to me firstoff→toon',
      'Quiet hoursoff→toon',
      'Quiet hours start22:00→to23:00',
      'Quiet hours end07:00→to06:30',
      'Daily briefingoff→toon',
      'Daily briefing time09:00→to08:15',
    ])
    expect(rows('features')).toEqual([
      'Open & reveal local files and folderson→tooff',
      'Close running appsoff→toon',
      'Type text into other windowsoff→toon',
      'Ask before running desktop actionsoff→toon',
    ])
    expect(all('transfer-macro-change').map((li) => [li.dataset.action, li.querySelector('span')!.textContent])).toEqual([
      ['add', 'Morning setup'],
      ['add', 'Wind down'],
    ])
    expect(all('transfer-macro-change')[0].textContent).toContain('1 typed-text step is not in this file')
    expect(text('transfer-grants')).toContain('Let Sentinel talk to me first')
    expect(text('transfer-grants')).toContain('Type text into other windows')
    // A file without credentials offers no box to import them.
    expect(q('transfer-apply-secrets')).toBeNull()

    // Nothing has changed: not a file, not a stored preference, not the store.
    expect([readFileSync(pc.files.proactive, 'utf8'), readFileSync(pc.files.macros, 'utf8')]).toEqual(before.files)
    expect(JSON.stringify(localStorage)).toBe(before.storage)
    expect(useSettingsStore.getState().confirmActions).toBe(false)
    expect(pc.bridge.settingsImportApply).not.toHaveBeenCalled()
  })

  it('applies the preview once confirmed: preferences, quiet hours and macros', async () => {
    const { file } = await exportFromOldPc(false)
    const pc = await atNewPc(file, { macros: [macro('k1', 'Keep me', [OPEN])] })

    await click(q('transfer-import'))
    await click(q('transfer-confirm'))

    expect(pc.bridge.settingsImportApply).toHaveBeenCalledWith(expect.any(String), { applySecrets: false })
    expect(q('transfer-preview')).toBeNull()
    expect(text('transfer-status')).toBe('Imported: changed 11 settings, added 2 macros.')
    // This window's half.
    expect(localStorage.getItem(LANG_KEY)).toBe('hi-IN')
    expect(localStorage.getItem(CONFIRM_ACTIONS_KEY)).toBe('true')
    expect(JSON.parse(localStorage.getItem(PERMISSIONS_KEY)!)).toMatchObject({ closeApps: true, typeText: true, files: false })
    expect(JSON.parse(localStorage.getItem(DAILY_BRIEFING_KEY)!)).toMatchObject({ enabled: true, time: '08:15' })
    const state = useSettingsStore.getState()
    expect(state.permissions).toMatchObject({ closeApps: true, typeText: true, files: false, proactive: true })
    expect(state.quietHours).toEqual(QUIET.quietHours)
    // Main's half.
    expect(pc.policy()).toEqual(QUIET)
    expect(pc.macros.list().map((m) => [m.name, m.approvedStepsHash, m.runCount])).toEqual([
      ['Morning setup', null, 0],
      ['Wind down', null, 0],
      ['Keep me', macroStepsHash([OPEN]), 2],
    ])
    // The Macros card sees them without a restart.
    expect(useMacroStore.getState().macros.map((m) => m.name)).toEqual(['Keep me', 'Morning setup', 'Wind down'])
    // And nothing private arrived, because nothing private left.
    expect(getTurn()).toBeNull()
    expect(AudioCapture.savedMic().id).toBe('')
    expect(pc.vault.token).toBeNull()
  })

  it('cancelling — by button or Escape — applies nothing and tells main to drop the preview', async () => {
    const { file } = await exportFromOldPc(false)
    const pc = await atNewPc(file)
    const before = readFileSync(pc.files.proactive, 'utf8')

    await click(q('transfer-import'))
    await click(q('transfer-cancel'))
    expect(q('transfer-preview')).toBeNull()
    expect(document.activeElement).toBe(q('transfer-import'))

    await click(q('transfer-import'))
    await act(async () => {
      q('transfer-preview')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(q('transfer-preview')).toBeNull()

    expect(pc.bridge.settingsImportCancel).toHaveBeenCalledTimes(2)
    expect(pc.bridge.settingsImportApply).not.toHaveBeenCalled()
    expect(readFileSync(pc.files.proactive, 'utf8')).toBe(before)
    expect(useSettingsStore.getState().confirmActions).toBe(false)
  })

  it('reports a file main refused, and applies nothing', async () => {
    const { file } = await exportFromOldPc(false)
    const draft = JSON.parse(readFileSync(file, 'utf8'))
    draft.settings.features.permissions.remoteControl = true
    writeFileSync(file, JSON.stringify(draft))
    const pc = await atNewPc(file)

    await click(q('transfer-import'))

    expect(text('transfer-error')).toBe('That settings file has been changed or damaged since it was exported. Nothing was imported.')
    expect(q('transfer-preview')).toBeNull()
    expect(pc.policy()).toEqual(CLOSED)
  })

  it('puts this window’s preferences back when main cannot finish its half', async () => {
    const { file } = await exportFromOldPc(false)
    const pc = await atNewPc(file, { macros: [macro('k1', 'Keep me', [OPEN])] })
    const storage = JSON.stringify(localStorage)
    const macrosBefore = readFileSync(pc.files.macros, 'utf8')

    await click(q('transfer-import'))
    pc.main.failPolicySave = true
    await click(q('transfer-confirm'))

    expect(text('transfer-error')).toBe('Nothing was imported: the quiet-hours settings could not be saved. Everything on this PC is as it was.')
    expect(JSON.stringify(localStorage)).toBe(storage)
    expect(useSettingsStore.getState().confirmActions).toBe(false)
    expect(readFileSync(pc.files.macros, 'utf8')).toBe(macrosBefore)
    expect(q('transfer-preview')).toBeNull()
  })

  it('refuses to apply a preview computed against settings that have since changed', async () => {
    const { file } = await exportFromOldPc(false)
    const pc = await atNewPc(file)

    await click(q('transfer-import'))
    // A switch is flipped elsewhere in the Control Center while the preview is open.
    act(() => useSettingsStore.getState().setConfirmActions(true))
    await click(q('transfer-confirm'))

    expect(text('transfer-error')).toContain('Something changed in Settings after the preview was shown')
    expect(pc.bridge.settingsImportApply).not.toHaveBeenCalled()
    expect(pc.bridge.settingsImportCancel).toHaveBeenCalled()
    expect(pc.policy()).toEqual(CLOSED)
  })

  it('stays quiet when no file was chosen', async () => {
    const pc = await atNewPc(join(tmpdir(), 'unused.json'))
    pc.bridge.settingsImportInspect.mockResolvedValue({ ok: false, canceled: true, error: 'No file was chosen.' })
    await click(q('transfer-import'))
    expect(q('transfer-error')).toBeNull()
    expect(q('transfer-preview')).toBeNull()
  })
})

describe('importing a file that holds credentials', () => {
  it('leaves them alone by default, and says the file has them', async () => {
    const { file } = await exportFromOldPc(true)
    const pc = await atNewPc(file)

    await click(q('transfer-import'))

    const box = q('transfer-apply-secrets') as HTMLInputElement
    expect(box.checked).toBe(false)
    for (const key of SECRET_KEYS) expect(text('transfer-file-secrets')).toContain(SECRET_LABEL[key])
    expect(text('transfer-file-secrets')).toContain('left alone unless you tick the box')
    expect(q('transfer-apply-secrets-warning')).toBeNull()
    expect(all('transfer-secret-change')).toEqual([])
    expect(text('transfer-confirm')).toBe('Import these changes')
    // Nothing private is on screen in either state of the box.
    for (const secret of PRIVATE) expect(container.textContent, secret).not.toContain(secret)

    await click(q('transfer-confirm'))

    expect(pc.bridge.settingsImportApply).toHaveBeenCalledWith(expect.any(String), { applySecrets: false })
    expect(pc.confirmDeviceLink).not.toHaveBeenCalled()
    expect(pc.vault.token).toBeNull()
    expect(getTurn()).toBeNull()
    expect(AudioCapture.savedMic().id).toBe('')
    expect(pc.macros.list()[0].steps).toEqual([OPEN, LOCK])
    expect(text('transfer-status')).toBe('Imported: changed 11 settings, added 2 macros.')
  })

  it('warns when the box is ticked, lists what each credential will do, and then applies them', async () => {
    const { file } = await exportFromOldPc(true)
    const pc = await atNewPc(file)

    await click(q('transfer-import'))
    await click(q('transfer-apply-secrets'))

    const warning = q('transfer-apply-secrets-warning')!
    expect(warning.getAttribute('role')).toBe('alert')
    expect(warning.textContent).toContain('Only do this with a file you exported yourself')
    expect(all('transfer-secret-change').map((li) => li.dataset.action)).toEqual(['set', 'set', 'set', 'set'])
    expect(all('transfer-secret-change')[0].textContent).toContain('Signs this PC in to your Sentinel account')
    expect(text('transfer-plan-summary')).toBe('This will change 11 settings, add 2 macros and apply 4 credentials. Nothing will be deleted.')
    expect(all('transfer-macro-change')[0].textContent).toContain(`Type ${TYPED.length} characters`)
    expect(text('transfer-confirm')).toBe('Import these changes and credentials')
    for (const secret of PRIVATE) expect(container.textContent, secret).not.toContain(secret)

    await click(q('transfer-confirm'))

    expect(pc.bridge.settingsImportApply).toHaveBeenCalledWith(expect.any(String), { applySecrets: true })
    expect(pc.confirmDeviceLink).toHaveBeenCalledWith({ server: SERVER, replaces: false })
    expect(pc.vault.token).toBe(TOKEN)
    expect(getTurn()).toEqual({ urls: 'turn:relay.example:3478', username: 'relay-user-PRIVATE', credential: TURN_PASS })
    expect(AudioCapture.savedMic()).toEqual({ id: MIC_ID, label: 'Yeti Stereo Microphone', confirmed: true })
    expect(pc.macros.list()[0]).toMatchObject({ steps: [OPEN, TYPE, LOCK], approvedStepsHash: null })
    expect(text('transfer-status')).toBe('Imported: changed 11 settings, added 2 macros, applied 4 credentials.')
  })

  it('keeps the preview open, with nothing changed, when main’s sign-in prompt is declined', async () => {
    const { file } = await exportFromOldPc(true)
    const pc = await atNewPc(file)
    pc.confirmDeviceLink.mockResolvedValue(false)
    const storage = JSON.stringify(localStorage)

    await click(q('transfer-import'))
    await click(q('transfer-apply-secrets'))
    await click(q('transfer-confirm'))

    expect(q('transfer-preview')).not.toBeNull()
    expect(q('transfer-error')).toBeNull()
    expect(JSON.stringify(localStorage)).toBe(storage)
    expect(pc.vault.token).toBeNull()
    expect(pc.policy()).toEqual(CLOSED)

    // Unticking and importing still works from the same preview.
    await click(q('transfer-apply-secrets'))
    await click(q('transfer-confirm'))
    expect(text('transfer-status')).toBe('Imported: changed 11 settings, added 2 macros.')
    expect(pc.vault.token).toBeNull()
  })

  it('stores exactly what main hands over with the result, and nothing when it hands over nothing', () => {
    expect(applyTransferSecrets(undefined)).toEqual([])
    expect(applyTransferSecrets({})).toEqual([])
    expect(getTurn()).toBeNull()
    expect(AudioCapture.savedMic().id).toBe('')

    const turn = { urls: 'turn:x', credential: TURN_PASS }
    expect(applyTransferSecrets({ turn })).toEqual(['turn'])
    expect(getTurn()).toEqual(turn)
    expect(AudioCapture.savedMic().id).toBe('')
  })

  it('brings no credential into this window while the box is unticked — not in the preview, not in the result', async () => {
    const { file } = await exportFromOldPc(true)
    const pc = await atNewPc(file)

    await click(q('transfer-import'))
    await click(q('transfer-confirm'))

    const crossed = JSON.stringify([
      await pc.bridge.settingsImportInspect.mock.results[0].value,
      await pc.bridge.settingsImportApply.mock.results[0].value,
    ])
    for (const secret of PRIVATE) expect(crossed, secret).not.toContain(secret)
    expect(JSON.stringify(localStorage)).not.toContain(TURN_PASS)
  })
})

describe('importing a file from another version of Sentinel', () => {
  it('says the file is newer, lists what it could not use, and imports the rest', async () => {
    const { file } = await exportFromOldPc(false)
    rewrite(file, (d) => {
      d.version = SETTINGS_BUNDLE_VERSION + 1
      d.appVersion = '0.9.0'
      d.settings.voice.voiceId = 'aria'
      d.settings.features.confirmActions = 'always'
    })
    const pc = await atNewPc(file)

    await click(q('transfer-import'))

    expect(text('transfer-version-note')).toBe(
      `Written by a newer version of Sentinel (format ${SETTINGS_BUNDLE_VERSION + 1}). 2 items this version does not understand are left out and listed below; everything else is used.`)
    expect([...q('transfer-skipped')!.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '“voice.voiceId” is not a setting this version of Sentinel knows.',
      '“Ask before running desktop actions” must be on or off.',
    ])
    expect(text('transfer-plan-summary')).toBe('This will change 10 settings and add 2 macros. Nothing will be deleted.')

    await click(q('transfer-confirm'))

    // The field it could not read keeps this PC's value; nothing unknown was stored.
    expect(useSettingsStore.getState().confirmActions).toBe(false)
    expect(localStorage.getItem(LANG_KEY)).toBe('hi-IN')
    expect(JSON.stringify(localStorage)).not.toContain('aria')
    expect(pc.policy()).toEqual(QUIET)
  })

  it('refuses a file this version cannot read safely, and says what to do about it', async () => {
    const { file } = await exportFromOldPc(false)
    rewrite(file, (d) => { d.version = SETTINGS_BUNDLE_VERSION + 3; d.minReaderVersion = SETTINGS_BUNDLE_VERSION + 2 })
    const pc = await atNewPc(file)

    await click(q('transfer-import'))

    expect(text('transfer-error')).toContain('written by a newer version of Sentinel')
    expect(text('transfer-error')).toContain('Update Sentinel on this PC, then import it again.')
    expect(q('transfer-preview')).toBeNull()
    expect(pc.policy()).toEqual(CLOSED)
    expect(useSettingsStore.getState().confirmActions).toBe(false)
  })

  it('says how many settings an older file simply does not carry', async () => {
    const { file } = await exportFromOldPc(false)
    rewrite(file, (d) => { delete d.settings.features.permissions.typeText; delete d.settings.voice })
    await atNewPc(file)

    await click(q('transfer-import'))

    expect(text('transfer-plan-lines')).toContain('3 settings are not in this file and stay as they are.')
    expect(q('transfer-skipped')).toBeNull()
    expect(q('transfer-version-note')).toBeNull()
  })
})
