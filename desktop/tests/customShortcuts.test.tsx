// @vitest-environment jsdom
/**
 * Custom voice & text trigger phrases (shortcuts):
 *  - Built-in & duplicate trigger collision detection
 *  - Wake parsing + voice (`answerLocalCommand`) & text (`QuickCommandPalette`) dispatch
 *  - Identical permission switches & confirmation-gate pass-through for actions and macros
 *  - Settings CRUD (`CustomShortcutsSection` inside Control Center) + axe-core scans
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axe from 'axe-core'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import QuickCommandPalette from '../src/components/assistant/QuickCommandPalette'
import CustomShortcutsSection from '../src/components/common/CustomShortcutsSection'
import {
  CUSTOM_SHORTCUTS_KEY,
  deleteCustomShortcut,
  detectBuiltInTriggerCollision,
  executeCustomShortcut,
  loadCustomShortcutsFromStorage,
  matchCustomShortcut,
  saveCustomShortcut,
  validateShortcutTarget,
  validateShortcutTrigger,
  type CustomShortcut,
} from '../src/services/customShortcuts'
import { answerLocalCommand, matchLocalCommand } from '../src/services/localCommands'
import { defaultQuickCommandConfig } from '../src/services/quickCommands'
import { parseWake } from '../src/services/wakeParse'
import { macroStepsHash, type Macro } from '../../shared/macroTypes'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useCustomShortcutStore } from '../src/state/customShortcutStore'
import { useMacroStore } from '../src/state/macroStore'
import { useQuickCommandStore } from '../src/state/quickCommandStore'
import { useReminderStore } from '../src/state/reminderStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'

vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {} }))
vi.mock('../src/services/assistantService', () => ({ askSenti: vi.fn() }))
vi.mock('../src/services/greetingService', () => ({
  say: vi.fn(),
  deviceLang: () => 'en-US',
  LANGUAGES: [{ tag: 'en-US', label: 'English' }],
  savedLang: () => 'en-US',
  setLang: vi.fn(),
}))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: vi.fn() }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeMacro(overrides: Partial<Macro> = {}): Macro {
  const steps = overrides.steps ?? [
    { type: 'open_app', app: 'Notepad' },
    { type: 'run_command', action: 'lock_workstation', args: {} },
  ]
  return {
    id: overrides.id ?? 'macro-lockdown',
    name: overrides.name ?? 'Lockdown',
    steps,
    approvedStepsHash:
      'approvedStepsHash' in overrides ? (overrides.approvedStepsHash ?? null) : macroStepsHash(steps),
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    runCount: overrides.runCount ?? 0,
    lastRun: overrides.lastRun ?? null,
  }
}

let hotkeyPressed: (() => void) | null = null
const held = new Set<string>()
let storedMacros: Macro[] = []

const bridge = {
  onQuickCommand: vi.fn((cb: () => void) => {
    hotkeyPressed = cb
    return () => {
      hotkeyPressed = null
    }
  }),
  setQuickCommandHotkey: vi.fn(async (_on: boolean) => true),
  setHudInteractive: vi.fn(async (_on: boolean) => true),
  hudHide: vi.fn(async () => true),
  restoreWindow: vi.fn(async () => true),
  screenshotSave: vi.fn(async () => ({ ok: true, path: 'C:/shots/shot.png' })),
  lockWorkstation: vi.fn(async () => true),
  showDesktop: vi.fn(async () => true),
  openApp: vi.fn(async (name: string) => ({ ok: true, label: name })),
  closeApp: vi.fn(async (name: string) => ({ ok: true, label: name })),
  openFolder: vi.fn(async (target: unknown) => ({ ok: true, label: typeof target === 'string' ? target : 'Downloads' })),
  emptyRecycleBin: vi.fn(async () => ({ freedMB: 8, files: 2 })),
  cleanTemp: vi.fn(async () => ({ freedMB: 14, files: 5 })),
  cleanTempVisible: vi.fn(async () => ({ freedMB: 14, files: 5, shown: true })),
  typeText: vi.fn(async () => ({ ok: true as const })),
  memoryList: vi.fn(async () => []),
  reminderList: vi.fn(async () => []),
  macroList: vi.fn(async () => storedMacros),
  macroApprove: vi.fn(async (id: string, hash: string) => {
    storedMacros = storedMacros.map((m) => (m.id === id ? { ...m, approvedStepsHash: hash } : m))
    return true
  }),
  macroRecordRun: vi.fn(async () => true),
  readProactiveData: () => ({
    policy: { enabled: true, quietHours: { enabled: false, start: '22:00', end: '07:00' } },
    entries: [],
  }),
  saveProactivePolicy: vi.fn(() => true),
  beginActionConfirmationInput: vi.fn(async (id: string) => {
    held.add(id)
    return true
  }),
  isActionConfirmationInputHeld: (id: string) => held.has(id),
  endActionConfirmationInput: vi.fn(async (id: string) => {
    held.delete(id)
  }),
}

let container: HTMLDivElement | null = null
let root: Root | null = null

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderUi(element: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(element)
  })
  await flush()
}

const q = (testId: string) => container?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null
const all = (testId: string) => [...(container?.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`) ?? [])]

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  if (el instanceof HTMLInputElement) {
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
}

async function changeControl(el: HTMLElement | null, value: string) {
  expect(el, 'expected form control').not.toBeNull()
  await act(async () => {
    setInputValue(el as HTMLInputElement | HTMLSelectElement, value)
  })
  await flush()
}

async function clickEl(el: HTMLElement | null) {
  expect(el, 'expected element to click').not.toBeNull()
  await act(async () => {
    el!.click()
  })
  await flush()
}

async function pressKey(target: HTMLElement | Window, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await flush()
}

async function scanAxe(label: string) {
  expect(container).not.toBeNull()
  const results = await axe.run(container!, {
    rules: {
      'color-contrast': { enabled: false },
      region: { enabled: false },
    },
  })
  const failures = results.violations.map(
    (v) => `[${v.impact}] ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  )
  expect(failures, `${label} has axe violations`).toEqual([])
}

function configurePermissions(
  overrides: Partial<typeof DEFAULT_PERMISSIONS> = {},
  confirmActions = false,
) {
  useSettingsStore.setState({
    setupCompleted: true,
    permissionsReviewed: true,
    permissions: {
      ...DEFAULT_PERMISSIONS,
      cleanup: true,
      closeApps: true,
      typeText: true,
      ...overrides,
    },
    confirmActions,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  held.clear()
  hotkeyPressed = null
  storedMacros = [makeMacro()]
  ;(window as unknown as { senti: unknown }).senti = bridge

  configurePermissions()
  useCustomShortcutStore.getState().reset()
  useMacroStore.setState({
    macros: storedMacros,
    loaded: true,
    running: null,
    lastRun: null,
    error: '',
  })
  useReminderStore.setState({ pending: [], loaded: true })
  useWakeStore.setState({ state: 'listening', hidden: false, muted: false, talking: false })
  useActionConfirmStore.getState().resetConfirmations()
  useActionLogStore.setState({ entries: [] })
  useQuickCommandStore.setState({
    open: false,
    notice: null,
    config: defaultQuickCommandConfig(),
    hotkeyActive: true,
  })
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = null
  }
  if (container) {
    container.remove()
    container = null
  }
  useActionConfirmStore.getState().resetConfirmations()
  useCustomShortcutStore.getState().reset()
})

describe('custom shortcut trigger collision detection & target validation', () => {
  it.each([
    ['hey sentinel', 'Wake word or greeting'],
    ['hello', 'Wake word or greeting'],
    ['wake up', 'Wake word or greeting'],
    ['stop', 'Stop or end conversation'],
    ['never mind', 'Stop or end conversation'],
    ['go away', 'Dismiss Sentinel'],
    ['can you hear me', 'Wake check phrase'],
    ['hey sentinel good morning', 'Sentinel wake address'],
    ['good morning sentinel', 'Sentinel wake address'],
    ['what time is it', 'Ask the current time'],
    ["what's today's date", 'Ask today’s date'],
    ['what is my battery level', 'Check battery level'],
    ['what is my volume', 'Check system volume'],
    ['take a screenshot', 'Take screenshot'],
    ['take a screenshot, please', 'Take screenshot'],
    ['quick command', 'Open quick commands'],
    ['give me my briefing', 'Deliver daily briefing'],
    ['what changed recently', 'Summarize recent changes'],
    ['show me the full list', 'Summarize recent changes'],
    ['set a timer for 5 minutes', 'Reminders and timers'],
    ['search my conversations for updater', 'Search past conversations'],
    ['open Chrome', 'Open application (chrome)'],
    ['close Slack', 'Close application (slack)'],
    ['lock my PC', 'Lock workstation'],
    ['turn the volume up', 'Change volume'],
    ['empty the recycle bin', 'Empty Recycle Bin'],
    ['clean my temp files', 'Clean temp files'],
    ['show my desktop', 'Show desktop'],
    ['stop the macro', 'Stop running macro'],
    ['run my Lockdown', 'Run macro "lockdown"'],
    ['start the backup routine', 'Run macro voice trigger'],
    ['read my active file', 'VS Code editor command'],
    ['why is my PC so slow', 'Check PC vitals'],
    ['read my clipboard', 'Use clipboard'],
    ['explain this code', 'Read editor code'],
    ['summarize report.pdf', 'Read a document'],
    ['toggle focus mode', 'Quick command "Toggle focus mode"'],
    ['mute the microphone', 'Quick command "Mute the microphone"'],
    ['thanks a lot', 'Built-in conversational reply'],
  ])('rejects built-in trigger %j (%s)', (phrase, expectedLabel) => {
    const collision = detectBuiltInTriggerCollision(phrase, ['Lockdown'])
    expect(collision).not.toBeNull()
    expect(collision?.kind).toBe('built-in')
    expect(collision?.builtInLabel).toBe(expectedLabel)

    const validation = validateShortcutTrigger(phrase, { macroNames: ['Lockdown'] })
    expect(validation?.kind).toBe('built-in')
  })

  it.each([
    'good morning',
    'lock it down',
    'start my day',
    'focus time',
    'wrap up for today',
    "let's roll",
    'standup prep',
  ])('accepts distinct natural trigger phrase %j', (phrase) => {
    expect(validateShortcutTrigger(phrase, { macroNames: ['Lockdown'] })).toBeNull()
  })

  it('rejects malformed phrases and duplicate custom triggers across case, punctuation, and trailing please', () => {
    expect(validateShortcutTrigger('')?.kind).toBe('invalid')
    expect(validateShortcutTrigger('   ')?.kind).toBe('invalid')
    expect(validateShortcutTrigger('a')?.kind).toBe('invalid')
    expect(validateShortcutTrigger('1234')?.kind).toBe('invalid')
    expect(validateShortcutTrigger('good\u0000morning')?.kind).toBe('invalid')
    expect(validateShortcutTrigger('x'.repeat(81))?.kind).toBe('invalid')

    const saved = saveCustomShortcut({
      phrase: 'Good morning',
      target: { kind: 'action', action: 'daily_briefing', args: {} },
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return

    const exactDup = validateShortcutTrigger('good morning')
    expect(exactDup).toMatchObject({
      kind: 'duplicate',
      conflictingShortcutId: saved.shortcut.id,
    })
    expect(validateShortcutTrigger('GOOD MORNING!')?.kind).toBe('duplicate')
    expect(validateShortcutTrigger('good-morning, please')?.kind).toBe('duplicate')

    // Editing the same shortcut does not collide with itself.
    expect(
      validateShortcutTrigger('Good morning!', {
        excludeId: saved.shortcut.id,
      }),
    ).toBeNull()
  })

  it('rejects service-owned, out-of-allowlist, or unsafe shortcut targets even from tampered storage', () => {
    expect(validateShortcutTarget({ kind: 'action', action: 'type_text', args: { text: 'rm -rf' } })).toBeNull()
    expect(validateShortcutTarget({ kind: 'action', action: 'use_clipboard', args: {} })).toBeNull()
    expect(validateShortcutTarget({ kind: 'action', action: 'run_macro', args: {} })).toBeNull()
    expect(validateShortcutTarget({ kind: 'action', action: 'shell_exec', args: {} })).toBeNull()
    expect(validateShortcutTarget({ kind: 'action', action: 'open_app', args: { name: 'cmd.exe /c calc' } })).toBeNull()
    expect(
      validateShortcutTarget({
        kind: 'action',
        action: 'open_file',
        args: { root: 'documents', path: '../secrets.txt' },
      }),
    ).toBeNull()

    localStorage.setItem(
      CUSTOM_SHORTCUTS_KEY,
      JSON.stringify([
        {
          id: 'bad-1',
          phrase: 'hack',
          target: { kind: 'action', action: 'type_text', args: { text: 'secret' } },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'good-1',
          phrase: 'good morning',
          target: { kind: 'action', action: 'daily_briefing', args: {} },
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
    )
    const loaded = loadCustomShortcutsFromStorage()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].id).toBe('good-1')
  })
})

describe('wake parsing & shortcut dispatch through the existing action and macro pipeline', () => {
  it('wakes on configured custom trigger phrases (bare, polite, and addressed) without waking on unrelated chatter', () => {
    const triggers = ['good morning', 'lock it down']

    expect(parseWake('good morning', triggers)).toEqual({ woke: true, command: 'good morning' })
    expect(parseWake('Good morning!', triggers)).toEqual({ woke: true, command: 'Good morning!' })
    expect(parseWake('can you lock it down please', triggers)).toEqual({
      woke: true,
      command: 'can you lock it down please',
    })
    expect(parseWake('Hey Sentinel, good morning', triggers)).toEqual({
      woke: true,
      command: 'good morning',
    })
    expect(parseWake('lock it down, Sentinel', triggers)).toEqual({
      woke: true,
      command: 'lock it down,',
    })

    // Without the shortcut configured, "good morning" alone is not a command verb.
    expect(parseWake('good morning', []).woke).toBe(false)
    // Unrelated room speech stays quiet.
    expect(parseWake('good afternoon everyone', triggers).woke).toBe(false)
  })

  it('dispatches "good morning" → daily_briefing and "lock it down" → stored macro via answerLocalCommand', async () => {
    const briefingRes = saveCustomShortcut({
      phrase: 'good morning',
      target: { kind: 'action', action: 'daily_briefing', args: {} },
    })
    const macroRes = saveCustomShortcut({
      phrase: 'lock it down',
      target: { kind: 'macro', macroId: 'macro-lockdown', macroName: 'Lockdown' },
    })
    expect(briefingRes.ok && macroRes.ok).toBe(true)

    const morningMatch = matchLocalCommand('Good morning!')
    expect(morningMatch?.kind).toBe('custom_shortcut')

    const briefingReply = await answerLocalCommand('Good morning!')
    expect(briefingReply).not.toBeNull()
    expect(briefingReply?.private).toBe(true)
    expect(briefingReply?.text.toLowerCase()).toContain('daily briefing')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'daily_briefing',
      source: 'voice',
      status: 'executed',
    })

    useActionLogStore.setState({ entries: [] })
    const macroReply = await answerLocalCommand('Can you lock it down, please?')
    expect(macroReply).not.toBeNull()
    expect(macroReply?.text).toContain('"Lockdown" finished all 2 steps')
    expect(bridge.openApp).toHaveBeenCalledWith('Notepad')
    expect(bridge.lockWorkstation).toHaveBeenCalledTimes(1)
    expect(useActionLogStore.getState().entries.map((e) => e.action)).toEqual([
      'run_macro',
      'lock_workstation',
      'open_app',
    ])
  })

  it('never lets tampered storage shadow built-in exact or known-app commands, while allowing "start my day"', () => {
    const tampered: CustomShortcut[] = [
      {
        id: 'tampered-1',
        phrase: 'open Chrome',
        target: { kind: 'action', action: 'lock_workstation', args: {} },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'valid-1',
        phrase: 'start my day',
        target: { kind: 'action', action: 'daily_briefing', args: {} },
        createdAt: 2,
        updatedAt: 2,
      },
    ]

    expect(matchLocalCommand('open Chrome', [], tampered)).toEqual({
      kind: 'open_app',
      app: 'chrome',
    })
    expect(matchLocalCommand('start my day', [], tampered)).toMatchObject({
      kind: 'custom_shortcut',
      shortcut: { id: 'valid-1' },
    })
    expect(matchCustomShortcut("Let's roll!", [
      {
        id: 'roll-1',
        phrase: "let's roll",
        target: { kind: 'action', action: 'show_desktop', args: {} },
        createdAt: 3,
        updatedAt: 3,
      },
    ])?.id).toBe('roll-1')
  })

  it('surfaces and executes custom shortcuts from the QuickCommandPalette text input', async () => {
    saveCustomShortcut({
      phrase: 'good morning',
      target: { kind: 'action', action: 'take_screenshot', args: {} },
    })

    await renderUi(<QuickCommandPalette />)
    await act(async () => {
      hotkeyPressed?.()
    })
    await flush()

    const labels = all('quick-command-option').map((li) => li.querySelector('span')?.textContent ?? '')
    expect(labels).toContain('good morning')

    await changeControl(q('quick-command-input'), 'good morning')
    expect(all('quick-command-option')[0]?.querySelector('span')?.textContent).toBe('good morning')

    await pressKey(q('quick-command-input')!, 'Enter')

    expect(q('quick-command-palette')).toBeNull()
    expect(bridge.screenshotSave).toHaveBeenCalledTimes(1)
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'take_screenshot',
      source: 'quick',
      status: 'executed',
    })
  })
})

describe('permission switches & confirmation-gate pass-through', () => {
  it('enforces underlying action permission switches identically when triggered via shortcut', async () => {
    configurePermissions({ seeScreen: false, systemControl: false })
    saveCustomShortcut({
      phrase: 'snap screen',
      target: { kind: 'action', action: 'take_screenshot', args: {} },
    })
    saveCustomShortcut({
      phrase: 'shields up',
      target: { kind: 'action', action: 'lock_workstation', args: {} },
    })

    const snapReply = await answerLocalCommand('snap screen')
    expect(snapReply?.text).toBe("I'm not allowed to take screenshots. You can turn that on in Settings.")
    expect(bridge.screenshotSave).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'take_screenshot',
      status: 'rejected',
      reason: 'permission-denied',
    })

    const lockShortcut = useCustomShortcutStore.getState().shortcuts.find((s) => s.phrase === 'shields up')!
    const quickOutcome = await executeCustomShortcut(lockShortcut, 'quick')
    expect(quickOutcome.ran).toBe(false)
    expect(quickOutcome.text).toBe("I'm not allowed to lock your PC. You can turn that on in Settings.")
    expect(bridge.lockWorkstation).not.toHaveBeenCalled()
  })

  it('passes through interactive confirmation on voice shortcuts when confirmActions is enabled', async () => {
    configurePermissions({}, true)
    saveCustomShortcut({
      phrase: 'privacy screen',
      target: { kind: 'action', action: 'lock_workstation', args: {} },
    })

    await renderUi(<ActionConfirmationModal />)

    let resolvedReply: Awaited<ReturnType<typeof answerLocalCommand>> | undefined
    const pendingTurn = answerLocalCommand('privacy screen').then((res) => {
      resolvedReply = res
      return res
    })
    await flush()

    expect(q('action-confirmation-modal')).not.toBeNull()
    expect(bridge.lockWorkstation).not.toHaveBeenCalled()

    await clickEl(q('action-confirm-deny'))
    await pendingTurn

    expect(bridge.lockWorkstation).not.toHaveBeenCalled()
    expect(resolvedReply?.text).toContain('Cancelled')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'lock_workstation',
      source: 'voice',
      status: 'rejected',
      reason: 'user-cancelled',
    })

    // Second invocation: clicking Allow executes the underlying action.
    useActionLogStore.setState({ entries: [] })
    const approvedTurn = answerLocalCommand('privacy screen')
    await flush()
    expect(q('action-confirmation-modal')).not.toBeNull()

    await clickEl(q('action-confirm-allow'))
    const allowedReply = await approvedTurn
    expect(bridge.lockWorkstation).toHaveBeenCalledTimes(1)
    expect(allowedReply?.text).toBe('Locking your PC.')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'lock_workstation',
      source: 'voice',
      status: 'executed',
    })
  })

  it('always requires confirmation for sensitive actions in QuickCommandPalette even when confirmActions is off', async () => {
    configurePermissions({ cleanup: true }, false)
    saveCustomShortcut({
      phrase: 'purge trash',
      target: { kind: 'action', action: 'empty_recycle_bin', args: {} },
    })

    await renderUi(
      <>
        <QuickCommandPalette />
        <ActionConfirmationModal />
      </>,
    )

    await act(async () => {
      hotkeyPressed?.()
    })
    await flush()
    await changeControl(q('quick-command-input'), 'purge trash')
    await pressKey(q('quick-command-input')!, 'Enter')

    // Palette closes and ActionConfirmationModal blocks execution until approved.
    expect(q('quick-command-palette')).toBeNull()
    expect(q('action-confirmation-modal')).not.toBeNull()
    expect(q('action-confirmation-modal')?.textContent).toContain('Empty Recycle Bin')
    expect(bridge.emptyRecycleBin).not.toHaveBeenCalled()

    await clickEl(q('action-confirm-allow'))

    expect(bridge.emptyRecycleBin).toHaveBeenCalledTimes(1)
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'empty_recycle_bin',
      source: 'quick',
      status: 'executed',
    })
  })

  it('enforces macro first-run and sensitive-step confirmation gates when a macro is triggered via shortcut', async () => {
    const unapprovedMacro = makeMacro({
      id: 'macro-first-run',
      name: 'Night Lockdown',
      approvedStepsHash: null,
      steps: [
        { type: 'open_app', app: 'Notepad' },
        { type: 'type_text', text: 'standby' },
      ],
    })
    storedMacros = [unapprovedMacro]
    useMacroStore.setState({ macros: storedMacros, loaded: true })

    saveCustomShortcut({
      phrase: 'lock it down',
      target: { kind: 'macro', macroId: unapprovedMacro.id, macroName: unapprovedMacro.name },
    })

    await renderUi(<ActionConfirmationModal />)

    // First attempt: deny the macro confirmation prompt -> zero steps run.
    const deniedTurn = answerLocalCommand('lock it down')
    await flush()
    expect(q('action-confirmation-modal')).not.toBeNull()
    expect(q('action-confirmation-modal')?.textContent).toContain('First run of this macro')
    expect(bridge.openApp).not.toHaveBeenCalled()
    expect(bridge.typeText).not.toHaveBeenCalled()

    await clickEl(q('action-confirm-deny'))
    const deniedReply = await deniedTurn
    expect(deniedReply?.text).toContain('did not run')
    expect(bridge.openApp).not.toHaveBeenCalled()
    expect(bridge.typeText).not.toHaveBeenCalled()

    // Second attempt: allow the prompt -> steps run; sensitive `type_text` step still checks typeText permission.
    configurePermissions({ typeText: false }, false)
    const blockedStepTurn = answerLocalCommand('lock it down')
    await flush()
    expect(q('action-confirmation-modal')).not.toBeNull()
    await clickEl(q('action-confirm-allow'))
    const blockedStepReply = await blockedStepTurn
    expect(bridge.openApp).toHaveBeenCalledWith('Notepad')
    expect(bridge.typeText).not.toHaveBeenCalled()
    expect(blockedStepReply?.text).toContain('stopped at step 2 of 2')
  })
})

describe('Settings UI (CustomShortcutsSection) CRUD, inline collision alerts, & accessibility', () => {
  it('creates, edits, runs, validates collisions inline, deletes with confirmation, and passes axe-core', async () => {
    await renderUi(
      <>
        <CustomShortcutsSection />
        <ActionConfirmationModal />
      </>,
    )

    expect(q('shortcuts-empty')).not.toBeNull()
    await scanAxe('CustomShortcutsSection empty')

    // 1. Open New shortcut editor.
    await clickEl(q('shortcut-new'))
    expect(q('shortcut-editor')).not.toBeNull()
    expect(document.activeElement).toBe(q('shortcut-editor-phrase'))
    await scanAxe('CustomShortcutsSection new editor')

    // 2. Typing a built-in trigger shows live collision alert and disables Save.
    await changeControl(q('shortcut-editor-phrase'), 'take a screenshot')
    expect(q('shortcut-collision-error')?.textContent).toContain('Take screenshot')
    expect(q('shortcut-editor-phrase')?.getAttribute('aria-invalid')).toBe('true')
    expect((q('shortcut-save') as HTMLButtonElement).disabled).toBe(true)
    await scanAxe('CustomShortcutsSection built-in collision alert')

    // 3. Enter "good morning" -> Deliver daily briefing (default action) and save.
    await changeControl(q('shortcut-editor-phrase'), 'good morning')
    expect(q('shortcut-collision-error')).toBeNull()
    expect((q('shortcut-save') as HTMLButtonElement).disabled).toBe(false)
    await clickEl(q('shortcut-save'))

    expect(q('shortcut-editor')).toBeNull()
    expect(all('shortcut-item')).toHaveLength(1)
    expect(q('shortcut-phrase')?.textContent).toContain('good morning')
    expect(q('shortcut-target')?.textContent).toBe('Deliver daily briefing')

    // 4. Create a second shortcut mapped to a stored macro ("lock it down" -> "Lockdown"),
    //    verifying duplicate trigger detection along the way.
    await clickEl(q('shortcut-new'))
    await changeControl(q('shortcut-editor-phrase'), 'Good morning!')
    expect(q('shortcut-collision-error')?.textContent).toContain('Another shortcut already uses "good morning"')
    expect((q('shortcut-save') as HTMLButtonElement).disabled).toBe(true)

    await changeControl(q('shortcut-editor-phrase'), 'lock it down')
    await changeControl(q('shortcut-target-kind'), 'macro')
    expect((q('shortcut-macro-select') as HTMLSelectElement).value).toBe('macro-lockdown')
    await clickEl(q('shortcut-save'))

    expect(all('shortcut-item')).toHaveLength(2)
    await scanAxe('CustomShortcutsSection list with 2 shortcuts')

    // 5. Edit the first shortcut ("good morning" -> "morning snapshot" targeting take_screenshot).
    const editButtons = all('shortcut-edit')
    await clickEl(editButtons[0])
    expect(q('shortcut-editor')).not.toBeNull()
    await changeControl(q('shortcut-editor-phrase'), 'morning snapshot')
    await changeControl(q('shortcut-action-select'), 'take_screenshot')
    await clickEl(q('shortcut-save'))

    expect(all('shortcut-phrase')[0]?.textContent).toContain('morning snapshot')
    expect(all('shortcut-target')[0]?.textContent).toBe('Take screenshot')
    expect(loadCustomShortcutsFromStorage().map((s) => s.phrase)).toEqual([
      'morning snapshot',
      'lock it down',
    ])

    // 6. Run the edited shortcut directly from Settings.
    await clickEl(all('shortcut-run')[0])
    expect(bridge.screenshotSave).toHaveBeenCalledTimes(1)
    expect(q('shortcut-status')?.textContent?.toLowerCase()).toContain('saved')

    // 7. Two-step delete removes the shortcut from UI and storage.
    const firstDeleteBtn = all('shortcut-delete')[0]
    await clickEl(firstDeleteBtn)
    expect(all('shortcut-delete')[0]?.textContent).toBe('Confirm delete')
    expect(all('shortcut-item')).toHaveLength(2)

    await clickEl(all('shortcut-delete')[0])
    expect(all('shortcut-item')).toHaveLength(1)
    expect(loadCustomShortcutsFromStorage().map((s) => s.phrase)).toEqual(['lock it down'])

    //Programmatic delete cleans up remaining item.
    expect(deleteCustomShortcut(useCustomShortcutStore.getState().shortcuts[0].id)).toBe(true)
    await flush()
    expect(q('shortcuts-empty')).not.toBeNull()
  })
})
