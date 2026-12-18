import { COMMAND_ACTIONS, validateCommand, type CommandArgs } from '../../../shared/validation'
import { isKnownSafeAction, isSensitiveAction, SERVICE_ACTION_PERMISSIONS } from './actionPermissions'
import { runActionWithStatus } from './actions'
import { useSettingsStore } from '../state/settingsStore'
import { useWakeStore } from '../state/wakeStore'
import { useUiStore } from '../state/uiStore'
import { useQuickCommandStore } from '../state/quickCommandStore'
import { hasRemoteInput } from './remoteHost'

/**
 * quickCommands — a palette of things Sentinel can do right now, with no
 * model involved.
 *
 * "Take a screenshot", "mute the microphone", "open the file I opened last"
 * need no understanding, so they should not wait for any. The palette is
 * opened by a hotkey or by saying "quick command"; what it lists is chosen in
 * Settings; and what it runs is nothing new. Every entry is one of:
 *
 *   - an action that already exists in the sandboxed action layer, sent
 *     through the same `runAction` the voice and remote paths use — so the
 *     permission switch, the "Ask before running desktop actions" prompt and
 *     the action log all apply unchanged — or
 *   - a Sentinel-side switch (the microphone, whether it acts on its own)
 *     that touches nothing on the PC outside Sentinel.
 *
 * The palette cannot loosen a gate. It can only tighten one: a sensitive
 * action always asks, even when "Ask before running" is off.
 */

export type QuickCommandId =
  | 'take_screenshot'
  | 'mute_mic'
  | 'open_last_file'
  | 'toggle_focus_mode'
  | 'lock_workstation'
  | 'show_desktop'
  | 'mute_volume'
  | 'open_control_center'
  | 'close_active_window'
  | 'empty_recycle_bin'
  | 'clean_temp'

/** A desktop action as the palette asks for it: an allowlisted name and its arguments. */
export interface QuickCommandAction {
  name: string
  args: CommandArgs
}

interface QuickCommandBase {
  id: QuickCommandId
  /** Imperative, as it appears in the palette and in Settings. */
  label: string
  /** Extra words that find this command but are not in its label. */
  keywords: string[]
  /** One line for Settings: what it does, and anything it always asks first. */
  detail: string
  /** Off by default: shown in Settings, but not in the palette until it is switched on. */
  defaultEnabled: boolean
}

export type QuickCommand = QuickCommandBase & (
  | {
      kind: 'action'
      /** True for an action that always asks first, whatever the "Ask before running" switch says. */
      sensitive: boolean
      /** The action to run now. Some depend on this PC at this moment, so it is built just before it runs. */
      build: () => Promise<QuickCommandAction | string>
    }
  | {
      /** A Sentinel-side switch with no desktop action behind it. Returns the line to show. */
      kind: 'switch'
      run: () => Promise<string>
    }
)

const action = (name: string, args: CommandArgs = {}): QuickCommandAction => ({ name, args })

/**
 * Everything the palette can offer. Deliberately short, and drawn only from
 * the actions the rest of Sentinel already allows; there is no power action
 * here, because a machine that turns off deserves more than a keypress.
 */
export const QUICK_COMMANDS: readonly QuickCommand[] = [
  {
    id: 'take_screenshot', kind: 'action',
    label: 'Take a screenshot',
    keywords: ['screen', 'capture', 'grab'],
    detail: 'Saves a picture of your screen to the Screenshots folder.',
    defaultEnabled: true, sensitive: false,
    build: async () => action('take_screenshot'),
  },
  {
    id: 'mute_mic', kind: 'switch',
    label: 'Mute the microphone',
    keywords: ['mic', 'unmute', 'listening', 'stop'],
    detail: 'Closes the microphone until you unmute it. Sentinel keeps running, but hears nothing.',
    defaultEnabled: true,
    run: async () => useWakeStore.getState().setMicMuted(!useWakeStore.getState().muted),
  },
  {
    id: 'open_last_file', kind: 'action',
    label: 'Open the last file',
    keywords: ['recent', 'reopen', 'document'],
    detail: 'Opens the file you last opened with Sentinel, in its usual application.',
    defaultEnabled: true, sensitive: false,
    build: async () => {
      // Main remembers only an allowlisted folder and a path inside it. The
      // open itself is the ordinary open-file action, checked again in main.
      const last = await window.senti?.lastOpenedFile?.()
      if (!last) return 'No file has been opened with Sentinel yet, so there is nothing to open again.'
      return action('open_file', { root: last.root, path: last.path })
    },
  },
  {
    id: 'toggle_focus_mode', kind: 'switch',
    label: 'Toggle focus mode',
    keywords: ['do not disturb', 'quiet', 'pause', 'resume', 'proactive'],
    detail: 'Holds everything Sentinel does on its own until you run it again — the same switch as “Let Sentinel talk to me first”.',
    defaultEnabled: true,
    run: async () => {
      const next = !useSettingsStore.getState().permissions.proactive
      useSettingsStore.getState().setPermissions({ proactive: next })
      return next
        ? 'Focus mode off. Sentinel may speak up on its own again.'
        : 'Focus mode on. Sentinel will stay quiet until you turn it off.'
    },
  },
  {
    id: 'lock_workstation', kind: 'action',
    label: 'Lock this PC',
    keywords: ['lock', 'screen', 'away'],
    detail: 'Locks Windows, as if you pressed Win+L.',
    defaultEnabled: true, sensitive: false,
    build: async () => action('lock_workstation'),
  },
  {
    id: 'show_desktop', kind: 'action',
    label: 'Show the desktop',
    keywords: ['minimise', 'minimize', 'windows'],
    detail: 'Minimises every window. Nothing is closed.',
    defaultEnabled: true, sensitive: false,
    build: async () => action('show_desktop'),
  },
  {
    id: 'mute_volume', kind: 'action',
    label: 'Mute the system volume',
    keywords: ['sound', 'audio', 'unmute', 'speakers'],
    detail: 'Mutes or unmutes the sound of this PC.',
    defaultEnabled: true, sensitive: false,
    build: async () => action('set_volume', { direction: 'mute' }),
  },
  {
    id: 'open_control_center', kind: 'switch',
    label: 'Open Control Center',
    keywords: ['settings', 'preferences'],
    detail: 'Opens Sentinel’s Control Center.',
    defaultEnabled: true,
    run: async () => {
      useUiStore.getState().openSettings()
      return 'Control Center opened.'
    },
  },
  {
    id: 'close_active_window', kind: 'action',
    label: 'Close the active window',
    keywords: ['close', 'quit'],
    detail: 'Asks the window in front to close. Always asks first.',
    defaultEnabled: false, sensitive: true,
    build: async () => action('close_current'),
  },
  {
    id: 'empty_recycle_bin', kind: 'action',
    label: 'Empty the Recycle Bin',
    keywords: ['delete', 'trash', 'bin'],
    detail: 'Permanently deletes everything in the Recycle Bin. Always asks first.',
    defaultEnabled: false, sensitive: true,
    build: async () => action('empty_recycle_bin'),
  },
  {
    id: 'clean_temp', kind: 'action',
    label: 'Clean temporary files',
    keywords: ['delete', 'cleanup', 'temp'],
    detail: 'Deletes temporary files from this PC’s temp folders. Always asks first.',
    defaultEnabled: false, sensitive: true,
    build: async () => action('clean_temp'),
  },
]

export const QUICK_COMMAND_IDS = QUICK_COMMANDS.map((command) => command.id) as readonly QuickCommandId[]

export function findQuickCommand(id: string): QuickCommand | undefined {
  return QUICK_COMMANDS.find((command) => command.id === id)
}

/** The label as it reads right now: "Mute the microphone" becomes "Unmute the microphone" once muted. */
export function quickCommandLabel(command: QuickCommand): string {
  if (command.id === 'mute_mic') return useWakeStore.getState().muted ? 'Unmute the microphone' : command.label
  return command.label
}

/**
 * The actions outside the remote-command allowlist that the palette may
 * also run. Each already exists in the action layer with its own permission.
 */
const EXTRA_ACTIONS: readonly string[] = ['take_screenshot', 'show_desktop', 'close_current']

/**
 * May the palette run this as an action? It must be a known, permissioned
 * desktop action, not a service-owned one, and its arguments must pass the
 * same validation a remote command does. This is checked again at run time,
 * so a catalog entry cannot smuggle in anything the rest of Sentinel refuses.
 */
export function isQuickCommandAction(name: string, args: CommandArgs): boolean {
  if (!isKnownSafeAction(name) || Object.prototype.hasOwnProperty.call(SERVICE_ACTION_PERMISSIONS, name)) return false
  if ((COMMAND_ACTIONS as readonly string[]).includes(name)) return validateCommand(name, args) !== null
  return EXTRA_ACTIONS.includes(name)
}

// --- Settings ------------------------------------------------------------

export interface QuickCommandConfig {
  /** The commands shown in the palette, in the order the catalog lists them. */
  enabled: QuickCommandId[]
  /** Whether the global hotkey opens the palette. */
  hotkey: boolean
}

export const QUICK_COMMANDS_KEY = 'senti:quickCommands'

/** The hotkey, as it is shown to a person. It is fixed: a chosen-from-a-list hotkey is a setting nobody finishes. */
export const QUICK_COMMAND_HOTKEY_LABEL = 'Ctrl + Shift + .'

export function defaultQuickCommandConfig(): QuickCommandConfig {
  return {
    enabled: QUICK_COMMANDS.filter((command) => command.defaultEnabled).map((command) => command.id),
    hotkey: true,
  }
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
}

/**
 * The stored configuration, or the default for anything that is not one.
 * Unknown ids are dropped (a command from another build) and the order is
 * always the catalog's, so a hand-edited value can only choose less.
 */
export function normalizeQuickCommandConfig(raw: unknown): QuickCommandConfig {
  if (!isPlainObject(raw)) return defaultQuickCommandConfig()
  const wanted = Array.isArray(raw.enabled) ? new Set(raw.enabled.filter((id): id is QuickCommandId => (QUICK_COMMAND_IDS as readonly string[]).includes(id))) : null
  return {
    enabled: wanted ? QUICK_COMMAND_IDS.filter((id) => wanted.has(id)) : defaultQuickCommandConfig().enabled,
    hotkey: typeof raw.hotkey === 'boolean' ? raw.hotkey : true,
  }
}

export function loadQuickCommandConfig(): QuickCommandConfig {
  try {
    return normalizeQuickCommandConfig(JSON.parse(localStorage.getItem(QUICK_COMMANDS_KEY) ?? 'null'))
  } catch {
    return defaultQuickCommandConfig()
  }
}

export function saveQuickCommandConfig(config: QuickCommandConfig): QuickCommandConfig {
  const next = normalizeQuickCommandConfig(config)
  try {
    localStorage.setItem(QUICK_COMMANDS_KEY, JSON.stringify(next))
  } catch {
    // Kept for this session.
  }
  return next
}

export function quickCommandEnabled(config: QuickCommandConfig, id: QuickCommandId): boolean {
  return config.enabled.includes(id)
}

/**
 * Ask the main process to own the hotkey, or to release it, and record the
 * answer. False when another program already has the key combination.
 */
export async function syncQuickCommandHotkey(enabled: boolean): Promise<boolean> {
  let active = false
  try {
    // Always call, in both directions: switching the hotkey off must tell the
    // main process to give the key combination back.
    const releasedOrRegistered = (await window.senti?.setQuickCommandHotkey?.(enabled)) === true
    active = enabled && releasedOrRegistered
  } catch {
    active = false
  }
  useQuickCommandStore.getState().setHotkeyActive(active)
  return active
}

/** The commands a query finds: every word of it must appear in the label or the keywords. */
export function filterQuickCommands(config: QuickCommandConfig, query: string): QuickCommand[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const shown = QUICK_COMMANDS.filter((command) => quickCommandEnabled(config, command.id))
  if (words.length === 0) return shown
  return shown.filter((command) => {
    const haystack = `${quickCommandLabel(command)} ${command.keywords.join(' ')}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

// --- Running -------------------------------------------------------------

/**
 * The line that refuses a switch while another device is driving this PC, or
 * null when it may run. Only the two switches that give something back are
 * held: letting Sentinel act on its own again, and reopening the microphone.
 * Muting and holding Sentinel are still allowed — they only restrict.
 */
export function remoteControlRefusal(id: QuickCommandId): string | null {
  if (!hasRemoteInput()) return null
  if (id === 'toggle_focus_mode' && !useSettingsStore.getState().permissions.proactive) {
    return 'End remote control before letting Sentinel act on its own again.'
  }
  if (id === 'mute_mic' && useWakeStore.getState().muted) {
    return 'End remote control before unmuting the microphone.'
  }
  return null
}

export interface QuickCommandOutcome {
  id: QuickCommandId
  /** One line for the palette to show afterwards. */
  text: string
  /** True only when the action was carried out. */
  ran: boolean
}

/**
 * Run one command from the palette.
 *
 * An action goes through `runAction` under the `quick` source, so it meets
 * the same gates in the same order as a voice request: the permission
 * switch, the confirmation prompt (always, for a sensitive action), and the
 * main-process allowlist. A switch changes a Sentinel setting and nothing
 * else. The returned line is what happened, including when the answer is a
 * refusal.
 */
export async function runQuickCommand(id: string, config: QuickCommandConfig): Promise<QuickCommandOutcome> {
  const command = findQuickCommand(id)
  if (!command || !quickCommandEnabled(config, command.id)) {
    return { id: id as QuickCommandId, text: 'That command is not in your quick commands.', ran: false }
  }
  if (command.kind === 'switch') {
    // While another device is driving this PC, its keystrokes and clicks are
    // the ones in the palette. So the palette follows the rule the Control
    // Center already lives by: remote control may restrict, never release.
    const refused = remoteControlRefusal(command.id)
    if (refused) return { id: command.id, text: refused, ran: false }
    const text = await command.run()
    return { id: command.id, text, ran: true }
  }
  const built = await command.build()
  if (typeof built === 'string') return { id: command.id, text: built, ran: false }
  if (!isQuickCommandAction(built.name, built.args)) {
    return { id: command.id, text: 'That command is not on the list of actions Sentinel is allowed to run.', ran: false }
  }
  const { text, status } = await runActionWithStatus(
    { name: built.name, args: built.args },
    'quick',
    undefined,
    { requireConfirmation: command.sensitive },
  )
  return { id: command.id, text: text ?? 'That command is not available in this version of Sentinel.', ran: status === 'executed' }
}
