/// <reference types="vite/client" />
import type { UpdateApplyResult, UpdateSnapshot } from '../../shared/updateTypes'
import type { ProactiveLogEntry, ProactivePolicy } from '../../shared/proactiveTypes'
import type { DueReminder, Reminder, ReminderAddResult, ReminderRequest } from '../../shared/reminderTypes'
import type { ClipboardSnapshot } from '../../shared/clipboardTypes'
import type { DocumentReadRequest, DocumentReadResult } from '../../shared/documentTypes'
import type { FocusState } from '../../shared/focusTypes'
import type { NetOutcome } from '../../shared/connectivityTypes'
import type { ConversationTurn } from '../../shared/conversationTypes'
import type { BackupApplyResult, BackupExportResult, BackupInspectResult, BackupSettings } from '../../shared/backupTypes'
import type { SettingsExportResult, SettingsImportPreview, SettingsImportResult, TransferLocalState } from '../../shared/settingsBundleTypes'
import type { Macro, MacroInput, MacroRunStatus, MacroSaveError, MacroSaveResult } from '../../shared/macroTypes'

export interface ApiRequest {
  baseUrl?: string
  path: string
  method?: string
  body?: unknown
  /** Automatic calls must pass the native policy check just before dispatch. */
  proactive?: boolean
  /** Attach the device token (default true). */
  auth?: boolean
  /** Give up sooner than the route's own deadline. Clamped in main; a call can never be unbounded. */
  timeoutMs?: number
}

export interface ServerConfigResult {
  ok: boolean
  baseUrl: string
  override: string
  unlinked: boolean
  error?: string
}

export interface ApiResponse<T = unknown> {
  ok: boolean
  status: number
  data: T
  /** What happened on the wire: an answer, no route to the server, a timeout, or nothing sent. */
  net?: NetOutcome
}

interface SentinelAPI {
  platform: () => Promise<string>
  deviceInfo: () => Promise<{ hostname: string; platform: string }>
  /** A fingerprint of the physical machine (survives reinstall) — used to stop one PC being linked to two different accounts. */
  hardwareId: () => Promise<string>
  quit: () => Promise<boolean>
  /** 'setup' first run, 'panel' control center, 'hud' the floating orb. */
  setWindowMode: (mode: 'setup' | 'hud' | 'panel') => Promise<boolean>
  /** Fill the display while driving another machine, and give it back after. */
  enterFullscreen: () => Promise<boolean>
  exitFullscreen: () => Promise<boolean>
  /** Show the HUD (big orb) while Sentinel is being spoken to. */
  hudShow: () => Promise<boolean>
  hudShowProactive: () => boolean
  /** Show a native OS notification gated by the main-process proactive policy. */
  notifyProactive: (title: string, body: string) => boolean
  /** Focus mode covers fullscreen apps, calls, presentations and deep work. Pending checks also hold proactive actions. */
  focusState: () => FocusState | null
  /** Fired when focus mode starts, changes or ends. Returns unsubscribe. */
  onFocusState: (cb: (state: FocusState) => void) => () => void
  /** Shrink back to the small corner presence. */
  hudHide: () => Promise<boolean>
  /** Mark automatic prompts as proactive, but not safety confirmations. */
  setHudInteractive: (interactive: boolean, proactive?: boolean) => Promise<boolean>
  /** Suspend Sentinel's own injector for one desktop confirmation, then verify/release that lease. */
  beginActionConfirmationInput: (id: string) => Promise<boolean>
  isActionConfirmationInputHeld: (id: string) => boolean
  endActionConfirmationInput: (id: string) => Promise<void>
  /** Fully hide the Sentinel window — it keeps listening in the background. */
  hideWindow: () => Promise<boolean>
  /** Restore the Sentinel window to HUD mode after it was hidden. */
  restoreWindow: () => Promise<boolean>
  /** Fired from the tray / second launch to open Settings. Returns unsubscribe. */
  onOpenSettings: (cb: () => void) => () => void
  /** Tap-to-talk hotkey pressed — open a conversation. Returns unsubscribe. */
  onTalk: (cb: () => void) => () => void
  /** Quick-command hotkey pressed — open the palette. Returns unsubscribe. */
  onQuickCommand: (cb: () => void) => () => void
  /** Switch the quick-command hotkey on or off. False when another program owns the key combination. */
  setQuickCommandHotkey: (enable: boolean) => Promise<boolean>
  /**
   * The last file opened in its application: an allowlisted root plus a path
   * relative to it. Opening it again goes through the normal `open_file` action.
   */
  lastOpenedFile: () => Promise<{ root: string; path: string; label: string } | null>
  /** Setup-completion flag read from a file at boot (survives port changes). */
  setupCompletedAtBoot: boolean
  persistSetupCompleted: (done: boolean) => Promise<boolean>
  /** Configured backend server read from main at boot. */
  serverAtBoot: { baseUrl: string; override: string } | null
  /** Persist a new backend server origin in main (unlinks any old server's token). */
  setApiBase: (url: string) => Promise<ServerConfigResult>
  /** Real vitals for this machine (memory, disk, top processes, startup apps). */
  systemInfo: (proactive?: boolean) => Promise<SystemSnapshot | null>
  /** Background heartbeat: no process list, window titles, or activity journal. */
  statusVitals: () => Promise<{ ramUsedPct: number; disk?: { drive: string; freeGB: number } }>
  /** Screenshots — only ever taken because you asked for one. */
  screenshotSave: () => Promise<{ ok: boolean; path?: string }>
  screenshotGrab: () => Promise<string | null>
  /** Open the folder saved screenshots live in, from a direct click in Settings. */
  openScreenshotsFolder: () => Promise<boolean>
  /** Desktop capture source ids for the live remote screen view. */
  screenSources: () => Promise<{ id: string; name: string; displayId: string; selected: boolean }[]>
  /** Switch which monitor gets shared/controlled (takes effect on the next session). */
  setScreenSource: (displayId: string) => Promise<boolean>
  /** OS clipboard (text only), for cross-device clipboard sync. */
  clipboardRead: () => Promise<string>
  clipboardWrite: (text: string) => Promise<boolean>
  /**
   * What KIND of thing is on the clipboard, for the one request that names it.
   * Text comes back only when that is genuinely what is there.
   */
  clipboardInspect: () => Promise<ClipboardSnapshot>
  /** Hold the machine awake while a monitored task runs. */
  /** `holder` is a caller id — the lock is ref-counted so independent callers (a
   * running task, screen share) don't turn off each other's hold on it. */
  keepAwake: (on: boolean, holder: string) => Promise<boolean>
  /** OS actions (whitelisted or scoped in main). */
  openApp: (name: string) => Promise<{ ok: boolean; label?: string; focused?: boolean; error?: string }>
  focusWindow: (
    target: string | { name?: string; title?: string; app?: string }
  ) => Promise<{ ok: boolean; label?: string; error?: string }>
  closeApp: (name: string) => Promise<{ ok: boolean; label?: string; error?: string }>
  /** Close whatever window is in the foreground right now. */
  prepareCloseCurrentApp: () => Promise<{ token: string; label: string } | null>
  closeCurrentApp: (token: string) => Promise<{ ok: boolean; label: string; error?: 'stale' | 'denied' | 'failed' }>
  /** Minimise every window — back to the desktop. */
  showDesktop: () => Promise<boolean>
  cleanTemp: () => Promise<{ freedMB: number; files: number }>
  /** Clean up on screen — opens the folder and clears it where you can see. */
  cleanTempVisible: () => Promise<{ freedMB: number; files: number; shown: boolean }>
  emptyRecycleBin: () => Promise<{ freedMB: number; files: number }>
  openFolder: (
    target: string | { root?: string; path?: string; name?: string; query?: string }
  ) => Promise<{ ok: boolean; label?: string; error?: string }>
  /** Serve a folder listing / a file to another of your devices. */
  serveList: (root: string, rel: string) => Promise<string>
  serveRead: (root: string, rel: string) => Promise<string>
  openFile: (
    target: string | { root?: string; path?: string; query?: string; name?: string }
  ) => Promise<{ ok: boolean; label?: string; count?: number; error?: string }>
  /** Read one document the user approved; the reply is a single capped chunk. */
  documentRead: (request: DocumentReadRequest) => Promise<DocumentReadResult>
  documentPick: () => Promise<{ ok: boolean; path?: string; canceled?: boolean }>
  /** The real path of a dropped File, or '' when it has none. */
  documentPathForFile: (file: File) => string
  revealInExplorer: (
    target: string | { root?: string; path?: string; query?: string; name?: string }
  ) => Promise<{ ok: boolean; label?: string; error?: string }>
  lockWorkstation: () => Promise<boolean>
  power: (mode: string) => Promise<boolean>
  /** The foreground window's title + process, so Sentinel can speak up about it. */
  activeWindow: (proactive?: boolean) => Promise<{ title: string; process: string } | null>
  /** Apply input from the machine remotely driving this one. */
  remoteInput: (events: unknown[]) => Promise<boolean>
  remoteInputStop: () => Promise<boolean>
  /** Release every held key on the host — called when the session ends or the viewer loses focus. */
  resetRemoteKeyState: () => Promise<boolean>
  volume: (direction: 'up' | 'down' | 'mute') => Promise<boolean>
  /** Current master output volume, 0-100 — read locally, never uploaded. */
  volumeLevel: () => Promise<number | null>
  /** Battery percentage + charging state, or null when the machine has no battery. */
  battery: () => Promise<{ percent: number; charging: boolean } | null>

  /** Local VS Code pairing. The secret is shown in native UI, never returned over IPC. */
  codeBridgePair: () => Promise<{ ok: boolean; text: string }>
  codeBridgeDisable: () => Promise<{ ok: boolean; text: string }>
  codeBridgeStatus: () => Promise<string>
  codeBridgeRequest: (command: string, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>

  /** Call the backend from the main process (token attached there). */
  api: <T = unknown>(req: ApiRequest) => Promise<ApiResponse<T>>
  /** Store the pairing token (encrypted by the OS keystore, in main). */
  tokenSet: (token: string) => Promise<boolean>
  tokenClear: () => Promise<boolean>
  /** Whether this device is linked. There is no way to READ the token. */
  tokenPresent: () => Promise<boolean>

  /** Synchronous, device-wide state. Null fields have not yet been initialized. */
  readProactiveData: () => { policy: ProactivePolicy | null; entries: ProactiveLogEntry[] | null }
  saveProactivePolicy: (policy: ProactivePolicy) => boolean
  saveProactiveLog: (entries: ProactiveLogEntry[]) => boolean

  /** Sentinel's memory — facts it keeps about you. Local file, never uploaded. */
  memoryList: () => Promise<SentinelMemory[]>
  memoryAdd: (text: string) => Promise<SentinelMemory[]>
  /** Returns only a newly saved fact whose reason and exact-id Undo are already in native history. */
  memoryAddLearned: (text: string) => Promise<SentinelMemory | null>
  memoryForget: (id: string) => Promise<SentinelMemory[]>
  /** Rewrite one fact in place; the entry keeps the date it was learned on. */
  memoryUpdate: (id: string, text: string) => Promise<SentinelMemory[]>
  memoryClear: () => Promise<SentinelMemory[]>

  /**
   * The searchable conversation log, stored by main in `conversations.json`.
   * A history only: it is never read back into a conversation or uploaded.
   */
  conversationList: () => Promise<ConversationTurn[]>
  /** Store turns that are not already stored; resolves to the whole log. */
  conversationAppend: (turns: ConversationTurn[]) => Promise<ConversationTurn[]>
  conversationClear: () => Promise<ConversationTurn[]>

  /**
   * Backup and restore. Main owns the file dialogs, every file a backup
   * touches, and all validation; the renderer supplies its own preferences,
   * shows the plan main returns, and confirms it.
   */
  backupExport: (settings: BackupSettings) => Promise<BackupExportResult>
  /** Choose a file, validate it, and get back exactly what restoring it would change. */
  backupInspect: (currentSettings: BackupSettings) => Promise<BackupInspectResult>
  /** Apply a previewed import by the token that preview returned. */
  backupApply: (token: string) => Promise<BackupApplyResult>
  backupCancel: (token: string) => Promise<boolean>

  /**
   * Settings export and import, for moving a setup to another PC. Main owns
   * the dialogs, the device token and every check. `includeSecrets` is a
   * request: main confirms it natively before anything sensitive is written.
   */
  settingsExport: (local: TransferLocalState, options: { includeSecrets: boolean }) => Promise<SettingsExportResult>
  /** Choose a file, validate it, and get back exactly what importing it would change. */
  settingsImportInspect: (local: TransferLocalState) => Promise<SettingsImportPreview>
  /** Apply a previewed import. The file's credentials are applied only when `applySecrets` is true. */
  settingsImportApply: (token: string, options: { applySecrets: boolean }) => Promise<SettingsImportResult>
  settingsImportCancel: (token: string) => Promise<boolean>

  /** The local, aggregated activity journal Sentinel learns your habits from. */
  activityRecord: (process: string, title: string, minutes: number) => Promise<ActivityBucket[]>
  activityList: () => Promise<ActivityBucket[]>
  activityClear: () => Promise<ActivityBucket[]>

  /** Background auto-updater controls (main-process verified staging). */
  updateGetState: () => Promise<UpdateSnapshot>
  updateCheck: () => Promise<UpdateSnapshot>
  /** Pass the staged version shown to the user; a different staged installer is never run. */
  updateApply: (expectedVersion?: string) => Promise<UpdateApplyResult>
  updateDefer: (durationMs?: number) => Promise<UpdateSnapshot>
  onUpdateState: (cb: (snapshot: UpdateSnapshot) => void) => () => void

  /** Reminders and timers — stored and timed in the main process, so they outlive the window. */
  reminderList: () => Promise<Reminder[]>
  reminderAdd: (request: ReminderRequest) => Promise<ReminderAddResult>
  /** Macros kept in a local file by main. `macroSave` validates the whole macro again there. */
  macroList: () => Promise<Macro[] | { ok: false; error: MacroSaveError }>
  macroSave: (macro: MacroInput) => Promise<MacroSaveResult>
  macroDelete: (id: string) => Promise<boolean>
  /** Bind "approved" to one exact step list; null when the id or hash does not match. */
  macroApprove: (id: string, stepsHash: string) => Promise<Macro | null>
  macroRecordRun: (id: string, run: { status: MacroRunStatus; stepIndex: number }) => Promise<Macro | null>
  /** Type text into the focused window through the existing input injector. */
  typeText: (text: string) => Promise<{ ok: boolean; error?: 'invalid' | 'own-window' | 'busy' | 'denied' }>
  /** Cancel one before it fires. False when there was no such reminder. */
  reminderCancel: (id: string) => Promise<boolean>
  /** Collect the ones that have fired since the last call; each is handed over once. */
  reminderTakeDue: () => Promise<DueReminder[]>
  onRemindersChanged: (cb: (pending: Reminder[]) => void) => () => void
  onTrayStopCapture: (cb: () => void) => () => void
  onTrayReminderCancelled: (cb: (ok: boolean) => void) => () => void
  onReminderDue: (cb: () => void) => () => void
}

export interface SentinelMemory {
  id: string
  text: string
  createdAt: number
  /** How it got here: added on request, or worked out from the activity journal. */
  source?: 'manual' | 'learned'
}

/** One aggregated slice of how you spent time — never a raw activity log. */
export interface ActivityBucket {
  day: string
  process: string
  part: string
  minutes: number
  samples: string[]
}

export interface SystemSnapshot {
  os: string
  cpu: string
  cores: number
  ramTotalGB: number
  ramUsedGB: number
  ramUsedPct: number
  uptimeHours: number
  disks?: { drive: string; totalGB: number; freeGB: number; usedPct: number }[]
  topProcesses?: { name: string; memMB: number }[]
  startupApps?: number
  /** The window in the foreground, so Sentinel knows what you're actually doing. */
  activeWindow?: { title: string; process: string } | null
  /** What Sentinel has noticed about your habits, from the local journal. */
  habits?: string
}

declare global {
  interface Window {
    senti: SentinelAPI
  }
}

export {}
