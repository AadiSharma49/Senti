import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { DocumentReadRequest, DocumentReadResult } from '../../shared/documentTypes'
import type { ProactiveLogEntry, ProactivePolicy } from '../../shared/proactiveTypes'
import type { ConversationTurn } from '../../shared/conversationTypes'
import type { BackupApplyResult, BackupExportResult, BackupInspectResult, BackupSettings } from '../../shared/backupTypes'
import type { SettingsExportResult, SettingsImportPreview, SettingsImportResult, TransferLocalState } from '../../shared/settingsBundleTypes'
import type { LastOpenedFile } from './lastFile'

/**
 * The renderer's entire view of the outside world.
 *
 * Deliberately NO way to read the device token: the renderer can link, unlink,
 * and check whether a token exists, but the value itself never crosses this
 * bridge. All backend calls go through `api`, which runs in the main process
 * and attaches the token there — so a compromised renderer (XSS, a rogue
 * dependency, an open DevTools) cannot steal the credential.
 */
contextBridge.exposeInMainWorld('senti', {
  platform: () => ipcRenderer.invoke('senti:get-platform'),
  deviceInfo: () => ipcRenderer.invoke('senti:device-info'),
  /** A fingerprint of the physical machine (survives reinstall) — used to stop one PC being linked to two different accounts. */
  hardwareId: () => ipcRenderer.invoke('senti:hardware-id'),
  quit: () => ipcRenderer.invoke('senti:quit'),

  /** 'setup' first run, 'panel' control center, 'hud' the floating orb. */
  setWindowMode: (mode: 'setup' | 'hud' | 'panel') => ipcRenderer.invoke('senti:set-window-mode', mode),
  /** Fill the display while driving another machine, and give it back after. */
  enterFullscreen: () => ipcRenderer.invoke('senti:enter-fullscreen'),
  exitFullscreen: () => ipcRenderer.invoke('senti:exit-fullscreen'),
  /** Show the HUD (big orb) while Senti is being spoken to. */
  hudShow: () => ipcRenderer.invoke('senti:hud-show'),
  // Complete the permission check and display in one native turn. A queued HUD
  // request must not surface after the user revokes permission or quiet begins.
  hudShowProactive: () => ipcRenderer.sendSync('senti:hud-show-proactive') === true,
  notifyProactive: (title: string, body: string) =>
    ipcRenderer.sendSync('senti:notify-proactive', title, body) === true,
  /** Current focus state, including deep work and pending checks, or null if unavailable. */
  focusState: () => ipcRenderer.sendSync('senti:focus-state'),
  /** Pushed by main each time focus mode starts, changes or ends. Returns unsubscribe. */
  onFocusState: (cb: (state: unknown) => void) => {
    const handler = (_e: unknown, state: unknown) => cb(state)
    ipcRenderer.on('senti:focus-state', handler)
    return () => ipcRenderer.removeListener('senti:focus-state', handler)
  },
  /** Shrink back to the small corner presence. */
  hudHide: () => ipcRenderer.invoke('senti:hud-hide'),
  /** Mark automatic prompts as proactive, but not safety confirmations. */
  setHudInteractive: (interactive: boolean, proactive?: boolean) => ipcRenderer.invoke('senti:set-hud-interactive', interactive, proactive),
  /** Suspend Sentinel's own injector for one desktop confirmation, then verify/release that lease. */
  beginActionConfirmationInput: (id: string) => ipcRenderer.invoke('senti:action-confirmation-input-begin', id),
  isActionConfirmationInputHeld: (id: string) => ipcRenderer.sendSync('senti:action-confirmation-input-held', id) === true,
  endActionConfirmationInput: (id: string) => ipcRenderer.invoke('senti:action-confirmation-input-end', id),
  /** Fully hide the Sentinel window — it keeps listening in the background. */
  hideWindow: () => ipcRenderer.invoke('senti:hide-window'),
  /** Restore the Sentinel window to HUD mode after it was hidden. */
  restoreWindow: () => ipcRenderer.invoke('senti:restore-window'),
  /** Fired from the tray / second launch. Returns an unsubscribe function. */
  onOpenSettings: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('senti:open-settings', handler)
    return () => ipcRenderer.removeListener('senti:open-settings', handler)
  },

  /** Tap-to-talk hotkey pressed. Returns an unsubscribe function. */
  onTalk: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('senti:talk', handler)
    return () => ipcRenderer.removeListener('senti:talk', handler)
  },

  /** Quick-command hotkey pressed — open the palette. Returns an unsubscribe function. */
  onQuickCommand: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('senti:quick-command', handler)
    return () => ipcRenderer.removeListener('senti:quick-command', handler)
  },
  /** Switch the quick-command hotkey on or off. False when another program owns the key combination. */
  setQuickCommandHotkey: (enable: boolean) => ipcRenderer.invoke('senti:quick-command-hotkey', enable) as Promise<boolean>,
  /** The last file opened in its application, as a root plus a path relative to it. */
  lastOpenedFile: () => ipcRenderer.invoke('senti:last-opened-file') as Promise<LastOpenedFile | null>,

  // Setup-completion flag, persisted to a FILE in main (origin-independent, so
  // it survives a local-server port change). Read synchronously at boot.
  setupCompletedAtBoot: (() => {
    try {
      return ipcRenderer.sendSync('senti:get-setup') === true
    } catch {
      return false
    }
  })(),
  persistSetupCompleted: (done: boolean) => ipcRenderer.invoke('senti:set-setup', done),

  // Configured backend server, owned by main so outbound authenticated calls
  // are pinned there rather than trusting a renderer-supplied baseUrl.
  serverAtBoot: (() => {
    try {
      return ipcRenderer.sendSync('senti:get-api-base') as { baseUrl: string; override: string }
    } catch {
      return null
    }
  })(),
  setApiBase: (url: string) =>
    ipcRenderer.invoke('senti:set-api-base', url) as Promise<{
      ok: boolean
      baseUrl: string
      override: string
      unlinked: boolean
      error?: string
    }>,

  /** Real vitals for THIS machine, so the assistant can answer about it. */
  systemInfo: (proactive?: boolean) => ipcRenderer.invoke('senti:system-info', proactive),
  statusVitals: () => ipcRenderer.invoke('senti:status-vitals'),

  /** Screenshots — only ever taken because you asked for one. */
  screenshotSave: () => ipcRenderer.invoke('senti:screenshot-save'),
  screenshotGrab: () => ipcRenderer.invoke('senti:screenshot-grab'),
  /** Open the folder saved screenshots live in (created if needed). */
  openScreenshotsFolder: () => ipcRenderer.invoke('senti:open-screenshots-folder'),

  /** Desktop capture source ids for the live remote screen view. */
  screenSources: () => ipcRenderer.invoke('senti:screen-sources'),
  setScreenSource: (displayId: string) => ipcRenderer.invoke('senti:set-screen-source', displayId),

  /** OS clipboard (text only), for cross-device clipboard sync. */
  clipboardRead: () => ipcRenderer.invoke('senti:clipboard-read'),
  clipboardWrite: (text: string) => ipcRenderer.invoke('senti:clipboard-write', text),
  /** What is on the clipboard — classified, and only ever asked on request. */
  clipboardInspect: () => ipcRenderer.invoke('senti:clipboard-inspect'),

  /** Only main can generate, display and store the VS Code pairing key. */
  codeBridgePair: () => ipcRenderer.invoke('senti:code-bridge-pair'),
  codeBridgeDisable: () => ipcRenderer.invoke('senti:code-bridge-disable'),
  codeBridgeStatus: () => ipcRenderer.invoke('senti:code-bridge-status'),
  codeBridgeRequest: async (command: string, args: Record<string, unknown>) => {
    try { return await ipcRenderer.invoke('senti:code-bridge-request', command, args) }
    catch { return { ok: false, text: 'Could not send the request to the VS Code bridge.' } }
  },

  // Device-wide consent and history are ordered with native automatic writes.
  readProactiveData: () => ipcRenderer.sendSync('senti:read-proactive-data'),
  saveProactivePolicy: (policy: ProactivePolicy) => ipcRenderer.sendSync('senti:save-proactive-policy', policy) === true,
  saveProactiveLog: (entries: ProactiveLogEntry[]) => ipcRenderer.sendSync('senti:save-proactive-log', entries) === true,

  /** Senti's memory — facts it keeps about you. Local file, never uploaded. */
  memoryList: () => ipcRenderer.invoke('senti:memory-list'),
  memoryAdd: (text: string) => ipcRenderer.invoke('senti:memory-add', text),
  memoryAddLearned: async (text: string) => {
    // Commit before yielding to another renderer event; keep the caller's Promise API.
    const result = ipcRenderer.sendSync('senti:memory-add-learned', text)
    if (result?.ok !== true) throw new Error('Could not save the learned memory.')
    return result.added
  },
  memoryForget: (id: string) => ipcRenderer.invoke('senti:memory-forget', id),
  memoryUpdate: (id: string, text: string) => ipcRenderer.invoke('senti:memory-update', id, text),
  memoryClear: () => ipcRenderer.invoke('senti:memory-clear'),

  /** The searchable conversation log — a local history, never sent anywhere by these calls. */
  conversationList: () => ipcRenderer.invoke('senti:conversation-list'),
  conversationAppend: (turns: ConversationTurn[]) => ipcRenderer.invoke('senti:conversation-append', turns),
  conversationClear: () => ipcRenderer.invoke('senti:conversation-clear'),

  /**
   * Backup and restore. The file dialogs, every file a backup touches, and all
   * validation live in main; the renderer only supplies its own preferences,
   * shows the plan main returns, and confirms it.
   */
  backupExport: (settings: BackupSettings) => ipcRenderer.invoke('senti:backup-export', settings) as Promise<BackupExportResult>,
  /** Choose a file, validate it, and get back exactly what restoring it would change. */
  backupInspect: (currentSettings: BackupSettings) => ipcRenderer.invoke('senti:backup-inspect', currentSettings) as Promise<BackupInspectResult>,
  /** Apply a previewed import by the token that preview returned. */
  backupApply: (token: string) => ipcRenderer.invoke('senti:backup-apply', token) as Promise<BackupApplyResult>,
  backupCancel: (token: string) => ipcRenderer.invoke('senti:backup-cancel', token) as Promise<boolean>,

  /**
   * Settings export and import, for moving a setup to another PC. Main owns
   * the dialogs, the device token and every check; `includeSecrets` is a
   * request, which main confirms natively before writing anything sensitive.
   */
  settingsExport: (local: TransferLocalState, options: { includeSecrets: boolean }) =>
    ipcRenderer.invoke('senti:settings-export', local, options) as Promise<SettingsExportResult>,
  /** Choose a file, validate it, and get back exactly what importing it would change. */
  settingsImportInspect: (local: TransferLocalState) =>
    ipcRenderer.invoke('senti:settings-import-inspect', local) as Promise<SettingsImportPreview>,
  /** Apply a previewed import. The file's credentials are applied only when `applySecrets` is true. */
  settingsImportApply: (token: string, options: { applySecrets: boolean }) =>
    ipcRenderer.invoke('senti:settings-import-apply', token, options) as Promise<SettingsImportResult>,
  settingsImportCancel: (token: string) => ipcRenderer.invoke('senti:settings-import-cancel', token) as Promise<boolean>,

  /** The local, aggregated activity journal Senti learns your habits from. */
  // Like a learned insert, commit this sample in order with consent changes.
  activityRecord: async (process: string, title: string, minutes: number) =>
    ipcRenderer.sendSync('senti:activity-record', process, title, minutes),
  activityList: () => ipcRenderer.invoke('senti:activity-list'),
  activityClear: () => ipcRenderer.invoke('senti:activity-clear'),
  /** Hold the machine awake while a monitored task runs. */
  keepAwake: (on: boolean, holder: string) => ipcRenderer.invoke('senti:keep-awake', on, holder),

  /** OS actions. All whitelisted or scoped in main — never a raw command. */
  openApp: (name: string) => ipcRenderer.invoke('senti:open-app', name),
  focusWindow: (target: string | { name?: string; title?: string; app?: string }) =>
    ipcRenderer.invoke('senti:focus-window', target),
  closeApp: (name: string) => ipcRenderer.invoke('senti:close-app', name),
  /** Snapshot the foreground window before showing or focusing the approval HUD. */
  prepareCloseCurrentApp: () => ipcRenderer.invoke('senti:prepare-close-current-app'),
  closeCurrentApp: (token: string) => ipcRenderer.invoke('senti:close-current-app', token),
  /** Minimise every window — back to the desktop. */
  showDesktop: () => ipcRenderer.invoke('senti:show-desktop'),
  cleanTemp: () => ipcRenderer.invoke('senti:clean-temp'),
  /** Clean up on screen — opens the folder and clears it where you can see. */
  cleanTempVisible: () => ipcRenderer.invoke('senti:clean-temp-visible'),
  emptyRecycleBin: () => ipcRenderer.invoke('senti:empty-recycle-bin'),
  openFolder: (target: string | { root?: string; path?: string; name?: string; query?: string }) =>
    ipcRenderer.invoke('senti:open-folder', target),
  /** Serve a folder listing / a file to another of your devices. */
  serveList: (root: string, rel: string) => ipcRenderer.invoke('senti:serve-list', root, rel),
  serveRead: (root: string, rel: string) => ipcRenderer.invoke('senti:serve-read', root, rel),
  openFile: (target: string | { root?: string; path?: string; query?: string; name?: string }) =>
    ipcRenderer.invoke('senti:open-file', target),
  /** Read one document the user approved. Main returns a single capped chunk. */
  documentRead: (request: DocumentReadRequest) =>
    ipcRenderer.invoke('senti:document-read', request) as Promise<DocumentReadResult>,
  /** Choose a document with the native picker; main owns the dialog. */
  documentPick: () => ipcRenderer.invoke('senti:document-pick') as Promise<{ ok: boolean; path?: string; canceled?: boolean }>,
  /**
   * The real path of a dropped File. `webUtils` only exists in the preload
   * world under context isolation, and `File.path` is gone in Electron 32.
   */
  documentPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  revealInExplorer: (target: string | { root?: string; path?: string; query?: string; name?: string }) =>
    ipcRenderer.invoke('senti:reveal-in-explorer', target),
  lockWorkstation: () => ipcRenderer.invoke('senti:lock-workstation'),
  power: (mode: string) => ipcRenderer.invoke('senti:power', mode),
  /** The foreground window's title + process, so Sentinel can speak up about it. */
  activeWindow: (proactive?: boolean) => ipcRenderer.invoke('senti:active-window', proactive),
  /** Apply input from the machine remotely driving this one. */
  remoteInput: (events: unknown[]) => ipcRenderer.invoke('senti:remote-input', events),
  remoteInputStop: () => ipcRenderer.invoke('senti:remote-input-stop'),
  /** Release every held key on the host — called when the session ends. */
  resetRemoteKeyState: () => ipcRenderer.invoke('senti:reset-remote-key-state'),
  volume: (direction: 'up' | 'down' | 'mute') => ipcRenderer.invoke('senti:volume', direction),
  /** Current master output volume (0-100) for the local voice fast-path. */
  volumeLevel: () => ipcRenderer.invoke('senti:volume-level') as Promise<number | null>,
  /** Battery percentage + charging, or null when this machine has no battery. */
  battery: () => ipcRenderer.invoke('senti:battery') as Promise<{ percent: number; charging: boolean } | null>,

  // Backend access — the token is attached in main and pinned to the server configured there.
  // Every call is bounded by a deadline in main and reports what happened on the wire.
  api: (req: { baseUrl?: string; path: string; method?: string; body?: unknown; auth?: boolean; proactive?: boolean; timeoutMs?: number }) =>
    ipcRenderer.invoke('senti:api', req),
  tokenSet: (token: string) => ipcRenderer.invoke('senti:token-set', token),
  tokenClear: () => ipcRenderer.invoke('senti:token-clear'),
  tokenPresent: () => ipcRenderer.invoke('senti:token-present'),

  // Background auto-updater (main-process verified staging + user-controlled restart).
  updateGetState: () => ipcRenderer.invoke('senti:update-get-state'),
  updateCheck: () => ipcRenderer.invoke('senti:update-check'),
  updateApply: (expectedVersion?: string) => ipcRenderer.invoke('senti:update-apply', expectedVersion),
  updateDefer: (durationMs?: number) => ipcRenderer.invoke('senti:update-defer', durationMs),
  onUpdateState: (cb: (snapshot: unknown) => void) => {
    const handler = (_e: unknown, snapshot: unknown) => cb(snapshot)
    ipcRenderer.on('senti:update-state', handler)
    return () => ipcRenderer.removeListener('senti:update-state', handler)
  },

  // Reminders and timers: stored and timed in main, so they outlive the window.
  reminderList: () => ipcRenderer.invoke('senti:reminder-list'),
  reminderAdd: (request: unknown) => ipcRenderer.invoke('senti:reminder-add', request),
  reminderCancel: (id: string) => ipcRenderer.invoke('senti:reminder-cancel', id),
  // Macros: stored by main, run step by step through the normal action layer.
  macroList: () => ipcRenderer.invoke('senti:macro-list'),
  macroSave: (macro: unknown) => ipcRenderer.invoke('senti:macro-save', macro),
  macroDelete: (id: string) => ipcRenderer.invoke('senti:macro-delete', id),
  macroApprove: (id: string, stepsHash: string) => ipcRenderer.invoke('senti:macro-approve', id, stepsHash),
  macroRecordRun: (id: string, run: unknown) => ipcRenderer.invoke('senti:macro-record-run', id, run),
  /** Type text into the focused window. Refused while Sentinel itself has the focus. */
  typeText: (text: string) => ipcRenderer.invoke('senti:type-text', text),
  /** Collect the ones that have fired since the last call — each is handed over once. */
  reminderTakeDue: () => ipcRenderer.invoke('senti:reminder-take-due'),
  onRemindersChanged: (cb: (pending: unknown) => void) => {
    const handler = (_e: unknown, pending: unknown) => cb(pending)
    ipcRenderer.on('senti:reminders-changed', handler)
    return () => ipcRenderer.removeListener('senti:reminders-changed', handler)
  },
  onTrayStopCapture: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('senti:tray-stop-capture', handler)
    return () => ipcRenderer.removeListener('senti:tray-stop-capture', handler)
  },
  onTrayReminderCancelled: (cb: (ok: boolean) => void) => {
    const handler = (_e: unknown, ok: unknown) => cb(ok === true)
    ipcRenderer.on('senti:tray-reminder-cancelled', handler)
    return () => ipcRenderer.removeListener('senti:tray-reminder-cancelled', handler)
  },
  onReminderDue: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('senti:reminder-due', handler)
    return () => ipcRenderer.removeListener('senti:reminder-due', handler)
  },
})
