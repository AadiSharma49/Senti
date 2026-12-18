// @vitest-environment jsdom
/**
 * Quick commands, end to end in a window: the hotkey opens the palette, a
 * choice runs through the real action layer, and a sensitive choice stops at
 * the real Allow / Deny prompt. Only the desktop bridge (main process) is a
 * stand-in.
 *
 * The questions asked are the user's: did the hotkey open it, did my choice
 * do the thing, and did anything destructive happen before I said yes?
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QuickCommandPalette from '../src/components/assistant/QuickCommandPalette'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import QuickCommandsSection from '../src/components/common/QuickCommandsSection'
import { answerLocalCommand, matchLocalCommand } from '../src/services/localCommands'
import { audioCapture } from '../src/services/audioCapture'
import { UtteranceRecorder } from '../src/services/utteranceRecorder'
import { COMMAND_ACTIONS } from '../../shared/validation'
import { SERVICE_ACTION_PERMISSIONS, isKnownSafeAction, isSensitiveAction } from '../src/services/actionPermissions'
import {
  QUICK_COMMANDS,
  defaultQuickCommandConfig,
  filterQuickCommands,
  isQuickCommandAction,
  normalizeQuickCommandConfig,
  QUICK_COMMANDS_KEY,
  runQuickCommand,
  type QuickCommandConfig,
} from '../src/services/quickCommands'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useQuickCommandStore } from '../src/state/quickCommandStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { MIC_MUTED_KEY, useWakeStore } from '../src/state/wakeStore'

vi.mock('../src/services/speechRecognition', () => ({ loadSpeechRecognition: async () => {} }))
vi.mock('../src/services/assistantService', () => ({ askSenti: vi.fn() }))
vi.mock('../src/services/greetingService', () => ({ say: vi.fn(), deviceLang: () => 'en-US' }))
vi.mock('../src/services/statusReporter', () => ({ reportActivity: vi.fn() }))
// Whether another device is driving this PC, switched by hand for the tests.
const remote = vi.hoisted(() => ({ active: false }))
vi.mock('../src/services/remoteHost', () => ({
  hasRemoteInput: () => remote.active,
  onControlledChange: (cb: (on: boolean) => void) => {
    cb(remote.active)
    return () => {}
  },
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let hotkeyPressed: (() => void) | null
const held = new Set<string>()
const bridge = {
  onQuickCommand: vi.fn((cb: () => void) => {
    hotkeyPressed = cb
    return () => { hotkeyPressed = null }
  }),
  setQuickCommandHotkey: vi.fn(async (_on: boolean) => true),
  setHudInteractive: vi.fn(async (_on: boolean) => true),
  hudHide: vi.fn(async () => true),
  restoreWindow: vi.fn(async () => true),
  lastOpenedFile: vi.fn(async () => ({ root: 'documents', path: 'work/report.pdf', label: 'report.pdf' })),
  screenshotSave: vi.fn(async () => ({ ok: true, path: 'C:/shots/shot.png' })),
  openFile: vi.fn(async () => ({ ok: true, label: 'report.pdf', count: 1 })),
  lockWorkstation: vi.fn(async () => true),
  emptyRecycleBin: vi.fn(async () => ({ freedMB: 12, files: 3 })),
  prepareCloseCurrentApp: vi.fn(async () => ({ token: 'tok-1', label: 'Report.docx - Word' })),
  closeCurrentApp: vi.fn(async () => ({ ok: true, label: 'Report.docx - Word' })),
  readProactiveData: () => ({ policy: { enabled: true, quietHours: { enabled: false, start: '22:00', end: '07:00' } }, entries: [] }),
  saveProactivePolicy: vi.fn(() => true),
  beginActionConfirmationInput: vi.fn(async (id: string) => { held.add(id); return true }),
  isActionConfirmationInputHeld: (id: string) => held.has(id),
  endActionConfirmationInput: vi.fn(async (id: string) => { held.delete(id) }),
}

let container: HTMLDivElement
let root: Root

const q = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)]
const click = async (el: HTMLElement | null) => {
  expect(el, 'expected an element to click').not.toBeNull()
  await act(async () => {
    el!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const type = async (text: string) => {
  const input = q('quick-command-input') as HTMLInputElement
  await act(async () => {
    nativeSetValue(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** React tracks the value setter, so a change has to go through the prototype's. */
function nativeSetValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
}
const press = async (key: string) => {
  await act(async () => {
    q('quick-command-input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const optionLabels = () => all('quick-command-option').map((li) => li.querySelector('span')!.textContent ?? '')
const log = () => useActionLogStore.getState().entries
const setting = (id: string) => container.querySelector<HTMLInputElement>(`[data-testid="quick-command-setting"][data-command="${id}"] input`)

async function render(...elements: React.ReactElement[]) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(<>{elements}</>)
  })
}

/** A PC that has been set up, with the permissions the palette's commands need on, and no prompt unless asked for. */
function settled(overrides: Partial<typeof DEFAULT_PERMISSIONS> = {}, confirmActions = false) {
  useSettingsStore.setState({
    setupCompleted: true,
    permissionsReviewed: true,
    permissions: { ...DEFAULT_PERMISSIONS, cleanup: true, closeApps: true, ...overrides },
    confirmActions,
  })
}

const only = (...ids: string[]): QuickCommandConfig => ({ ...defaultQuickCommandConfig(), enabled: ids as QuickCommandConfig['enabled'] })
/** Saved the way Settings saves it: the palette reads the saved choice when it starts. */
const saveConfig = (...ids: string[]) => {
  localStorage.setItem(QUICK_COMMANDS_KEY, JSON.stringify(only(...ids)))
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  held.clear()
  hotkeyPressed = null
  remote.active = false
  ;(window as unknown as { senti: unknown }).senti = bridge
  settled()
  useWakeStore.setState({ state: 'listening', hidden: false, muted: false, talking: false })
  useActionConfirmStore.getState().resetConfirmations()
  useActionLogStore.setState({ entries: [] })
  useQuickCommandStore.setState({ open: false, notice: null, config: defaultQuickCommandConfig(), hotkeyActive: null })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  await useWakeStore.getState().setMicMuted(false)
  vi.restoreAllMocks()
})

/** Press the hotkey, then pick a command by typing enough of its name to leave one. */
async function hotkeyThenChoose(name: string) {
  await act(async () => {
    hotkeyPressed!()
  })
  await type(name)
  expect(optionLabels()).toHaveLength(1)
  await press('Enter')
}

describe('opening it with the hotkey', () => {
  it('opens on the hotkey, ready to type, and makes the orb’s window clickable', async () => {
    await render(<QuickCommandPalette />)
    expect(q('quick-command-palette')).toBeNull()

    await act(async () => {
      hotkeyPressed!()
    })

    expect(q('quick-command-palette')?.getAttribute('role')).toBe('dialog')
    expect(document.activeElement).toBe(q('quick-command-input'))
    expect(bridge.setHudInteractive).toHaveBeenCalledWith(true)
    // Only what Settings has switched on, each with its own explanation.
    expect(optionLabels()).toEqual([
      'Take a screenshot', 'Mute the microphone', 'Open the last file', 'Toggle focus mode',
      'Lock this PC', 'Show the desktop', 'Mute the system volume', 'Open Control Center',
    ])
    expect(all('quick-command-option')[0].textContent).toContain('Saves a picture of your screen')
    // Opening it runs nothing.
    expect(bridge.screenshotSave).not.toHaveBeenCalled()
    expect(log()).toEqual([])
  })

  it('closes on Escape, gives the window back, and still has run nothing', async () => {
    await render(<QuickCommandPalette />)
    await act(async () => {
      hotkeyPressed!()
    })

    await press('Escape')

    expect(q('quick-command-palette')).toBeNull()
    // Clicks pass through the orb again, and a dormant orb shrinks back to its corner.
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)
    expect(bridge.hudHide).toHaveBeenCalled()
    expect(log()).toEqual([])
    expect(bridge.emptyRecycleBin).not.toHaveBeenCalled()
  })

  it('shows a hidden Sentinel window again when the hotkey is pressed', async () => {
    useWakeStore.setState({ hidden: true })
    await render(<QuickCommandPalette />)

    await act(async () => {
      hotkeyPressed!()
    })

    expect(useWakeStore.getState().hidden).toBe(false)
    expect(bridge.restoreWindow).toHaveBeenCalled()
  })

  it('does nothing until first-run setup is complete', async () => {
    useSettingsStore.setState({ setupCompleted: false })
    await render(<QuickCommandPalette />)

    await act(async () => {
      hotkeyPressed!()
    })

    expect(q('quick-command-palette')).toBeNull()
    expect(bridge.setHudInteractive).not.toHaveBeenCalledWith(true)
  })

  it('is also opened by saying “quick command”, with no reply from a model', async () => {
    expect(matchLocalCommand('quick command')).toEqual({ kind: 'quick_command' })
    expect(matchLocalCommand('Quick commands')).toEqual({ kind: 'quick_command' })
    expect(matchLocalCommand('open the command palette')).toEqual({ kind: 'quick_command' })
    expect(matchLocalCommand('open quick commands')).toEqual({ kind: 'quick_command' })
    // Not a request for the palette.
    expect(matchLocalCommand('open quick notes')).toMatchObject({ kind: 'open_app', app: 'quick notes' })
    expect(matchLocalCommand('what is a quick command')).toBeNull()

    const reply = await answerLocalCommand('quick command, please')

    expect(useQuickCommandStore.getState().open).toBe(true)
    // Private: a way of driving Sentinel, not something to keep in the history.
    expect(reply).toEqual({ text: 'Quick commands are open.', audio: null, action: null, private: true })
  })
})

describe('running a command', () => {
  it('runs the choice at once, and records it as a quick command', async () => {
    await render(<QuickCommandPalette />)
    await hotkeyThenChoose('screenshot')

    // The palette gets out of the way, and the ordinary screenshot action runs.
    expect(q('quick-command-palette')).toBeNull()
    expect(bridge.screenshotSave).toHaveBeenCalledTimes(1)
    expect(q('quick-command-notice')?.textContent).toContain('saved')
    expect(log()).toMatchObject([{ action: 'take_screenshot', source: 'quick', status: 'executed' }])
    // The window is clickable no longer.
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)
  })

  it('opens the last file by its folder and relative path, through the ordinary open-file action', async () => {
    await render(<QuickCommandPalette />)
    await hotkeyThenChoose('last file')

    expect(bridge.openFile).toHaveBeenCalledWith({ root: 'documents', path: 'work/report.pdf' })
    expect(log()).toMatchObject([{ action: 'open_file', source: 'quick', status: 'executed', target: 'report.pdf' }])
  })

  it('says so, and opens nothing, when no file has been opened yet', async () => {
    bridge.lastOpenedFile.mockResolvedValue(null)
    await render(<QuickCommandPalette />)
    await hotkeyThenChoose('last file')

    expect(bridge.openFile).not.toHaveBeenCalled()
    expect(q('quick-command-notice')?.textContent).toBe('No file has been opened with Sentinel yet, so there is nothing to open again.')
    expect(log()).toEqual([])
  })

  it('mutes the microphone and keeps it muted; unmuting listens again', async () => {
    vi.spyOn(audioCapture, 'start').mockResolvedValue(undefined)
    vi.spyOn(UtteranceRecorder.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(UtteranceRecorder.prototype, 'stop').mockImplementation(() => {})
    const stopCapture = vi.spyOn(audioCapture, 'stop')
    await render(<QuickCommandPalette />)

    await hotkeyThenChoose('microphone')

    expect(stopCapture).toHaveBeenCalled()
    expect(useWakeStore.getState()).toMatchObject({ state: 'off', muted: true })
    expect(localStorage.getItem(MIC_MUTED_KEY)).toBe('1')
    expect(q('quick-command-notice')?.textContent).toBe('Microphone muted. Sentinel is no longer listening.')
    // Nothing reopens it: not a start request, not the next quick command.
    await act(async () => {
      await useWakeStore.getState().start()
    })
    expect(useWakeStore.getState().state).toBe('off')
    expect(audioCapture.start).not.toHaveBeenCalled()
    // The palette now offers the opposite.
    await act(async () => {
      hotkeyPressed!()
    })
    expect(optionLabels()).toContain('Unmute the microphone')
    await type('unmute')
    await press('Enter')

    expect(audioCapture.start).toHaveBeenCalled()
    expect(useWakeStore.getState()).toMatchObject({ state: 'listening', muted: false })
    expect(localStorage.getItem(MIC_MUTED_KEY)).toBe('0')
  })

  it('unmuting never switches a permission on', async () => {
    await useWakeStore.getState().setMicMuted(true)
    settled({ alwaysListening: false })
    vi.spyOn(audioCapture, 'start').mockResolvedValue(undefined)

    const outcome = await runQuickCommand('mute_mic', only('mute_mic'))

    expect(outcome.text).toBe('Microphone unmuted. Listening is switched off in Settings.')
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(false)
    expect(useWakeStore.getState().state).toBe('off')
    expect(audioCapture.start).not.toHaveBeenCalled()
  })

  it('toggles focus mode, which holds everything Sentinel does on its own', async () => {
    await render(<QuickCommandPalette />)
    await hotkeyThenChoose('focus')

    expect(useSettingsStore.getState().permissions.proactive).toBe(false)
    expect(bridge.saveProactivePolicy).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))
    expect(q('quick-command-notice')?.textContent).toBe('Focus mode on. Sentinel will stay quiet until you turn it off.')

    await hotkeyThenChoose('focus')

    expect(useSettingsStore.getState().permissions.proactive).toBe(true)
  })

  it('is stopped by a permission that is off, and says which one', async () => {
    settled({ seeScreen: false })
    await render(<QuickCommandPalette />)
    await hotkeyThenChoose('screenshot')

    expect(bridge.screenshotSave).not.toHaveBeenCalled()
    expect(q('quick-command-notice')?.textContent).toBe("I'm not allowed to take screenshots. You can turn that on in Settings.")
    expect(log()).toMatchObject([{ action: 'take_screenshot', source: 'quick', status: 'rejected', reason: 'permission-denied' }])
  })

  it('offers only what Settings has switched on, and narrows as you type', async () => {
    saveConfig('take_screenshot', 'lock_workstation', 'empty_recycle_bin')
    await render(<QuickCommandPalette />)
    await act(async () => {
      hotkeyPressed!()
    })
    expect(optionLabels()).toEqual(['Take a screenshot', 'Lock this PC', 'Empty the Recycle Bin'])

    await type('lock')
    expect(optionLabels()).toEqual(['Lock this PC'])

    await type('zzz')
    expect(all('quick-command-option')).toEqual([])
    expect(q('quick-command-palette')!.textContent).toContain('No quick command matches.')
    // Enter on an empty list does nothing at all.
    await press('Enter')
    expect(log()).toEqual([])
  })

  it('moves the choice with the arrow keys', async () => {
    await render(<QuickCommandPalette />)
    await act(async () => {
      hotkeyPressed!()
    })
    const selected = () => all('quick-command-option').findIndex((li) => li.getAttribute('aria-selected') === 'true')
    expect(selected()).toBe(0)

    await press('ArrowDown')
    expect(selected()).toBe(1)
    await press('ArrowUp')
    await press('ArrowUp')
    // Wraps around to the last one.
    expect(selected()).toBe(7)
    expect(q('quick-command-input')!.getAttribute('aria-activedescendant')).toBe(all('quick-command-option')[7].id)
  })

  it('refuses a command that is not switched on, or not a command at all', async () => {
    expect((await runQuickCommand('empty_recycle_bin', only('take_screenshot'))).ran).toBe(false)
    expect((await runQuickCommand('power', only('take_screenshot'))).text).toBe('That command is not in your quick commands.')
    expect(bridge.emptyRecycleBin).not.toHaveBeenCalled()
  })
})

describe('the confirmation gate', () => {
  it('asks before a sensitive command even with “Ask before running desktop actions” off', async () => {
    saveConfig('empty_recycle_bin')
    await render(<QuickCommandPalette />, <ActionConfirmationModal />)

    await hotkeyThenChoose('recycle')

    // The prompt is the only thing on screen, and it says where the request came from.
    expect(q('quick-command-palette')).toBeNull()
    const modal = q('action-confirmation-modal')!
    expect(modal.getAttribute('role')).toBe('alertdialog')
    expect(modal.textContent).toContain('Quick command')
    expect(modal.textContent).toContain('Empty Recycle Bin')
    expect(modal.textContent).toContain('Permanently empty the Recycle Bin')
    // The safe choice has the focus, so a stray Enter cannot approve it.
    expect(document.activeElement).toBe(q('action-confirm-deny'))
    // Nothing has been deleted.
    expect(bridge.emptyRecycleBin).not.toHaveBeenCalled()
    expect(log()).toEqual([])

    await click(q('action-confirm-allow'))

    expect(bridge.emptyRecycleBin).toHaveBeenCalledTimes(1)
    expect(log()).toMatchObject([{ action: 'empty_recycle_bin', source: 'quick', status: 'executed' }])
    expect(q('action-confirmation-modal')).toBeNull()
  })

  it('runs nothing when the prompt is denied', async () => {
    saveConfig('empty_recycle_bin')
    await render(<QuickCommandPalette />, <ActionConfirmationModal />)
    await hotkeyThenChoose('recycle')

    await click(q('action-confirm-deny'))

    expect(bridge.emptyRecycleBin).not.toHaveBeenCalled()
    expect(q('action-confirmation-modal')).toBeNull()
    expect(q('quick-command-notice')?.textContent).toBe('Cancelled — I did not run that action.')
    expect(log()).toMatchObject([{ action: 'empty_recycle_bin', source: 'quick', status: 'rejected', reason: 'user-cancelled' }])
  })

  it('runs nothing when the prompt is dismissed with Escape', async () => {
    saveConfig('clean_temp')
    await render(<QuickCommandPalette />, <ActionConfirmationModal />)
    await hotkeyThenChoose('temporary')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })

    expect(q('action-confirmation-modal')).toBeNull()
    expect(log()).toMatchObject([{ action: 'clean_temp', source: 'quick', status: 'rejected', reason: 'user-cancelled' }])
  })

  it('closes the active window only after the prompt', async () => {
    saveConfig('close_active_window')
    await render(<QuickCommandPalette />, <ActionConfirmationModal />)
    await hotkeyThenChoose('active window')

    expect(q('action-confirmation-modal')!.textContent).toContain('Report.docx - Word')
    expect(bridge.closeCurrentApp).not.toHaveBeenCalled()

    await click(q('action-confirm-allow'))

    expect(bridge.closeCurrentApp).toHaveBeenCalledWith('tok-1')
  })

  it('still follows “Ask before running desktop actions” for an ordinary command', async () => {
    settled({}, true)
    await render(<QuickCommandPalette />, <ActionConfirmationModal />)

    // With the switch off, the same command ran at once (above). With it on, it asks.
    await act(async () => {
      hotkeyPressed!()
    })
    await type('screenshot')
    await press('Enter')

    expect(q('action-confirmation-modal')!.textContent).toContain('Take screenshot')
    expect(bridge.screenshotSave).not.toHaveBeenCalled()

    await click(q('action-confirm-deny'))

    expect(bridge.screenshotSave).not.toHaveBeenCalled()
    expect(log()).toMatchObject([{ action: 'take_screenshot', source: 'quick', status: 'rejected', reason: 'user-cancelled' }])
  })
})

describe('what the palette is allowed to offer', () => {
  it('while another device is driving this PC, a command may restrict but not release', async () => {
    vi.spyOn(audioCapture, 'start').mockResolvedValue(undefined)
    remote.active = true
    await useWakeStore.getState().setMicMuted(true)

    // Holding Sentinel and muting still work: they only take something away.
    expect((await runQuickCommand('toggle_focus_mode', only('toggle_focus_mode'))).ran).toBe(true)
    expect(useSettingsStore.getState().permissions.proactive).toBe(false)
    await useWakeStore.getState().setMicMuted(false)
    expect((await runQuickCommand('mute_mic', only('mute_mic'))).ran).toBe(true)
    expect(useWakeStore.getState().muted).toBe(true)
    // From here on nothing may reopen the microphone.
    vi.mocked(audioCapture.start).mockClear()

    // Letting it act on its own again, or reopening the microphone, does not.
    expect(await runQuickCommand('toggle_focus_mode', only('toggle_focus_mode'))).toEqual({
      id: 'toggle_focus_mode', text: 'End remote control before letting Sentinel act on its own again.', ran: false,
    })
    expect(useSettingsStore.getState().permissions.proactive).toBe(false)
    expect(await runQuickCommand('mute_mic', only('mute_mic'))).toEqual({
      id: 'mute_mic', text: 'End remote control before unmuting the microphone.', ran: false,
    })
    expect(useWakeStore.getState().muted).toBe(true)
    expect(audioCapture.start).not.toHaveBeenCalled()
  })

  it('offers only actions that already exist in the sandboxed action layer', async () => {
    for (const command of QUICK_COMMANDS) {
      if (command.kind !== 'action') continue
      const built = await command.build()
      expect(typeof built, command.id).toBe('object')
      expect(isKnownSafeAction(built.name), command.id).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(SERVICE_ACTION_PERMISSIONS, built.name), command.id).toBe(false)
      expect(isQuickCommandAction(built.name, built.args), command.id).toBe(true)
      // The badge in Settings is read from the same rule the action layer uses.
      expect(command.sensitive, command.id).toBe(isSensitiveAction(built.name))
    }
    expect(QUICK_COMMANDS.filter((c) => c.kind === 'action').map((c) => c.id)).not.toContain('power')
  })

  it('keeps every sensitive command out of the palette until it is switched on', () => {
    const { enabled } = defaultQuickCommandConfig()
    for (const command of QUICK_COMMANDS) {
      if (command.kind === 'action' && command.sensitive) expect(enabled, command.id).not.toContain(command.id)
    }
    expect(enabled).toHaveLength(8)
  })

  it('refuses, at run time, any action that is not on the allowlist', () => {
    // Service-owned actions, editor commands, unknown names, and allowlisted
    // commands with arguments that do not validate: none can be run from here.
    for (const name of [...Object.keys(SERVICE_ACTION_PERMISSIONS), 'run_macro', 'remember', 'power', '']) {
      expect(isQuickCommandAction(name, {}), name).toBe(false)
    }
    expect(isQuickCommandAction('open_file', { root: 'documents', path: '../../escape.txt' })).toBe(false)
    expect(isQuickCommandAction('open_file', { path: 'C:/Windows/win.ini' })).toBe(false)
    expect(isQuickCommandAction('set_volume', {})).toBe(false)
    expect(isQuickCommandAction('open_file', { root: 'documents', path: 'work/report.pdf' })).toBe(true)
  })

  it('drops unknown commands from a saved configuration and keeps the catalog’s order', () => {
    expect(normalizeQuickCommandConfig({ enabled: ['clean_temp', 'no-such-command', 'take_screenshot', 'take_screenshot'], hotkey: 'yes' }))
      .toEqual({ enabled: ['take_screenshot', 'clean_temp'], hotkey: true })
    expect(normalizeQuickCommandConfig({ enabled: 'take_screenshot' })).toEqual(defaultQuickCommandConfig())
    expect(normalizeQuickCommandConfig(null)).toEqual(defaultQuickCommandConfig())
    expect(normalizeQuickCommandConfig('garbage')).toEqual(defaultQuickCommandConfig())
  })
})

describe('the Settings card', () => {
  it('switches commands on and off, and the palette follows', async () => {
    await render(<QuickCommandsSection />, <QuickCommandPalette />)
    expect(all('quick-command-setting')).toHaveLength(QUICK_COMMANDS.length)
    expect(all('quick-command-always-asks').map((badge) => badge.closest('[data-command]')!.getAttribute('data-command')))
      .toEqual(['close_active_window', 'empty_recycle_bin', 'clean_temp'])

    await click(setting('take_screenshot'))
    await click(setting('clean_temp'))

    expect(JSON.parse(localStorage.getItem(QUICK_COMMANDS_KEY)!)).toEqual({
      enabled: ['mute_mic', 'open_last_file', 'toggle_focus_mode', 'lock_workstation', 'show_desktop', 'mute_volume', 'open_control_center', 'clean_temp'],
      hotkey: true,
    })
    await act(async () => {
      hotkeyPressed!()
    })
    expect(optionLabels()).not.toContain('Take a screenshot')
    expect(optionLabels()).toContain('Clean temporary files')
  })

  it('switches the hotkey off and on, and says when another program owns the keys', async () => {
    await render(<QuickCommandsSection />)
    expect((q('quick-command-hotkey') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')

    await click(q('quick-command-hotkey'))

    expect(bridge.setQuickCommandHotkey).toHaveBeenLastCalledWith(false)
    expect((q('quick-command-hotkey') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false')
    expect(JSON.parse(localStorage.getItem(QUICK_COMMANDS_KEY)!).hotkey).toBe(false)

    bridge.setQuickCommandHotkey.mockResolvedValue(false)
    await click(q('quick-command-hotkey'))

    expect(q('quick-command-hotkey-taken')?.textContent).toContain('Another program is already using')
  })

  it('warns when nothing is switched on', async () => {
    useQuickCommandStore.getState().setConfig(only())
    await render(<QuickCommandsSection />)

    expect(q('quick-command-none')?.textContent).toContain('the palette will be empty')
  })

  it('offers a way to unmute — except while another device is driving this PC', async () => {
    await useWakeStore.getState().setMicMuted(true)
    remote.active = true
    await render(<QuickCommandsSection />)

    expect((q('quick-command-unmute') as HTMLButtonElement).disabled).toBe(true)
    expect(q('quick-command-muted')?.textContent).toContain('End remote control before unmuting it.')

    remote.active = false
    await render(<QuickCommandsSection />)

    expect((q('quick-command-unmute') as HTMLButtonElement).disabled).toBe(false)
    await click(q('quick-command-unmute'))
    expect(useWakeStore.getState().muted).toBe(false)
  })
})
