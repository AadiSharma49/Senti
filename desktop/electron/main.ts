import {
  existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync,
  readdirSync, statSync, rmdirSync, renameSync,
} from 'fs'
import { statfs } from 'node:fs/promises'
import { execFile, execFileSync, spawn } from 'child_process'
import http from 'http'
import os from 'os'
import electron from 'electron'
import type { BrowserWindow as BrowserWindowType, Display, IpcMainInvokeEvent } from 'electron'
const { app, BrowserWindow, screen, ipcMain, globalShortcut, safeStorage, session, shell, Tray, Menu, nativeImage, powerSaveBlocker, desktopCapturer, clipboard, dialog, net, Notification, powerMonitor } = electron
import { randomBytes, randomUUID } from 'node:crypto'
import { CodeBridgeServer, type CodeBridgeResult } from './codeBridge'
import path from 'path'
import { fileURLToPath } from 'url'
import { FILE_ROOT_KEYS } from './pathSafety'
import { listRemoteFolder, readRemoteFile } from './remoteFiles'
import { readDocument } from './documentReader'
import { createWindowCloseController } from './windowClose'
import {
  FOCUS_WINDOW_PS,
  isSafeAppQuery,
  isSafeMainAction,
  parseFocusWindowOutput,
  parseWindowFocusTarget,
  resolveOpenFileTarget,
  resolveOpenFolderTarget,
  resolveRevealTarget,
  resolveSafeApp,
  type InstalledAppShortcut,
  type RootDirectoryMap,
} from './desktopActions'
import {
  normalizeApiMethod,
  normalizeServerOrigin,
  resolveConfiguredOrigin,
  resolveDeviceApiUrl,
  shouldClearTokenOnServerChange,
} from './apiGuard'
import { buildContentSecurityPolicy, installSessionCsp } from './csp'
import { installNavigationGuards } from './navigationGuard'
import { InputOrder, RemoteKeyboard, type InputEvent } from './remoteKeyboard'
import { drainInjector, INJECTOR_DRAINED } from './drainInjector'
import { ConfirmationInputGate } from './confirmationInputGate'
import { BATTERY_PS, VOLUME_LEVEL_PS, parseBatteryOutput, parseVolumeOutput } from './localReads'
import { AutoUpdater, launchUnattendedInstaller, type AuthenticodeResult } from './autoUpdater'
import { proactivePreferences } from './proactivePreferences'
import { conversationLogStore } from './conversationLog'
import { createBackupStore } from './backup'
import { LastFileStore } from './lastFile'
import { createQuickCommandHotkey } from './quickCommandHotkey'
import { createSettingsTransfer } from './settingsTransfer'
import { BACKUP_LIMITS } from '../../shared/backupTypes'
import { fetchWithDeadline, type TransportResult } from './apiTransport'
import { apiTimeoutFor } from '../../shared/connectivityTypes'
import { focusMonitor, probeForegroundWindow } from './focusMonitor'
import { isQuietHours, PROACTIVE_LOG_LIMIT } from '../../shared/proactiveTypes'
import { SCREENSHOTS_FOLDER_NAME } from '../../shared/screenshots'
import type { ClipboardSnapshot } from '../../shared/clipboardTypes'
import { ReminderScheduler } from './reminders'
import { describeMoment, reminderAlert, reminderLabel, type DueReminder, type Reminder } from '../../shared/reminderTypes'
import { MacroStore } from './macros'
import { planTypeText, typeTextUnavailable, type TypeTextError } from './textTyping'
import {
  createInitialUpdateSnapshot,
  DEFAULT_UPDATE_FEED_URL,
  type UpdateSnapshot,
} from '../../shared/updateTypes'

// ESM compatibility: Define __dirname and __filename
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const DEV_SERVER_URL = 'http://localhost:5173'

let mainWindow: BrowserWindowType | null = null
// In the packaged app we serve the built files over local HTTP (see
// startStaticServer) so the renderer behaves EXACTLY like dev. Set once ready.
let prodBaseUrl = ''

// (Senti used to be a lock screen that blanked every other monitor. That whole
// mechanism is gone — it is an assistant now, and it never takes your screens.)

// --- Local static server (packaged app) ------------------------------
//
// The renderer loads on-device ML models from "/models/...". Over file://
// that path resolves to the DRIVE ROOT and the models are never found —
// which is why voice worked in dev (served on http://localhost) but failed
// the moment the app was installed. Serving the built "dist" folder over
// http://localhost fixes it: /models, wasm fetches, workers — all behave like
// dev. Bound to 127.0.0.1 only, so nothing off-machine can reach it.
const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream', '.bin': 'application/octet-stream',
  '.data': 'application/octet-stream', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.txt': 'text/plain', '.map': 'application/json',
}

// A FIXED port, so the origin — and therefore localStorage — is STABLE across
// launches. Critical flags (device token, setup-completed, configured server,
// selected monitor) also live in userData files owned by main so a port fallback
// never loses account or onboarding state.
const STATIC_PORT_BASE = 47615

function firstExisting(paths: string[]): string | null {
  for (const p of paths) {
    try {
      if (p && existsSync(p)) return p
    } catch {
      // Keep trying fallbacks.
    }
  }
  return null
}

function powershellPath(): string | null {
  if (process.platform !== 'win32') return null
  const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const system32 = path.join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const sysnative = path.join(windir, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return firstExisting([system32, sysnative, 'powershell.exe'])
}

function startStaticServer(root: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        let urlPath = decodeURIComponent((req.url || '/').split('?')[0])
        if (urlPath === '/' || urlPath === '') urlPath = '/index.html'
        // Prevent path traversal; keep everything under root.
        const safe = path.normalize(urlPath).replace(/^([/\\])+/, '')
        const filePath = path.join(root, safe)
        if (!filePath.startsWith(root) || !existsSync(filePath)) {
          res.writeHead(404); res.end('Not found'); return
        }
        const body = readFileSync(filePath)
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': currentContentSecurityPolicy(),
        })
        res.end(body)
      } catch {
        res.writeHead(500); res.end('Error')
      }
    })

    let port = STATIC_PORT_BASE
    let attempts = 0
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && attempts < 12) {
        attempts++
        port++
        setTimeout(() => server.listen(port, '127.0.0.1'), 40)
      } else {
        reject(err)
      }
    })
    server.on('listening', () => resolve(`http://127.0.0.1:${port}`))
    server.listen(port, '127.0.0.1')
  })
}

// --- Device token vault ---------------------------------------------
//
// The device token is a bearer credential for this machine's account. It used
// to live in localStorage, where any script in the renderer — or anyone who
// opened DevTools — could read it straight out.
//
// Now it lives ONLY in the main process: encrypted at rest with the OS keystore
// (DPAPI on Windows) and never handed back to the renderer. The renderer can
// set it, clear it, and ask whether one exists — but it cannot read it. All
// backend calls are made from here, with the token attached in main.

const tokenFile = () => path.join(app.getPath('userData'), 'device.token')

function saveToken(token: string): boolean {
  try {
    mkdirSync(path.dirname(tokenFile()), { recursive: true })
    // safeStorage is unavailable on a bare Linux without a keyring; refuse to
    // silently write a credential in the clear.
    if (!safeStorage.isEncryptionAvailable()) return false
    writeFileSync(tokenFile(), safeStorage.encryptString(token))
    return true
  } catch {
    return false
  }
}

function loadToken(): string | null {
  try {
    if (!existsSync(tokenFile())) return null
    if (!safeStorage.isEncryptionAvailable()) return null
    return safeStorage.decryptString(readFileSync(tokenFile()))
  } catch {
    return null
  }
}

function clearToken(): void {
  try {
    if (existsSync(tokenFile())) unlinkSync(tokenFile())
  } catch {
    // ignore
  }
}

// --- VS Code pairing (main-only) -------------------------------------
const bridgeKeyFile = () => path.join(app.getPath('userData'), 'code-bridge.key')
const bridgeDisabled = 'VS Code bridge disabled. Pair it in Settings to connect.'
const keyDialogTitle = 'Sentinel — VS Code pairing key'
let bridgeNote = bridgeDisabled
let bridgeKey: string | null = null
let bridge: CodeBridgeServer | null = null
let bridgeClosing: Promise<void> | null = null
let pairing: AbortController | null = null
const bridgeError = (text: string): CodeBridgeResult => ({ ok: false, text })
const bridgeStatus = () => bridge?.status() ?? bridgeNote

function secureBridgeStorage(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
}

function stopBridge(): Promise<void> | null {
  if (bridge) {
    const closing = bridge.stop().finally(() => { if (bridgeClosing === closing) bridgeClosing = null })
    bridgeClosing = closing
    bridge = null
  }
  return bridgeClosing
}

async function startBridge(secret: string): Promise<void> {
  const server = new CodeBridgeServer({ secret })
  bridge = server
  try { await server.start() } catch {
    if (bridge !== server) return
    bridgeNote = 'Paired, but Sentinel could not listen on 127.0.0.1:9876. Free the port and restart Sentinel.'
    await stopBridge()
  }
}

async function restoreBridge(): Promise<void> {
  if (quitting || !existsSync(bridgeKeyFile())) return
  try {
    if (!secureBridgeStorage()) throw new Error()
    const secret = safeStorage.decryptString(readFileSync(bridgeKeyFile()))
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error()
    bridgeKey = secret
    await startBridge(secret)
  } catch {
    bridgeNote = 'Could not unlock the VS Code pairing key. Unlock OS secure storage or pair again.'
  }
}

function trustedBridgeCaller(e: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  try {
    return !quitting && e.sender === mainWindow?.webContents && e.senderFrame === e.sender.mainFrame &&
      new URL(e.senderFrame.url).origin === (VITE_DEV_SERVER_URL ? DEV_SERVER_URL : prodBaseUrl)
  } catch { return false }
}

function sharingScreen(): boolean {
  return awakeHolders.has('screenShare') || awakeHolders.has('remoteControl')
}

async function pairBridge(e: IpcMainInvokeEvent): Promise<CodeBridgeResult> {
  if (!trustedBridgeCaller(e) || !mainWindow) return bridgeError('Pairing is available only in Sentinel Settings.')
  if (pairing || bridgeClosing) return bridgeError('Another VS Code pairing change is in progress.')
  if (sharingScreen()) return bridgeError('Stop screen sharing, screen context and remote control before pairing.')
  const owner = mainWindow
  const controller = pairing = new AbortController()
  const signal = controller.signal
  try {
    if (!secureBridgeStorage()) return bridgeError('Pairing requires an unlocked OS keyring. Nothing was changed.')
    const existing = existsSync(bridgeKeyFile())
    const consent = await dialog.showMessageBox(owner, {
      type: 'question', title: 'Pair Sentinel with VS Code', signal, noLink: true,
      message: existing ? 'Replace the existing VS Code pairing key?' : 'Enable a local connection to VS Code?',
      detail: 'The next dialog displays a private key. Stop all screen recording and sharing first. Type the key into the Sentinel extension in VS Code; clipboard managers can retain or sync copied keys.',
      buttons: ['Cancel', existing ? 'Show replacement key' : 'Show pairing key'], defaultId: 0, cancelId: 0,
    })
    if (signal.aborted || consent.response !== 1 || sharingScreen()) return bridgeError('Pairing cancelled.')
    const secret = randomBytes(32).toString('hex')
    const answer = await dialog.showMessageBox(owner, {
      type: 'info', title: keyDialogTitle, signal, noLink: true,
      message: 'In VS Code run “Sentinel: Pair Workspace Bridge” and type this key.', detail: secret,
      buttons: ['Cancel', existing ? 'Replace key and enable' : 'Enable bridge'], defaultId: 0, cancelId: 0,
    })
    if (answer.response !== 1 || signal.aborted || !trustedBridgeCaller(e) || sharingScreen()) return bridgeError('Pairing cancelled.')
    // Replace atomically, only after native confirmation. The old pairing survives cancellation or a vault write failure.
    const file = bridgeKeyFile()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file + '.tmp', safeStorage.encryptString(secret), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    bridgeKey = secret
    await stopBridge()
    if (signal.aborted || quitting) return bridgeError('Pairing was interrupted.')
    await startBridge(secret)
    if (signal.aborted || quitting) return bridgeError('Pairing was interrupted.')
    return { ok: !!bridge, text: bridgeStatus() }
  } catch {
    return bridgeError('Could not complete VS Code pairing. Check OS secure storage and try again.')
  } finally { pairing = null }
}

async function disableBridge(): Promise<CodeBridgeResult> {
  pairing?.abort()
  const stopped = stopBridge()
  try {
    for (const file of [bridgeKeyFile(), bridgeKeyFile() + '.tmp']) {
      if (existsSync(file)) unlinkSync(file)
    }
    bridgeKey = null
    bridgeNote = bridgeDisabled
    await stopped
    return { ok: true, text: bridgeDisabled }
  } catch {
    bridgeNote = 'Bridge stopped, but could not remove the stored pairing key. Retry Disable before restarting Senti.'
    return bridgeError(bridgeNote)
  }
}

// --- Setup-completion flag (file, NOT localStorage) ------------------
//
// "Setup done" used to live only in localStorage, which is scoped to the
// renderer ORIGIN. The packaged app serves itself over http://127.0.0.1:<port>;
// if that port ever changes between launches, the origin changes and
// localStorage is empty — so the app forgets setup and shows the first-run
// wizard AGAIN. A plain file in userData is origin-independent, so the flag
// survives no matter what port the local server ends up on.
/**
 * Which physical monitor to share/control, when there's more than one.
 * Defaults to the primary display. Persisted so the choice survives a
 * restart — screen sharing starts instantly, with no picker to click
 * through, same philosophy as the display-media handler below.
 */
const screenSourceFile = () => path.join(app.getPath('userData'), 'screen-source.json')

function readPreferredDisplayId(): string | null {
  try {
    if (!existsSync(screenSourceFile())) return null
    const v = JSON.parse(readFileSync(screenSourceFile(), 'utf8'))?.displayId
    return typeof v === 'string' && v ? v : null
  } catch {
    return null
  }
}

function writePreferredDisplayId(displayId: string | null): void {
  try {
    mkdirSync(path.dirname(screenSourceFile()), { recursive: true })
    writeFileSync(screenSourceFile(), JSON.stringify({ displayId }))
  } catch {
    // ignore
  }
}

let preferredDisplayId: string | null = readPreferredDisplayId()

/** The display currently chosen for screen share/control, or the primary if unset/stale. */
function selectedDisplay(): Display {
  if (preferredDisplayId) {
    const found = screen.getAllDisplays().find((d) => String(d.id) === preferredDisplayId)
    if (found) return found
  }
  return screen.getPrimaryDisplay()
}

/**
 * The bounding box of ALL monitors combined, in the same coordinate space
 * Electron reports display bounds in. This is what MOUSEEVENTF_VIRTUALDESK
 * normalizes 0..65535 against — so input lands correctly on whichever
 * monitor is selected, not just the primary one.
 */
function virtualDesktopBounds(): { x: number; y: number; width: number; height: number } {
  const displays = screen.getAllDisplays()
  const minX = Math.min(...displays.map((d) => d.bounds.x))
  const minY = Math.min(...displays.map((d) => d.bounds.y))
  const maxX = Math.max(...displays.map((d) => d.bounds.x + d.bounds.width))
  const maxY = Math.max(...displays.map((d) => d.bounds.y + d.bounds.height))
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

const setupFlagFile = () => path.join(app.getPath('userData'), 'setup.json')

/** The last file opened in its application, for the "open last file" quick command. */
const lastOpenedFile = new LastFileStore({ file: () => path.join(app.getPath('userData'), 'last-file.json') })

function readSetupFlag(): boolean {
  try {
    if (!existsSync(setupFlagFile())) return false
    return JSON.parse(readFileSync(setupFlagFile(), 'utf8'))?.setupCompleted === true
  } catch {
    return false
  }
}

function writeSetupFlag(done: boolean): void {
  try {
    mkdirSync(path.dirname(setupFlagFile()), { recursive: true })
    writeFileSync(setupFlagFile(), JSON.stringify({ setupCompleted: !!done }))
  } catch {
    // ignore
  }
}

// --- Configured backend server (main-process owned) -------------------
//
// Stored in userData rather than renderer localStorage for two reasons:
//  1. Packaged builds serve over an ephemeral localhost port, so localStorage
//     changes origin if the port changes.
//  2. Main attaches the device bearer token — it must pin outbound requests to
//     the server configured here, never an arbitrary `baseUrl` passed per call.

const serverConfigFile = () => path.join(app.getPath('userData'), 'server.json')

function readServerOverride(): string | null {
  try {
    if (!existsSync(serverConfigFile())) return null
    const raw = JSON.parse(readFileSync(serverConfigFile(), 'utf8'))?.url
    return normalizeServerOrigin(raw)
  } catch {
    return null
  }
}

function writeServerOverride(url: string | null): void {
  try {
    if (!url) {
      if (existsSync(serverConfigFile())) unlinkSync(serverConfigFile())
      return
    }
    mkdirSync(path.dirname(serverConfigFile()), { recursive: true })
    writeFileSync(serverConfigFile(), JSON.stringify({ url }))
  } catch {
    // ignore
  }
}

function configuredServerOrigin(): string {
  return resolveConfiguredOrigin(readServerOverride(), process.env.VITE_SENTI_API_URL)
}

function currentContentSecurityPolicy(): string {
  return buildContentSecurityPolicy({
    apiOrigin: configuredServerOrigin(),
    devServerUrls: VITE_DEV_SERVER_URL ? [DEV_SERVER_URL, VITE_DEV_SERVER_URL] : undefined,
  })
}

// --- Senti's memory ---------------------------------------------------
//
// The facts Senti keeps about you, so it stops asking twice and can act on
// what it already knows: "my main drive is D", "I hate auto-start apps", your
// name. Plain text in a local file — no API, no cloud, no embeddings service.
// The model decides what is worth keeping (the `remember` tool) and the file
// is read back into every conversation as context. Yours to see, search, edit,
// and wipe in the Control Center — with the date each fact was learned on.
export interface Memory {
  id: string
  text: string
  createdAt: number
  /** How it got here: added on request, or worked out from the activity journal. */
  source?: 'manual' | 'learned'
}

const proactivePrefs = proactivePreferences(() => path.join(app.getPath('userData'), 'proactive.json'))

/**
 * Focus Mode holds automatic actions while a fullscreen app, call or presentation
 * is in the foreground, or during sustained active use of an IDE or terminal.
 */
const focus = focusMonitor({
  probe: (signal) => {
    const now = Date.now()
    const msToNextMinute = 60_000 - (now % 60_000)
    if (msToNextMinute <= 5_000) {
      const policy = proactivePrefs.read().policy
      if (policy && isQuietHours(policy.quietHours, new Date(now + msToNextMinute))) {
        signal = AbortSignal.any([signal, AbortSignal.timeout(msToNextMinute)])
      }
    }
    return probeForegroundWindow(powershellPath, undefined, signal)
  },
  idleSeconds: () => powerMonitor.getSystemIdleTime(),
  displays: () => screen.getAllDisplays().map((d) => ({ x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height })),
  // Quiet hours are temporary; opting out stops focus monitoring.
  wanted: () => proactivePrefs.allowsProactiveAction() || (proactivePrefs.read().policy?.enabled ? 'quiet' : false),
  onChange: (state) => tellRenderer('senti:focus-state', state),
})

function saveProactivePolicy(policy: unknown) {
  // The next monitor tick retries if this refresh fails.
  const result = proactivePrefs.savePolicy(policy)
  void focus.refresh().catch(() => {})
  return result
}

/** The one gate for every automatic action in main: opted in, not quiet hours, and not in focus mode. */
function proactiveAllowed(): boolean {
  return proactivePrefs.allowsProactiveAction() && focus.current().reason === null && !focus.current().pending
}

const MEMORY_CAP = BACKUP_LIMITS.memories
const memoryFile = () => path.join(app.getPath('userData'), 'memories.json')

function loadMemories(mode: 'best-effort' | 'strict' = 'best-effort'): Memory[] {
  try {
    const parsed = JSON.parse(readFileSync(memoryFile(), 'utf8'))
    if (mode === 'best-effort') return Array.isArray(parsed) ? parsed.filter((m) => m && typeof m.text === 'string') : []
    // Learning and Undo must not replace unreadable data or delete an ambiguous id.
    if (!Array.isArray(parsed)) throw new Error('Invalid memories file')
    const ids = new Set<string>()
    for (const m of parsed) {
      if (!m || typeof m.text !== 'string' || typeof m.id !== 'string' || !m.id ||
          ids.has(m.id) || !Number.isFinite(m.createdAt)) throw new Error('Invalid memory entry')
      ids.add(m.id)
    }
    return parsed
  } catch (err) {
    if (mode === 'strict' && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return []
  }
}

function saveMemories(list: Memory[]): void {
  const file = memoryFile()
  const tmp = file + '.tmp'
  mkdirSync(path.dirname(file), { recursive: true })
  try {
    writeFileSync(tmp, JSON.stringify(list))
    renameSync(tmp, file)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
    throw err
  }
}

// --- Activity journal -------------------------------------------------
//
// How Senti comes to know you without being told: a rolling, AGGREGATED
// record of which apps you use, when, and for how long. "VS Code, 4.2 hours,
// mostly evenings" — not a transcript of your day.
//
// Aggregation is the privacy design, not a shortcut. Storing every window
// title with a timestamp would be a surveillance log of everything you opened,
// which is exactly what this must never be. Buckets are per app, per day, per
// rough time-of-day, and old days are dropped entirely.
//
// This file never leaves the machine. Only the short summary Senti reflects on
// (see `remember`) is ever sent anywhere.
export interface ActivityBucket {
  /** YYYY-MM-DD */
  day: string
  process: string
  /** morning | afternoon | evening | night */
  part: string
  minutes: number
  /** A few representative titles, for flavour — capped hard. */
  samples: string[]
}

const JOURNAL_DAYS = 21
const MAX_SAMPLES = 3
const journalFile = () => path.join(app.getPath('userData'), 'activity.json')

function loadJournal(): ActivityBucket[] {
  try {
    if (!existsSync(journalFile())) return []
    const parsed = JSON.parse(readFileSync(journalFile(), 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveJournal(list: ActivityBucket[]): void {
  try {
    mkdirSync(path.dirname(journalFile()), { recursive: true })
    writeFileSync(journalFile(), JSON.stringify(list))
  } catch {
    // ignore
  }
}

function partOfDay(d: Date): string {
  const h = d.getHours()
  if (h < 6) return 'night'
  if (h < 12) return 'morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}

/** Fold one observation into the aggregate, and prune anything old. */
function recordActivity(processRaw: unknown, titleRaw: unknown, minutesRaw: unknown): ActivityBucket[] {
  const process = String(processRaw ?? '').slice(0, 60).toLowerCase()
  const title = String(titleRaw ?? '').slice(0, 120)
  const minutes = Math.max(0, Math.min(120, Number(minutesRaw) || 0))
  if (!process || !minutes) return loadJournal()

  const now = new Date()
  const day = now.toISOString().slice(0, 10)
  const part = partOfDay(now)

  const cutoff = new Date(now.getTime() - JOURNAL_DAYS * 86_400_000).toISOString().slice(0, 10)
  const list = loadJournal().filter((b) => b.day >= cutoff)

  let bucket = list.find((b) => b.day === day && b.process === process && b.part === part)
  if (!bucket) {
    bucket = { day, process, part, minutes: 0, samples: [] }
    list.push(bucket)
  }
  bucket.minutes = Math.round((bucket.minutes + minutes) * 10) / 10
  if (title && !bucket.samples.includes(title) && bucket.samples.length < MAX_SAMPLES) {
    bucket.samples.push(title)
  }

  if (!proactiveAllowed()) return []
  saveJournal(list)
  return list
}

/** Check and save synchronously so only the inserting caller gets an id for Undo. */
function addMemory(textRaw: unknown, source: 'manual' | 'learned'): { list: Memory[]; added: Memory | null } {
  const text = String(textRaw ?? '').trim().slice(0, 300)
  const list = loadMemories(source === 'learned' ? 'strict' : 'best-effort')
  if (source === 'learned' && list.length >= MEMORY_CAP) return { list, added: null }
  const norm = text.toLowerCase().replace(/\s+/g, ' ')
  if (!text || list.some((m) => m.text.toLowerCase().replace(/\s+/g, ' ') === norm)) return { list, added: null }
  const added = { id: randomUUID(), text, createdAt: Date.now(), source }
  const trimmed = [...list, added].slice(-MEMORY_CAP)
  if (source === 'learned') {
    if (!proactiveAllowed()) return { list, added: null }
    const previous = proactivePrefs.read().entries ?? []
    const receipt = { id: randomUUID(), memoryId: added.id, at: added.createdAt, text,
      reason: 'Learned from patterns in your activity journal.' }
    // Publish Undo first. Even if the renderer or main process exits before the reply,
    // the fact can never become visible on disk without its matching receipt.
    if (!proactivePrefs.saveLog([receipt, ...previous].slice(0, PROACTIVE_LOG_LIMIT))) return { list, added: null }
    try {
      // Saving the receipt can take us across the start of quiet hours.
      if (!proactiveAllowed()) {
        proactivePrefs.saveLog(previous)
        return { list, added: null }
      }
      saveMemories(trimmed)
    } catch (err) {
      // Memory replacement is atomic. Restore even a row evicted from a full history.
      if (!proactivePrefs.saveLog(previous)) throw new Error('Could not restore history after the memory write failed')
      throw err
    }
  } else {
    saveMemories(trimmed)
  }
  return { list: trimmed, added }
}

// --- System awareness -------------------------------------------------
//
// This is what a cloud chatbot fundamentally cannot do: look at THIS machine.
// We collect a small, factual snapshot (memory, disk, top processes, startup
// items) so the assistant can answer "why is my PC slow?" with real numbers
// instead of generic advice.
//
// Read-only, and deliberately narrow: no file contents, no screen, no browsing
// history. Just the vitals you'd see in Task Manager.

interface SystemSnapshot {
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
}

let sysCache: { at: number; data: SystemSnapshot } | null = null
const SYS_CACHE_MS = 20_000

function basicSystem(): SystemSnapshot {
  const totalGB = os.totalmem() / 1024 ** 3
  const freeGB = os.freemem() / 1024 ** 3
  const usedGB = totalGB - freeGB
  return {
    os: `${os.type()} ${os.release()}`,
    cpu: os.cpus()[0]?.model?.trim() ?? 'unknown',
    cores: os.cpus().length,
    ramTotalGB: +totalGB.toFixed(1),
    ramUsedGB: +usedGB.toFixed(1),
    ramUsedPct: Math.round((usedGB / totalGB) * 100),
    uptimeHours: +(os.uptime() / 3600).toFixed(1),
  }
}

/** One PowerShell round-trip for the Windows-specific detail. */
function windowsDetail(): Promise<Partial<SystemSnapshot>> {
  const psExe = powershellPath()
  if (!psExe) return Promise.resolve({})
  const script = `
$ErrorActionPreference='SilentlyContinue'
$d = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" |
     ForEach-Object { [pscustomobject]@{ drive=$_.DeviceID; totalGB=[math]::Round($_.Size/1GB,1); freeGB=[math]::Round($_.FreeSpace/1GB,1) } }
$p = Get-Process | Sort-Object WorkingSet -Descending | Select-Object -First 6 |
     ForEach-Object { [pscustomobject]@{ name=$_.ProcessName; memMB=[math]::Round($_.WorkingSet/1MB) } }
$s = (Get-CimInstance Win32_StartupCommand | Measure-Object).Count
[pscustomobject]@{ disks=@($d); topProcesses=@($p); startupApps=$s } | ConvertTo-Json -Compress -Depth 4
`
  return new Promise((resolve) => {
    execFile(
      psExe,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 512 },
      (err, stdout) => {
        if (err || !stdout) return resolve({})
        try {
          const parsed = JSON.parse(stdout)
          const disks = (parsed.disks || []).map((d: any) => ({
            drive: d.drive,
            totalGB: d.totalGB,
            freeGB: d.freeGB,
            usedPct: d.totalGB ? Math.round(((d.totalGB - d.freeGB) / d.totalGB) * 100) : 0,
          }))
          resolve({
            disks,
            topProcesses: parsed.topProcesses || [],
            startupApps: typeof parsed.startupApps === 'number' ? parsed.startupApps : undefined,
          })
        } catch {
          resolve({})
        }
      }
    )
  })
}

// --- OS actions -------------------------------------------------------
//
// Explicit safe-action allowlist (`desktopActions.ts`): the model and remote
// command queue only ever supply friendly names or paths inside the six
// allowlisted user folders. Model output never reaches `cmd /c`, `shell: true`,
// or interpolated PowerShell code, and every filesystem target is verified
// lexically and via `realpathSync` containment.

let installedCache: InstalledAppShortcut[] | null = null
let installedScannedAt = 0

/** The Start Menu folders where Windows keeps every installed app's shortcut. */
function startMenuDirs(): string[] {
  const dirs: string[] = []
  if (process.env.ProgramData)
    dirs.push(path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  if (process.env.APPDATA)
    dirs.push(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  return dirs
}

/** Every .lnk in the Start Menu = an installed shortcut candidate for allowlisted apps. Cached for 5 minutes. */
function scanInstalledApps(): InstalledAppShortcut[] {
  const now = Date.now()
  if (installedCache && now - installedScannedAt < 5 * 60_000) return installedCache
  const found: InstalledAppShortcut[] = []
  const started = now
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || Date.now() - started > 4000) return
    let entries: import('fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else if (e.isFile() && e.name.toLowerCase().endsWith('.lnk')) found.push({ name: e.name.slice(0, -4), path: full })
    }
  }
  for (const d of startMenuDirs()) walk(d, 0)
  installedCache = found
  installedScannedAt = now
  return found
}

/** Resolve candidate paths for an allowlisted Windows executable without invoking a shell. */
function resolveExecutablePath(exeName: string): string {
  if (process.platform !== 'win32') return exeName
  const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const localAppData = process.env.LOCALAPPDATA || ''
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'

  const candidates = [
    path.join(windir, 'System32', exeName),
    path.join(windir, exeName),
    path.join(programFiles, 'Google', 'Chrome', 'Application', exeName),
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', exeName),
    path.join(programFiles, 'Mozilla Firefox', exeName),
    path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', exeName),
    path.join(programFiles, 'VideoLAN', 'VLC', exeName),
    localAppData ? path.join(localAppData, 'Programs', 'Microsoft VS Code', exeName) : '',
    programFiles ? path.join(programFiles, 'Microsoft VS Code', exeName) : '',
  ].filter(Boolean)

  return firstExisting(candidates) ?? exeName
}

/** Spawn an allowlisted binary directly (`shell: false`), never via `cmd /c`. */
function spawnDetachedBinary(exeName: string, args: string[] = []): Promise<boolean> {
  const binary = resolveExecutablePath(exeName)
  return new Promise((resolve) => {
    try {
      const child = spawn(binary, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        shell: false,
      })
      let settled = false
      child.once('error', () => {
        if (!settled) {
          settled = true
          resolve(false)
        }
      })
      child.once('spawn', () => {
        child.unref()
        if (!settled) {
          settled = true
          resolve(true)
        }
      })
    } catch {
      resolve(false)
    }
  })
}

/**
 * Bring an already-running window to the foreground by friendly app name or
 * window title. Queries pass exclusively through environment variables
 * (`SENTI_FOCUS_QUERY`, `SENTI_FOCUS_PROCS`), never interpolated into script text.
 */
function focusWindow(targetRaw: unknown): Promise<{ ok: boolean; label?: string; error?: string }> {
  if (!isSafeMainAction('focus_window')) return Promise.resolve({ ok: false, error: 'denied' })
  const checked = parseWindowFocusTarget(targetRaw)
  if (!checked.ok) return Promise.resolve({ ok: false, error: checked.error })

  const psExe = powershellPath()
  if (!psExe) return Promise.resolve({ ok: false, error: 'failed' })

  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', FOCUS_WINDOW_PS],
        {
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            SENTI_FOCUS_QUERY: checked.query,
            SENTI_FOCUS_PROCS: checked.processHints.join(','),
          },
        },
        (err, stdout) => {
          if (err && !stdout) return resolve({ ok: false, error: 'failed' })
          resolve(parseFocusWindowOutput(String(stdout ?? '')))
        }
      )
    } catch {
      resolve({ ok: false, error: 'failed' })
    }
  })
}

async function openApp(nameRaw: unknown): Promise<{ ok: boolean; label?: string; focused?: boolean; error?: string }> {
  if (!isSafeMainAction('open_app')) return { ok: false, error: 'denied' }
  const resolution = resolveSafeApp(nameRaw, scanInstalledApps(), startMenuDirs())

  if (resolution.status === 'denied') {
    return { ok: false, error: 'denied' }
  }
  if (resolution.status === 'unknown') {
    return { ok: false, error: 'unknown' }
  }

  const hit = resolution.target
  try {
    if (hit.kind === 'url') {
      if (!hit.target.startsWith('https://') && !hit.target.startsWith('ms-settings:')) {
        return { ok: false, error: 'denied' }
      }
      await shell.openExternal(hit.target)
      return { ok: true, label: hit.label }
    }

    // Already running? Bring it to the foreground instead of launching a second copy.
    const focused = await focusWindow({ name: hit.label })
    if (focused.ok) {
      return { ok: true, label: hit.label, focused: true }
    }

    // Prefer a verified Start Menu `.lnk` shortcut for allowlisted apps not on PATH.
    if (resolution.shortcut) {
      const openErr = await shell.openPath(resolution.shortcut.path)
      if (!openErr) return { ok: true, label: hit.label }
    }

    const launched = await spawnDetachedBinary(hit.target)
    return launched ? { ok: true, label: hit.label } : { ok: false, error: 'launch-failed' }
  } catch {
    return { ok: false, error: 'launch-failed' }
  }
}

// --- Files & folders --------------------------------------------------
//
// Strictly scoped to the six allowlisted user folders (`desktop`, `documents`,
// `downloads`, `pictures`, `videos`, `music`) via `desktopActions.ts`.
// Arbitrary paths, traversal sequences, symlinks escaping a root, and
// executable/script extensions on `open_file` are refused.

function allowedUserRoots(): RootDirectoryMap {
  const roots: RootDirectoryMap = {}
  for (const key of FILE_ROOT_KEYS) {
    try {
      const dir = app.getPath(key)
      if (dir) roots[key] = dir
    } catch {
      // unavailable on this platform — omit
    }
  }
  return roots
}

async function openFolder(inputRaw: unknown): Promise<{ ok: boolean; label?: string; error?: string }> {
  if (!isSafeMainAction('open_folder')) return { ok: false, error: 'denied' }
  const resolved = resolveOpenFolderTarget(inputRaw, allowedUserRoots())
  if (!resolved.ok) return { ok: false, error: resolved.error }
  try {
    const openErr = await shell.openPath(resolved.fullPath)
    if (openErr) return { ok: false, error: 'launch-failed' }
    return { ok: true, label: resolved.label }
  } catch {
    return { ok: false, error: 'launch-failed' }
  }
}

/**
 * Open a file (or folder) inside the six allowlisted user directories in its
 * default OS application, blocking traversal, symlinks escaping a root, and
 * executable/script file extensions.
 */
async function openFile(inputRaw: unknown): Promise<{ ok: boolean; label?: string; count?: number; error?: string }> {
  if (!isSafeMainAction('open_file')) return { ok: false, error: 'denied' }
  const roots = allowedUserRoots()
  const resolved = resolveOpenFileTarget(inputRaw, roots)
  if (!resolved.ok) {
    return resolved.error === 'not-found'
      ? { ok: false, error: 'not-found', count: 0 }
      : { ok: false, error: resolved.error }
  }

  try {
    const openErr = await shell.openPath(resolved.fullPath)
    if (openErr) return { ok: false, error: 'launch-failed' }
    // Now, and only now, it is the file the user last opened.
    lastOpenedFile.remember(resolved.fullPath, resolved.root, roots)
    return { ok: true, label: resolved.label, count: resolved.count }
  } catch {
    return { ok: false, error: 'launch-failed' }
  }
}

/**
 * Reveal and highlight a file or folder in File Explorer (`shell.showItemInFolder`),
 * strictly inside the six allowlisted user directories.
 */
function revealInExplorer(inputRaw: unknown): { ok: boolean; label?: string; error?: string } {
  if (!isSafeMainAction('reveal_in_explorer')) return { ok: false, error: 'denied' }
  const resolved = resolveRevealTarget(inputRaw, allowedUserRoots())
  if (!resolved.ok) return { ok: false, error: resolved.error }

  try {
    shell.showItemInFolder(resolved.fullPath)
    return { ok: true, label: resolved.label }
  } catch {
    return { ok: false, error: 'launch-failed' }
  }
}

// --- Cleanup ----------------------------------------------------------
//
// The other half of system awareness: Senti already tells you the disk is full
// and what's eating it — this lets it actually fix that. Only temp directories,
// the same thing Windows Disk Cleanup targets.
//
// Safety: every path is checked to be inside a directory whose name contains
// "temp" before a single file is touched, symlinks are never followed, and any
// file in use is skipped rather than forced.

const MAX_CLEAN_MS = 20_000

function cleanTempDirs(): { freedMB: number; files: number } {
  const targets = [os.tmpdir(), path.join(process.env.SystemRoot || 'C:\\Windows', 'Temp')]
  const started = Date.now()
  let freedBytes = 0
  let files = 0

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || Date.now() - started > MAX_CLEAN_MS) return
    // Hard guard: never delete outside a temp directory.
    if (!/temp/i.test(dir)) return

    let entries: import('fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (Date.now() - started > MAX_CLEAN_MS) return
      const full = path.join(dir, entry.name)
      try {
        if (entry.isSymbolicLink()) continue // never follow links out of temp
        if (entry.isDirectory()) {
          walk(full, depth + 1)
          try {
            rmdirSync(full) // only succeeds once it's empty
          } catch {
            // still has locked contents — fine
          }
        } else if (entry.isFile()) {
          const size = statSync(full).size
          unlinkSync(full)
          freedBytes += size
          files++
        }
      } catch {
        // In use or protected — skip it. Never force.
      }
    }
  }

  for (const t of targets) walk(t, 0)
  return { freedMB: Math.round(freedBytes / 1024 / 1024), files }
}

/**
 * Empty the Windows Recycle Bin — for real, on all drives.
 *
 * It counts what's in there first (via the Shell namespace) so Senti can tell
 * you exactly what it removed — "42 items, 1.3 GB" — instead of a vague "done".
 * Clear-RecycleBin runs with -Force so it never stops on a confirmation prompt.
 * Unlike the temp sweep this is genuinely destructive: these are files you
 * already chose to delete, but it is gated behind the Cleanup permission all
 * the same, and it only ever empties the bin — it can touch nothing else.
 */
function emptyRecycleBin(): { freedMB: number; files: number } {
  const psExe = powershellPath()
  if (!psExe) return { freedMB: 0, files: 0 }
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    '$sh = New-Object -ComObject Shell.Application',
    '$bin = $sh.NameSpace(10)', // 0xA = ssfBITBUCKET
    '$count = 0; $bytes = 0',
    'foreach ($i in @($bin.Items())) {',
    '  $count++',
    "  $s = $i.ExtendedProperty('Size'); if (-not $s) { $s = $i.Size }",
    '  if ($s) { $bytes += [int64]$s }',
    '}',
    'Clear-RecycleBin -Force -ErrorAction SilentlyContinue',
    "Write-Output ('{0} {1}' -f $count, $bytes)",
  ].join('; ')

  try {
    const out = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 30_000,
      windowsHide: true,
      encoding: 'utf8',
    })
    const line = (out || '').trim().split(/\r?\n/).pop() || ''
    const [files, bytes] = line.split(/\s+/).map((n) => parseInt(n, 10))
    return {
      files: Number.isFinite(files) ? files : 0,
      freedMB: Number.isFinite(bytes) ? Math.round(bytes / 1024 / 1024) : 0,
    }
  } catch {
    return { freedMB: 0, files: 0 }
  }
}

// --- What you're doing right now --------------------------------------
//
// The foreground window's title and process — "Marvel's Spider-Man",
// "main.ts - Senti - Visual Studio Code", "Some Video - YouTube - Chrome".
//
// This is deliberately the TITLE BAR and nothing else. Senti does not read
// your screen: it can tell you're in VS Code, or which video is playing,
// because Windows already puts that in the title. Reading screen CONTENT
// would be a different thing entirely — that's surveillance, and it isn't
// built. Everything here stays on the machine and is never uploaded raw.
const ACTIVE_WINDOW_PS = `
$ErrorActionPreference='SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class SentinelWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
}
"@
$h = [SentinelWin]::GetForegroundWindow()
$sb = New-Object Text.StringBuilder 512
[void][SentinelWin]::GetWindowText($h, $sb, 512)
$pid2 = 0
[void][SentinelWin]::GetWindowThreadProcessId($h, [ref]$pid2)
$proc = (Get-Process -Id $pid2).ProcessName
[Console]::Out.Write((ConvertTo-Json @{ title = $sb.ToString(); process = $proc } -Compress))
`

function activeWindow(): Promise<{ title: string; process: string } | null> {
  const psExe = powershellPath()
  if (!psExe) return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', ACTIVE_WINDOW_PS],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) return resolve(null)
          try {
            const parsed = JSON.parse(stdout.trim())
            const title = String(parsed.title || '').slice(0, 200)
            const proc = String(parsed.process || '').slice(0, 60)
            resolve(title || proc ? { title, process: proc } : null)
          } catch {
            resolve(null)
          }
        }
      )
    } catch {
      resolve(null)
    }
  })
}

// --- Remote input injection -------------------------------------------
//
// Driving this machine from another one: real mouse moves, clicks, scrolls and
// keystrokes delivered to Windows itself.
//
// Done through ONE long-lived PowerShell process reading commands on stdin.
// Two reasons: spawning a process per event would add ~200ms to every mouse
// move (unusable), and the alternative — a native input module — needs a
// per-Electron-version rebuild that breaks on upgrade. This needs neither.
//
// Positions arrive NORMALIZED (0..1) against whichever monitor is selected
// (toVirtualDesktop01() has already remapped them onto the full virtual
// desktop by the time they reach here) and go out as MOUSEEVENTF_ABSOLUTE |
// MOUSEEVENTF_VIRTUALDESK, whose 0..65535 space spans every monitor, not
// just the primary one. Without VIRTUALDESK, Windows maps 0..65535 to the
// primary display ONLY — so a non-primary monitor could be seen but never
// actually clicked.
const INPUT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SentinelIn {
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int d, IntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte sc, uint f, IntPtr e);
  // Unicode text taps do not synthesize (and then accidentally release) a
  // Shift/Ctrl/Alt that belongs to a physically held remote chord. INPUT's
  // union must also fit MOUSEINPUT, including pointer alignment on Win64.
  [StructLayout(LayoutKind.Sequential)] struct Keyboard { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Payload { [FieldOffset(0)] public Mouse mouse; [FieldOffset(0)] public Keyboard key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Payload payload; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, Input[] inputs, int size);
  public static void TypeText(string text) {
    foreach (char ch in text) {
      Keyboard k = new Keyboard();
      if (ch == '\\n') k.vk = 13;
      else { k.scan = ch; k.flags = 4; }
      Input press = new Input(); press.type = 1; press.payload.key = k;
      Input release = press; release.payload.key.flags |= 2;
      SendInput(2, new Input[] { press, release }, Marshal.SizeOf(typeof(Input)));
    }
  }
}
"@
$MOVE=0x0001; $ABS=0x8000; $VDESK=0x4000; $LD=0x0002; $LU=0x0004; $RD=0x0008; $RU=0x0010
$MD=0x0020; $MU=0x0040; $WHEEL=0x0800; $HWHEEL=0x01000; $KEYUP=0x0002

$held = New-Object 'System.Collections.Generic.HashSet[byte]'
function Key-Down([byte]$vk) {
  [void]$held.Add($vk)
  [SentinelIn]::keybd_event($vk,0,0,[IntPtr]::Zero)
}
function Key-Up([byte]$vk) {
  [SentinelIn]::keybd_event($vk,0,0x0002,[IntPtr]::Zero)
  [void]$held.Remove($vk)
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Trim().Split(' ')
  switch ($p[0]) {
    'M' {
      $x = [int]([double]$p[1] * 65535); $y = [int]([double]$p[2] * 65535)
      [SentinelIn]::mouse_event($MOVE -bor $ABS -bor $VDESK, $x, $y, 0, [IntPtr]::Zero)
    }
    'R' {
      [SentinelIn]::mouse_event($MOVE, [int]$p[1], [int]$p[2], 0, [IntPtr]::Zero)
    }
    'C' {
      if ([double]$p[2] -ge 0) {
        $x = [int]([double]$p[2] * 65535); $y = [int]([double]$p[3] * 65535)
        [SentinelIn]::mouse_event($MOVE -bor $ABS -bor $VDESK, $x, $y, 0, [IntPtr]::Zero)
      }
      $down = $LD; $up = $LU
      if ($p[1] -eq 'right') { $down = $RD; $up = $RU }
      elseif ($p[1] -eq 'middle') { $down = $MD; $up = $MU }
      $times = 1
      if ($p.Length -gt 4 -and $p[4] -eq '2') { $times = 2 }
      for ($i = 0; $i -lt $times; $i++) {
        [SentinelIn]::mouse_event($down, 0, 0, 0, [IntPtr]::Zero)
        [SentinelIn]::mouse_event($up, 0, 0, 0, [IntPtr]::Zero)
      }
    }
    'S' { [SentinelIn]::mouse_event($WHEEL, 0, 0, [int]$p[1], [IntPtr]::Zero) }
    'H' { [SentinelIn]::mouse_event($HWHEEL, 0, 0, [int]$p[1], [IntPtr]::Zero) }
    'T' {
      $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1]))
      [SentinelIn]::TypeText($text)
    }
    'D' {
      $vk = [byte]([Convert]::ToInt32($p[1], 16))
      Key-Down $vk
    }
    'U' {
      $vk = [byte]([Convert]::ToInt32($p[1], 16))
      Key-Up $vk
    }
  }
}
# Parent crashed/closed stdin before a tidy reset: release only our keys.
foreach ($vk in @($held)) { [SentinelIn]::keybd_event($vk,0,2,[IntPtr]::Zero) }
exit ${INJECTOR_DRAINED}
`

let inputProc: import('child_process').ChildProcess | null = null
let inputDrain: Promise<boolean> | null = null
// After an unclean stop we cannot prove the child released every injected key.
let inputDrainFailed = false
let inputOrder = new InputOrder()
const keyboard = new RemoteKeyboard(writeInputLine)
const confirmationInputGate = new ConfirmationInputGate(() => stopInputProc(false))

/** Writes never start a process. A late repeat/reset can't resurrect a stopped injector. */
function writeInputLine(line: string): void {
  // Release existing keys while draining, but no repeats or new input.
  if (confirmationInputGate.blocked && !line.startsWith('U ')) return
  try { inputProc?.stdin?.write(line + '\n') } catch { /* pipe closed */ }
}

/** Start (or reuse) the injector. Returns false if PowerShell won't start. */
function ensureInputProc(): boolean {
  if (inputProc && !inputProc.killed) return true
  const psExe = powershellPath()
  if (!psExe) {
    console.error('[RemoteInput] PowerShell not found; remote control input disabled.')
    return false
  }
  try {
    const file = path.join(app.getPath('userData'), 'input.ps1')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, INPUT_SCRIPT, 'utf8')
    inputProc = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }
    )
    const child = inputProc
    // EPIPE is delivered asynchronously on the stream, not by write().
    child.stdin?.on('error', () => { /* close handles cleanup below */ })
    child.on('error', err => console.error('[RemoteInput] PowerShell injector failed:', err))
    child.once('close', (code, signal) => {
      if (inputProc !== child) return
      // A spawn error (no pid) cannot have produced any input.
      if (child.pid !== undefined && (code !== INJECTOR_DRAINED || signal !== null)) inputDrainFailed = true
      inputProc = null
      keyboard.reset() // cancel leases/repeats; never write to a replacement child
    })
    return true
  } catch {
    inputProc = null
    return false
  }
}

function stopInputProc(endSession = true): Promise<boolean> {
  if (endSession) inputOrder = new InputOrder() // preserve ordering through a prompt pause
  if (inputDrain) return inputDrain
  const child = inputProc
  if (!child) { keyboard.reset(); return Promise.resolve(!inputDrainFailed) }
  inputDrain = drainInjector(child, () => keyboard.reset()).then(drained => {
    if (!drained && child.pid !== undefined) inputDrainFailed = true
    return drained && !inputDrainFailed
  }).finally(() => {
    // Only the close handler clears inputProc. A timeout may not have killed it.
    inputDrain = null
  })
  return inputDrain
}

interface RemoteEvent extends InputEvent {
  x?: number
  y?: number
  b?: string
  d?: number
  text?: string
  k?: string
  mods?: string[]
}

const clamp01 = (n: unknown): number => Math.max(0, Math.min(1, Number(n) || 0))

/**
 * The viewer sends positions normalized 0..1 against the SHARED monitor
 * (whichever one selectedDisplay() currently is), since that's the only
 * geometry it can see. mouse_event's ABS+VIRTUALDESK coordinate space is
 * normalized against the FULL virtual desktop instead — so on a multi-
 * monitor machine, a position on a non-primary display has to be remapped
 * into that monitor's actual place within the virtual desktop first, or
 * every click/move still lands on the primary monitor regardless of which
 * one is being shared.
 */
function toVirtualDesktop01(nx: number, ny: number): { x: number; y: number } {
  const d = selectedDisplay()
  const v = virtualDesktopBounds()
  const px = d.bounds.x + nx * d.bounds.width
  const py = d.bounds.y + ny * d.bounds.height
  return {
    x: clamp01((px - v.x) / v.width),
    y: clamp01((py - v.y) / v.height),
  }
}

/** Translate one event into a line the injector understands. */
function inputLine(e: RemoteEvent): string | null {
  switch (e.t) {
    case 'move': {
      const p = toVirtualDesktop01(clamp01(e.x), clamp01(e.y))
      return `M ${p.x.toFixed(5)} ${p.y.toFixed(5)}`
    }
    case 'moverel': {
      // Deltas only. Clamped so a wild packet can't fling the cursor across
      // the desktop, which is the sort of thing that ruins a game.
      const dx = Math.max(-400, Math.min(400, Math.round(Number(e.x) || 0)))
      const dy = Math.max(-400, Math.min(400, Math.round(Number(e.y) || 0)))
      if (!dx && !dy) return null
      return `R ${dx} ${dy}`
    }
    case 'click': {
      const b = e.b === 'right' || e.b === 'middle' ? e.b : 'left'
      const times = e.d === 2 ? '2' : '1'
      // A negative x tells the host to click in place — see the script.
      if (typeof e.x !== 'number' || e.x < 0) return `C ${b} -1 -1 ${times}`
      const p = toVirtualDesktop01(clamp01(e.x), clamp01(e.y))
      return `C ${b} ${p.x.toFixed(5)} ${p.y.toFixed(5)} ${times}`
    }
    case 'scroll': {
      // Screen-pixel delta -> wheel notches, inverted to match Windows.
      // axis:'x' means horizontal scroll (trackpad swipe, Shift+scroll).
      const raw = Number(e.d) || 0
      const isHoriz = (e as any).axis === 'x'
      const notches = Math.max(-10, Math.min(10, Math.round(-raw / 100)))
      if (!notches) return null
      return isHoriz ? `H ${notches * 120}` : `S ${notches * 120}`
    }
    case 'type': {
      const text = String(e.text ?? '').slice(0, 500)
      if (!text) return null
      return `T ${Buffer.from(text, 'utf8').toString('base64')}`
    }
    default:
      return null
  }
}

function injectInput(events: unknown): boolean {
  if (quitting || pairing || confirmationInputGate.blocked || inputDrain || inputDrainFailed || !Array.isArray(events) || !events.length) return false
  for (const e of events) {
    if (!e || typeof e.t !== 'string' || !inputOrder.accept(e)) continue
    // Reconciliation is meaningful even before we start the child: the
    // first delivered batch may report a chord whose down was never seen.
    if (e.t === 'keyreset' || e.t === 'keysync' || e.t === 'keyup') { keyboard.handle(e); continue }
    if (!ensureInputProc() || !inputProc?.stdin?.writable) return false
    // Never buffer pointer/text separately from keys: a click between Ctrl
    // down and Ctrl up must stay between the two writes in the injector FIFO.
    if (!keyboard.handle(e)) {
      const line = inputLine(e)
      if (line) writeInputLine(line)
    }
  }
  return true
}

export function resetRemoteKeyState(): void { keyboard.reset() }

/**
 * Doing the cleanup ON SCREEN, the way you'd do it yourself.
 *
 * Deleting files through the filesystem API is faster and more reliable, and
 * that's still the fallback — but "I freed 55 MB" asks you to take it on
 * faith. Watching the folder open, everything highlight, and the files go is
 * a different kind of trust.
 *
 * The danger is obvious: Ctrl+A followed by Delete is catastrophic in the
 * wrong window. So the foreground window is re-checked immediately before
 * EVERY destructive keystroke, and anything unexpected aborts to the silent
 * path rather than pressing on hopefully.
 */
const CONFIRM_KEY_DELAY = 900

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Is Explorer in front, showing the folder we opened? */
async function explorerShowing(expectTitle: string): Promise<boolean> {
  const win = await activeWindow()
  if (!win) return false
  const proc = win.process.toLowerCase()
  if (proc !== 'explorer' && proc !== 'cabinetwclass') return false
  return win.title.toLowerCase().includes(expectTitle.toLowerCase())
}

/**
 * Open the temp folder and clear it out visibly. Returns false if the window
 * never appeared or focus drifted, so the caller can fall back.
 */
async function visibleCleanTemp(): Promise<boolean> {
  const dir = os.tmpdir()
  const folderName = path.basename(dir) // "Temp"

  try {
    void shell.openPath(dir)
  } catch {
    return false
  }

  // Wait for the window, but not forever — a machine under load can be slow.
  let ready = false
  for (let i = 0; i < 14; i++) {
    await sleep(400)
    if (await explorerShowing(folderName)) {
      ready = true
      break
    }
  }
  if (!ready) return false

  // Select everything. Harmless on its own, which is why it goes first.
  if (!injectInput([{ t: 'key', k: 'a', mods: ['ctrl'] }])) return false
  await sleep(700)

  // Re-check RIGHT before the destructive key. If anything stole focus in the
  // last second — a notification, another app — Shift+Delete would land
  // somewhere it must never land.
  if (!(await explorerShowing(folderName))) return false

  // Shift+Delete skips the Recycle Bin. For temp files that's the point:
  // moving junk to the bin frees no space at all.
  if (!injectInput([{ t: 'key', k: 'Delete', mods: ['shift'] }])) return false

  // Windows asks "permanently delete these items?" — answer it.
  await sleep(CONFIRM_KEY_DELAY)
  injectInput([{ t: 'key', k: 'Enter' }])

  // Files in use can't be deleted and Windows raises a skip dialog for each.
  // Enter dismisses those too, so give it a few nudges rather than leaving a
  // modal sitting on screen.
  for (let i = 0; i < 3; i++) {
    await sleep(1200)
    injectInput([{ t: 'key', k: 'Enter' }])
  }
  return true
}

/** Lock the workstation — the real Windows lock, not our window. */
function lockWorkstation(): boolean {
  try {
    spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

/**
 * Sleep / restart / shut down the machine — including from your phone.
 *
 * A short delay on restart/shutdown gives Senti a beat to speak the
 * confirmation first. Note: nothing here can turn the PC back ON — waking a
 * powered-off machine needs Wake-on-LAN set up in the BIOS/router, which
 * software alone can't do.
 */
function powerAction(modeRaw: unknown): boolean {
  const mode = String(modeRaw ?? '').toLowerCase().trim()
  try {
    if (mode === 'sleep') {
      // Suspend to RAM. (Hibernates instead if hibernation is enabled.)
      execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { windowsHide: true })
    } else if (mode === 'restart' || mode === 'reboot') {
      spawn('shutdown', ['/r', '/t', '4'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (mode === 'shutdown' || mode === 'shut down' || mode === 'off') {
      spawn('shutdown', ['/s', '/t', '4'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else {
      return false
    }
    return true
  } catch {
    return false
  }
}

/** Volume via media-key virtual codes: simple, no extra dependency. */
function changeVolume(direction: 'up' | 'down' | 'mute'): boolean {
  const psExe = powershellPath()
  if (!psExe) return false
  const key = direction === 'up' ? 175 : direction === 'down' ? 174 : 173
  const repeat = direction === 'mute' ? 1 : 5 // ~10% per step
  const ps = `$w = New-Object -ComObject WScript.Shell; 1..${repeat} | ForEach-Object { $w.SendKeys([char]${key}) }`
  try {
    execFile(psExe, ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 4000,
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

// --- Local fast-path reads ---------------------------------------------
//
// Time and date are pure renderer-side Date formatting. These two need the OS,
// and each is ONE short local script — no network, no model. They exist so a
// "what's my battery" turn can be answered on low-end hardware without paying
// for an LLM round-trip it never needed.

function readBattery(): Promise<{ percent: number; charging: boolean } | null> {
  const psExe = powershellPath()
  if (!psExe) return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', BATTERY_PS],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => resolve(err ? null : parseBatteryOutput(String(stdout ?? '')))
      )
    } catch {
      resolve(null)
    }
  })
}

function readVolumeLevel(): Promise<number | null> {
  const psExe = powershellPath()
  if (!psExe) return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', VOLUME_LEVEL_PS],
        { timeout: 8000, windowsHide: true },
        (err, stdout) => resolve(err ? null : parseVolumeOutput(String(stdout ?? '')))
      )
    } catch {
      resolve(null)
    }
  })
}

/** Close an app — query passed via environment variable, never interpolated into PowerShell. */
const CLOSE_APP_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$q = [string]$env:SENTI_CLOSE_QUERY
if (-not $q) { exit }
$hit = Get-Process | Where-Object {
  $_.MainWindowTitle -ne '' -and $_.ProcessName -and $_.ProcessName.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | Select-Object -First 1 -ExpandProperty ProcessName
if (-not $hit) {
  $hit = Get-Process | Where-Object {
    $_.ProcessName -and $_.ProcessName.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0
  } | Select-Object -First 1 -ExpandProperty ProcessName
}
if ($hit) { [Console]::Out.Write([string]$hit) }
`

const PROTECTED_PROCESSES = new Set([
  'csrss', 'lsass', 'wininit', 'winlogon', 'services', 'smss', 'svchost', 'dwm', 'system', 'idle',
])

async function closeApp(nameRaw: unknown): Promise<{ ok: boolean; label?: string; error?: string }> {
  if (!isSafeMainAction('close_app')) return { ok: false, error: 'denied' }
  if (!isSafeAppQuery(nameRaw)) return { ok: false, error: 'denied' }
  const query = nameRaw.toLowerCase().trim()
  if (!query) return { ok: false, error: 'unknown' }
  if (PROTECTED_PROCESSES.has(query.replace(/\.exe$/i, ''))) {
    return { ok: false, error: 'denied' }
  }

  const psExe = powershellPath()
  if (!psExe) return { ok: false, error: 'unknown' }

  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', CLOSE_APP_PS],
        {
          timeout: 5000,
          windowsHide: true,
          env: { ...process.env, SENTI_CLOSE_QUERY: query },
        },
        (err, stdout) => {
          const procBase = String(stdout ?? '').trim().replace(/[^A-Za-z0-9_.-]/g, '')
          if (err || !procBase) return resolve({ ok: false, error: 'unknown' })
          if (PROTECTED_PROCESSES.has(procBase.toLowerCase().replace(/\.exe$/i, ''))) {
            return resolve({ ok: false, error: 'denied' })
          }
          const procImg = procBase.toLowerCase().endsWith('.exe') ? procBase : `${procBase}.exe`
          try {
            const child = spawn('taskkill', ['/IM', procImg, '/F'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              shell: false,
            })
            child.once('error', () => {})
            child.unref()
            resolve({ ok: true, label: procBase.replace(/\.exe$/i, '') })
          } catch {
            resolve({ ok: false, error: 'failed' })
          }
        }
      )
    } catch {
      resolve({ ok: false, error: 'failed' })
    }
  })
}

const windowClose = createWindowCloseController({ powershellPath, ownPid: process.pid, protectedProcesses: PROTECTED_PROCESSES })

function showDesktop(): boolean {
  try {
    // The VK code for the Windows "Show Desktop" shortcut (Win+D).
    const psExe = powershellPath()
    if (!psExe) return false
    execFileSync(psExe, [
      '-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject Shell.Application).MinimizeAll()'
    ], { windowsHide: true, timeout: 4000 })
    return true
  } catch {
    return false
  }
}

async function systemSnapshot(): Promise<SystemSnapshot> {
  if (sysCache && Date.now() - sysCache.at < SYS_CACHE_MS) return sysCache.data
  const base = basicSystem()
  let extra: Partial<SystemSnapshot> = {}
  if (process.platform === 'win32') {
    try {
      extra = await windowsDetail()
    } catch {
      // Fall back to the os-module basics.
    }
  }
  const data = { ...base, ...extra }
  sysCache = { at: Date.now(), data }
  return data
}

/**
 * The ONLY path from Sentinel to its backend.
 *
 * Runs in Node, not a browser context — so these requests carry no Origin
 * header and are not subject to CORS. Outbound URLs are strictly pinned to
 * `configuredServerOrigin()` and `/api/device/*` before the bearer token is
 * loaded, so renderer code cannot redirect the token to an arbitrary host.
 *
 * Every call has a deadline (see apiTransport) and reports what happened on
 * the wire as `net`, so the renderer can tell "the server said no" from "there
 * is no server to ask" — and can never be left waiting on a dead connection.
 * A request refused here, before anything is sent, is `net: 'none'`: it is not
 * evidence about the network in either direction.
 */
async function apiRequest(opts: {
  baseUrl?: string
  path: string
  method?: string
  body?: unknown
  auth?: boolean
  proactive?: boolean
  timeoutMs?: number
}): Promise<TransportResult> {
  const { baseUrl, path: p, method = 'GET', body, auth = true } = opts

  const targetUrl = resolveDeviceApiUrl(configuredServerOrigin(), baseUrl, p)
  if (!targetUrl) {
    return { ok: false, status: 400, data: { error: 'Blocked request' }, net: 'none' }
  }

  const verb = normalizeApiMethod(method)
  if (!verb) {
    return { ok: false, status: 400, data: { error: 'Blocked request' }, net: 'none' }
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth) {
    const token = loadToken()
    if (!token) return { ok: false, status: 401, data: { error: 'This device is not linked' }, net: 'none' }
    headers.Authorization = `Bearer ${token}`
  }

  let payload: string | undefined
  try {
    if (opts.proactive && !proactiveAllowed()) {
      return { ok: false, status: 403, data: { error: 'Proactive activity is paused' }, net: 'none' }
    }
    payload = body === undefined ? undefined : JSON.stringify(body)
  } catch {
    return { ok: false, status: 400, data: { error: 'Bad request' }, net: 'none' }
  }

  return fetchWithDeadline(
    (url, init) => fetch(url, init),
    targetUrl,
    {
      method: verb,
      headers,
      body: payload,
      // The device API never redirects. Following one could forward the
      // bearer token to another host (Authorization stripping on cross-origin
      // redirects varies by fetch implementation), so a redirect fails shut.
      redirect: 'error',
    },
    apiTimeoutFor(p, opts.timeoutMs)
  )
}

// Tap-to-talk. Press this anywhere and Senti opens a conversation instantly —
// no wake word, like holding the button on a walkie-talkie. The surest way to
// start talking when a room is noisy or you'd rather not say the name.
const TALK_SHORTCUT = 'CommandOrControl+Shift+Space'
// Get back to the desktop without losing work; closing has its own target-bound approval flow.
const DESKTOP_SHORTCUT = 'CommandOrControl+Shift+Q'
// Quick commands from anywhere. "Ctrl+Shift+." is unbound in VS Code, the
// browsers and Office, so taking it globally takes nothing away from them.
const QUICK_COMMAND_SHORTCUT = 'CommandOrControl+Shift+Period'

/**
 * Registers the quick-command hotkey. Pressing it — or choosing "Quick
 * commands" from the tray — only tells the window; the palette, and every
 * check before an action runs, lives in the renderer.
 */
const quickCommandHotkey = createQuickCommandHotkey({
  accelerator: QUICK_COMMAND_SHORTCUT,
  register: (accelerator, onPressed) => globalShortcut.register(accelerator, onPressed),
  unregister: (accelerator) => globalShortcut.unregister(accelerator),
  onPressed: () => openQuickCommands(),
})

/** Tell the window to open the palette. Ignored there until first-run setup is complete. */
function openQuickCommands(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (windowMode === 'setup') return
  mainWindow.webContents.send('senti:quick-command')
}

function waitForVite(url: string, timeout = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tryConnect = () => {
      const req = http.get(url, res => {
        if (res.statusCode === 200) {
          resolve()
        } else {
          retry()
        }
      })
      req.on('error', retry)
    }
    const retry = () => {
      if (Date.now() - start > timeout) {
        reject(new Error(`Vite dev server not reachable at ${url}`))
      } else {
        setTimeout(tryConnect, 300)
      }
    }
    tryConnect()
  })
}

function createWindow(): void {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize

  const preloadPath = path.join(__dirname, 'preload.cjs')
  mainWindow = new BrowserWindow({
    width,
    height,
    fullscreen: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    thickFrame: false,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // CRITICAL: Windows throttles hidden/occluded windows to ~1fps, which
      // stalls the always-listening audio loop. Senti has to keep hearing you
      // while it sits quietly in the corner, so throttling stays OFF.
      backgroundThrottling: false,
      // Remote control plays the other machine's system audio. Chromium's
      // default policy blocks sound until the user clicks the page, which
      // would silently mute a session that looks like it's working.
      autoplayPolicy: 'no-user-gesture-required',
    },
  })

  mainWindow.setVisibleOnAllWorkspaces(true)
  mainWindow.setMenuBarVisibility(false)
  // Sit above the taskbar and every other app's always-on-top window.
  mainWindow.setAlwaysOnTop(true, 'screen-saver')

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(DEV_SERVER_URL).catch((err: Error) => {
      console.error('[Electron] Failed to load dev server:', err.message)
    })
  } else if (prodBaseUrl) {
    // Served over http://127.0.0.1 so /models and wasm resolve like dev.
    mainWindow.loadURL(prodBaseUrl).catch((err: Error) => {
      console.error('[Electron] Failed to load prod server:', err.message)
    })
  } else {
    console.error('[Electron] Static server not started; cannot load UI.')
  }

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.show()
    mainWindow?.focus()
    // DevTools grants full renderer control (a total bypass), so only
    // open it in development where the Vite dev server is running.
    if (VITE_DEV_SERVER_URL) {
      mainWindow?.webContents?.openDevTools?.()
    }
  })

  mainWindow.webContents.on('did-fail-load', (_event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
    console.error('[Electron] Renderer load failed:', { errorCode, errorDescription, validatedURL, isMainFrame })
  })

  mainWindow.webContents.on('console-message', (_event: any, level: number, message: string) => {
    const prefix = ['INFO', 'WARN', 'ERROR', 'DEBUG'][level] || 'LOG'
    console.log(`[Renderer:${prefix}] ${message}`)
  })

  const contents = mainWindow.webContents
  const inputOwner = contents.id
  const clearConfirmationInput = () => confirmationInputGate.releaseOwner(inputOwner)
  // Clear orphaned leases only when the prompt's document actually goes away.
  // Hiding the HUD, failed navigation, or ending remote control cannot release one.
  contents.on('did-navigate', clearConfirmationInput)
  contents.once('destroyed', clearConfirmationInput)
  contents.on('render-process-gone', (_event: any, details: any) => {
    clearConfirmationInput()
    console.error('[Electron] Renderer process gone:', details)
  })

  mainWindow.webContents.on('unresponsive', () => {
    console.error('[Electron] Renderer unresponsive')
  })

  // Senti is not a lock screen: it never steals focus back, never refuses to
  // minimise, and never forces itself fullscreen. Closing the window just
  // sends it to the tray — it keeps listening. Only Quit actually exits.
  mainWindow.on('close', (event: any) => {
    if (!quitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })
}

// (The old enforceFocus loop — which yanked focus back every 500ms and forced
// fullscreen — is gone. Senti no longer fights you for your own screen.)

// A second Senti would fight the first for focus and the lock state. Keep one.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) {
  app.quit()
} else {
  // Launching Senti again (double-click the icon) opens the control center,
  // since a single instance is already running in the tray.
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) openSettingsWindow()
  })
}

// Enforce Content-Security-Policy at the Electron session layer on every
// BrowserWindow (defaultSession and any future session/partition) via
// webRequest.onHeadersReceived — never relying on a strippable <meta> tag.
app.on('session-created', (sess) => {
  installSessionCsp(sess, currentContentSecurityPolicy)
})

// Lock every renderer to the app's own content: deny window.open() outright
// and block navigation away from the app origin (see navigationGuard.ts).
// Hooked on web-contents-created (like the session-created CSP above) so it
// covers the main window and any future webContents, not just the ones we
// create today. The app origin is the same one trustedBridgeCaller checks.
app.on('web-contents-created', (_event, contents) => {
  installNavigationGuards(
    contents,
    () => (VITE_DEV_SERVER_URL ? DEV_SERVER_URL : prodBaseUrl),
    (kind, url) => console.warn(
      kind === 'window-open'
        ? '[Electron] Blocked window.open:'
        : '[Electron] Blocked navigation away from app content:',
      url
    )
  )
})

app.whenReady().then(async () => {
  installSessionCsp(session.defaultSession, currentContentSecurityPolicy)

  if (VITE_DEV_SERVER_URL) {
    try {
      await waitForVite(DEV_SERVER_URL)
    } catch (e) {
      console.error('[Electron] Vite dev server failed to start:', e)
      app.quit()
      return
    }
  }

  // Grant the microphone. Without this, getUserMedia is DENIED in the packaged
  // app — voice unlock and the assistant fail silently, and the user is left
  // typing a PIN with no idea why. Senti is the whole app; the mic is core to
  // it, so we allow media outright rather than prompting.
  const isMedia = (p: string) => p === 'media' || p === 'microphone' || p === 'audioCapture'
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isMedia(permission))
  })
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => isMedia(permission))

  // Detect fullscreen apps, calls, presentations and deep work in an IDE or terminal.
  focus.start()

  // Screen share needs its own handler (getDisplayMedia, not getUserMedia) —
  // Electron requires this or the capture silently fails with no prompt at all
  // to fall back on. We hand back whichever monitor is selected (Settings →
  // "Monitor to share", defaults to primary) with no picker UI, since the
  // whole point is "start when I say so", not a dialog to click through.
  session.defaultSession.setDisplayMediaRequestHandler((_req, callback) => {
    if (pairing) return callback({})
    void desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then((sources) => {
      if (pairing) return callback({})
      const wantId = String(selectedDisplay().id)
      const match = sources.find((s) => (s as unknown as { display_id?: string }).display_id === wantId)
      const chosen = match || sources[0]
      callback(chosen ? { video: chosen } : {})
    })
  })

  // Packaged app: serve the built UI over local HTTP so the ML models load.
  if (!VITE_DEV_SERVER_URL) {
    try {
      prodBaseUrl = await startStaticServer(path.join(__dirname, '../dist'))
    } catch (e) {
      console.error('[Electron] Failed to start static server:', e)
      app.quit()
      return
    }
  }

  await restoreBridge()
  if (quitting) return
  createWindow()

  // Tray icon from the start — Senti is always listening in the background,
  // so the tray must always be present even when the window is fully hidden.
  buildTray()

  // Tap-to-talk from anywhere.
  try {
    globalShortcut.register(TALK_SHORTCUT, () => {
      mainWindow?.webContents.send('senti:talk')
    })
  } catch {
    // ignore if the accelerator is taken by another app
  }

  // Minimise all windows from anywhere without bypassing close-window consent.
  try {
    globalShortcut.register(DESKTOP_SHORTCUT, () => {
      showDesktop()
    })
  } catch {
    // ignore if the accelerator is taken by another app
  }

  // Quick commands from anywhere. On until the user switches it off in
  // Settings; if another program owns the combination it simply stays off.
  quickCommandHotkey.enable(true)

  // Start with Windows — but only for a real install. In development this
  // would register the Electron dev binary in the user's startup list.
  if (process.platform === 'win32' && app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: true, args: [] })
  }

  // Background auto-updater: checks on startup (after a short delay) and
  // periodically while running, downloads & verifies silently, and only prompts
  // once ready.
  initAutoUpdater()

  // Windows only shows a toast for an app it can name, and names it by this id
  // (the installer's shortcut carries the same one).
  if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID)
  // Timers are counted in elapsed time, which stands still while the PC
  // sleeps. Look at the real clock the moment it wakes rather than up to half
  // a minute later.
  powerMonitor.on('suspend', () => focus.stop())
  powerMonitor.on('resume', () => {
    focus.start()
    reminders.check()
  })
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  } else {
    mainWindow?.show()
    mainWindow?.focus()
  }
})

app.on('window-all-closed', () => {
  // Senti lives in the tray and keeps listening; it does not exit with its
  // window. Quitting happens from the tray menu (which sets `quitting`).
  if (quitting && process.platform !== 'darwin') {
    app.quit()
  }
})

let waitingForShutdown = false
let shutdownDrainFinished = false
app.on('before-quit', (event) => {
  quitting = true
  updater?.stop()
  // Pending reminders stay in their file and are picked up on the next launch.
  reminders.stop()
  pairing?.abort()
  const bridgeDrain = stopBridge()
  if (shutdownDrainFinished || (!bridgeDrain && !inputProc && !inputDrain)) return
  event.preventDefault()
  if (waitingForShutdown) return
  waitingForShutdown = true
  void Promise.all([bridgeDrain, stopInputProc()]).finally(() => {
    shutdownDrainFinished = true
    app.quit()
  })
})

app.on('before-quit', () => {
  mainWindow = null
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

// --- Device token + backend access (main-process only) ---------------
// Note there is deliberately NO "get token" handler. The renderer can prove a
// token exists and can replace or delete it, but it can never read its value.

ipcMain.handle('senti:token-set', (_e: unknown, token: unknown) => {
  if (typeof token !== 'string' || !token.trim()) return false
  return saveToken(token.trim())
})

ipcMain.handle('senti:token-clear', () => {
  clearToken()
  return true
})

ipcMain.handle('senti:token-present', () => !!loadToken())

// Setup flag: sendSync so the renderer can read it synchronously at boot,
// before deciding whether to show the wizard. Set via invoke on completion.
ipcMain.on('senti:get-setup', (e: { returnValue: unknown }) => {
  e.returnValue = readSetupFlag()
})
ipcMain.handle('senti:set-setup', (_e: unknown, done: unknown) => {
  writeSetupFlag(!!done)
  return true
})

// Configured server URL: read synchronously at boot; changing the server origin
// unlinks any stored device token before persisting so an existing token can
// never be redirected to a different host. An origin change also requires a
// NATIVE confirmation dialog owned by main: renderer code (compromised or not)
// cannot click it, so it cannot silently repoint this install at an attacker's
// server and harvest the next pairing token or the user's chat/screen data.
ipcMain.on('senti:get-api-base', (e: { returnValue: unknown }) => {
  e.returnValue = {
    baseUrl: configuredServerOrigin(),
    override: readServerOverride() ?? '',
  }
})

/** Ask the human, not the renderer, to approve pointing at a different server. */
async function confirmServerChange(nextOrigin: string): Promise<boolean> {
  const opts = {
    type: 'warning' as const,
    title: 'Sentinel — change server',
    message: 'Point Sentinel at a different server?',
    detail:
      `New server: ${nextOrigin}\n\n` +
      'Sentinel will send your device token, chat text, and screen data to this address. ' +
      'Any paired device will be unlinked and must be re-paired.\n\n' +
      'Only continue if you typed this address yourself just now.',
    buttons: ['Cancel', 'Change server'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, opts)
    : await dialog.showMessageBox(opts)
  return response === 1
}

ipcMain.handle('senti:set-api-base', async (_e: unknown, raw: unknown) => {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  const previous = configuredServerOrigin()

  if (!trimmed) {
    const next = resolveConfiguredOrigin(null, process.env.VITE_SENTI_API_URL)
    if (shouldClearTokenOnServerChange(previous, next) && !(await confirmServerChange(next))) {
      return { ok: false, baseUrl: previous, override: readServerOverride() ?? '', unlinked: false, error: 'Server change cancelled.' }
    }
    writeServerOverride(null)
    const unlinked = !!loadToken() && shouldClearTokenOnServerChange(previous, next)
    if (unlinked) clearToken()
    return { ok: true, baseUrl: next, override: '', unlinked }
  }

  const normalized = normalizeServerOrigin(trimmed)
  if (!normalized) {
    return {
      ok: false,
      baseUrl: previous,
      override: readServerOverride() ?? '',
      unlinked: false,
      error: 'Enter a valid server URL such as https://your-sentinel.vercel.app or http://localhost:3000.',
    }
  }

  if (shouldClearTokenOnServerChange(previous, normalized) && !(await confirmServerChange(normalized))) {
    return { ok: false, baseUrl: previous, override: readServerOverride() ?? '', unlinked: false, error: 'Server change cancelled.' }
  }

  const unlinked = !!loadToken() && shouldClearTokenOnServerChange(previous, normalized)
  if (unlinked) clearToken()
  writeServerOverride(normalized)
  return { ok: true, baseUrl: normalized, override: normalized, unlinked }
})

// Real machine vitals, so the assistant can answer about THIS computer.
ipcMain.handle('senti:system-info', (_e, proactive) =>
  proactive === true && !proactiveAllowed() ? null : systemSnapshot()
)

// The background heartbeat only needs RAM and free space. Avoid the full
// system snapshot here: on Windows it enumerates processes and startup apps.
ipcMain.handle('senti:status-vitals', async () => {
  const ramUsedPct = Math.round((1 - os.freemem() / os.totalmem()) * 100)
  const root = path.parse(os.homedir()).root
  try {
    const { bavail, bsize } = await statfs(root)
    // Never send a UNC server/share name if the user's home is on a network drive.
    const drive = process.platform === 'win32' ? (/^[A-Z]:/i.exec(root)?.[0] ?? 'Disk') : '/'
    return { ramUsedPct, disk: { drive, freeGB: +(bavail * bsize / 1024 ** 3).toFixed(1) } }
  } catch { return { ramUsedPct } }
})

ipcMain.handle('senti:code-bridge-pair', pairBridge)
ipcMain.handle('senti:code-bridge-disable', e => trustedBridgeCaller(e) ? disableBridge() : bridgeError('Not available outside Sentinel.'))
ipcMain.handle('senti:code-bridge-status', e => trustedBridgeCaller(e) ? bridgeStatus() : 'Not available outside Sentinel.')
ipcMain.handle('senti:code-bridge-request', async (e, command, args) => {
  if (!trustedBridgeCaller(e)) return bridgeError('Not available outside Sentinel.')
  if (!bridge) return bridgeError(bridgeStatus())
  const result = await bridge.request(command, args)
  // A misbehaving client must not use a result to hand its key to renderer code.
  return bridgeKey && result.text.includes(bridgeKey) ? bridgeError('VS Code returned private pairing data.') : result
})

// The OS clipboard, for cross-device sync. Text only — files and images stay
// on the machine they were copied on.
ipcMain.handle('senti:clipboard-read', () => {
  try {
    // Windows can copy the ENTIRE native message box on Ctrl+C. Don't sync
    // clipboard text during pairing, or forward a copied dialog/key afterwards.
    if (pairing) return ''
    const text = clipboard.readText()
    return text.includes(keyDialogTitle) || (bridgeKey && text.includes(bridgeKey)) ? '' : text
  } catch {
    return ''
  }
})

// What KIND of thing is on the clipboard, read once for a request that names
// the clipboard (or what was just copied) and never otherwise. An image or a
// file comes back as its kind alone — never as bytes or a path the renderer
// would have to guess at — so the reply can be "I can't read that yet".
ipcMain.handle('senti:clipboard-inspect', (): ClipboardSnapshot => {
  try {
    if (pairing) return { kind: 'unavailable' }
    const formats = clipboard.availableFormats().map((format) => format.toLowerCase())
    if (formats.some((format) => format.startsWith('image/'))) return { kind: 'image' }
    // A file copied in Explorer: the path it carries is a file, not text.
    const isFile =
      formats.some((format) => format.includes('uri-list') || format.includes('filename')) ||
      clipboard.readBuffer('FileNameW').length > 0 ||
      clipboard.readBuffer('FileName').length > 0
    if (isFile) return { kind: 'file' }

    const text = clipboard.readText()
    // Same guard as the sync reader: never hand back a copied pairing key.
    if (text.includes(keyDialogTitle) || (bridgeKey && text.includes(bridgeKey))) return { kind: 'unavailable' }
    if (text) return { kind: 'text', text }
    return formats.length ? { kind: 'other' } : { kind: 'empty' }
  } catch {
    return { kind: 'unavailable' }
  }
})
ipcMain.handle('senti:clipboard-write', (_e: unknown, text: unknown) => {
  try {
    if (typeof text === 'string' && text) clipboard.writeText(text)
    return true
  } catch {
    return false
  }
})

// --- Screenshots ------------------------------------------------------
//
// Single-frame screen capture for explicit `take_screenshot` and `look_at_screen`
// voice requests. (Continuous background screen context, when explicitly opted
// into in Settings, uses the renderer display stream and shows the red capture
// indicator for the entire duration.)

/** Grab the primary screen once. Returns a PNG data URL, or null. */
async function captureScreen(maxWidth = 1600): Promise<string | null> {
  if (pairing) return null
  try {
    const displays = screen.getPrimaryDisplay()
    const { width, height } = displays.size
    const scale = Math.min(1, maxWidth / width)
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
    })
    const shot = sources[0]?.thumbnail
    if (pairing || !shot || shot.isEmpty()) return null
    return shot.toDataURL()
  } catch {
    return null
  }
}

/** The one folder every screenshot you ask for is kept in, inside Pictures. */
const SCREENSHOTS_FOLDER = SCREENSHOTS_FOLDER_NAME
/** Where it lives on this machine — shown in Settings and used for every save. */
export function screenshotsDir(): string {
  return path.join(app.getPath('pictures'), SCREENSHOTS_FOLDER)
}

/**
 * `screenshot-2026-12-09T14-03-07-123.png`: sortable by name, and unique to
 * the millisecond so two asks in quick succession never overwrite each other.
 */
export function screenshotFileName(at: Date = new Date()): string {
  return `screenshot-${at.toISOString().replace(/[:.]/g, '-').slice(0, 23)}.png`
}

/** Save a screenshot to Pictures\Sentinel Screenshots and return where it went. */
async function saveScreenshot(): Promise<{ ok: boolean; path?: string }> {
  // Full resolution for a saved file — downscaling is for the vision model,
  // where the image is about to be described, not kept.
  const dataUrl = await captureScreen(4096)
  if (!dataUrl) return { ok: false }
  try {
    const dir = screenshotsDir()
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, screenshotFileName())
    writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'))
    return { ok: true, path: file }
  } catch {
    return { ok: false }
  }
}

/** Open the screenshots folder in Explorer, creating it first if it isn't there yet. */
async function openScreenshotsFolder(): Promise<boolean> {
  try {
    const dir = screenshotsDir()
    mkdirSync(dir, { recursive: true })
    return (await shell.openPath(dir)) === ''
  } catch {
    return false
  }
}

// Screen sources for the live remote view. Returns the primary screen's source
// id, which the renderer feeds to getUserMedia to capture the desktop without a
// picker dialog. No frame ever touches main — the renderer captures and uploads.
// Save a screenshot; and grab one for the vision model to describe.
ipcMain.handle('senti:screenshot-save', () => saveScreenshot())
ipcMain.handle('senti:screenshot-grab', () => captureScreen(1600))
// From the Control Center — a direct click, like the screen-share button.
ipcMain.handle('senti:open-screenshots-folder', () => openScreenshotsFolder())

ipcMain.handle('senti:screen-sources', async () => {
  if (pairing) return []
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
    const currentId = String(selectedDisplay().id)
    return sources.map((s) => {
      const displayId = (s as unknown as { display_id?: string }).display_id || ''
      return { id: s.id, name: s.name, displayId, selected: !!displayId && displayId === currentId }
    })
  } catch {
    return []
  }
})

/** Switch which monitor gets shared/controlled. Takes effect on the next session. */
ipcMain.handle('senti:set-screen-source', (_e, displayId: unknown) => {
  if (typeof displayId !== 'string' || !displayId) return false
  const exists = screen.getAllDisplays().some((d) => String(d.id) === displayId)
  if (!exists) return false
  preferredDisplayId = displayId
  writePreferredDisplayId(displayId)
  return true
})

ipcMain.on('senti:read-proactive-data', e => { e.returnValue = proactivePrefs.read() })
ipcMain.on('senti:save-proactive-policy', (e, policy: unknown) => { e.returnValue = saveProactivePolicy(policy) })
ipcMain.on('senti:save-proactive-log', (e, entries: unknown) => { e.returnValue = proactivePrefs.saveLog(entries) })

// Senti's memory — read into every conversation, written by the `remember`
// tool, and yours to inspect or wipe.
ipcMain.handle('senti:memory-list', () => loadMemories())
ipcMain.handle('senti:memory-add', (_e: unknown, text: unknown) => addMemory(text, 'manual').list)
ipcMain.on('senti:memory-add-learned', (e, text: unknown) => {
  try { e.returnValue = { ok: true, added: addMemory(text, 'learned').added } }
  catch { e.returnValue = { ok: false } }
})
ipcMain.handle('senti:memory-forget', (_e: unknown, id: unknown) => {
  const memories = loadMemories('strict')
  const list = memories.filter((m) => m.id !== String(id))
  if (list.length !== memories.length) saveMemories(list)
  return list
})
ipcMain.handle('senti:memory-clear', () => {
  saveMemories([])
  return []
})

// The searchable conversation log — a local history that is never read back
// into a conversation. Main owns the file; the renderer only hands over turns.
const conversationLog = conversationLogStore(path.join(app.getPath('userData'), 'conversations.json'))
ipcMain.handle('senti:conversation-list', () => conversationLog.list())
ipcMain.handle('senti:conversation-append', (_e: unknown, turns: unknown) => conversationLog.append(turns))
ipcMain.handle('senti:conversation-clear', () => conversationLog.clear())
// Editing a fact from the audit view. Strict read, same as forgetting: a file
// we cannot fully parse is never rewritten. An unknown id or empty text leaves
// the file untouched rather than inventing or dropping anything, and the entry
// keeps its original `createdAt` — that is when the fact was learned.
ipcMain.handle('senti:memory-update', (_e: unknown, id: unknown, text: unknown) => {
  const memories = loadMemories('strict')
  const key = String(id)
  const trimmed = String(text ?? '').trim().slice(0, 300)
  if (!trimmed) return memories
  const index = memories.findIndex((m) => m.id === key)
  if (index === -1) return memories
  const updated = memories.map((m, i) => (i === index ? { ...m, text: trimmed } : m))
  saveMemories(updated)
  return updated
})

// The activity journal Senti learns your habits from. Local, aggregated.
ipcMain.on('senti:activity-record', (event, p: unknown, t: unknown, m: unknown) => {
  try { event.returnValue = recordActivity(p, t, m) }
  catch { event.returnValue = [] }
})
ipcMain.handle('senti:activity-list', () => loadJournal())
ipcMain.handle('senti:activity-clear', () => {
  saveJournal([])
  return []
})

// --- Keep-awake ------------------------------------------------------
//
// If you're monitoring a long task from your phone and the PC sleeps, Senti
// goes dark and you lose the thread; same story while your screen is being
// shared. Multiple INDEPENDENT callers can want this at once (status
// reporting, screen share), so it's ref-counted by caller id rather than a
// single on/off — one finishing must never turn off another's lock. Released
// the moment nobody needs it any more, so we don't drain the battery.
let awakeBlockerId: number | null = null
const awakeHolders = new Set<string>()
ipcMain.handle('senti:keep-awake', (_e: unknown, on: unknown, holder: unknown) => {
  try {
    const key = typeof holder === 'string' && holder ? holder : 'default'
    if (on) awakeHolders.add(key)
    else awakeHolders.delete(key)

    if (awakeHolders.size > 0 && awakeBlockerId === null) {
      awakeBlockerId = powerSaveBlocker.start('prevent-display-sleep')
    } else if (awakeHolders.size === 0 && awakeBlockerId !== null) {
      powerSaveBlocker.stop(awakeBlockerId)
      awakeBlockerId = null
    }
    return awakeBlockerId !== null
  } catch {
    return false
  }
})

// OS actions. Each is whitelisted or scoped in main; the renderer (and the
// model behind it) can only ask, never dictate a command.
ipcMain.handle('senti:open-app', (_e: unknown, name: unknown) => openApp(name))
ipcMain.handle('senti:focus-window', (_e: unknown, target: unknown) => focusWindow(target))
ipcMain.handle('senti:close-app', (_e: unknown, name: unknown) => closeApp(name))
ipcMain.handle('senti:prepare-close-current-app', async e => {
  const caller = e.senderFrame
  if (!caller || !trustedBridgeCaller(e)) return null
  const target = await windowClose.prepare(caller)
  return trustedBridgeCaller(e) && e.senderFrame === caller ? target : null
})
ipcMain.handle('senti:close-current-app', (e, token: unknown) => {
  const caller = e.senderFrame
  if (!caller || !trustedBridgeCaller(e)) return { ok: false, label: '', error: 'denied' }
  return windowClose.close(caller, token)
})
ipcMain.handle('senti:show-desktop', () => showDesktop())
ipcMain.handle('senti:clean-temp', () => cleanTempDirs())
/**
 * Clean up where you can watch it. Falls back to the silent sweep when the
 * window never came up or focus drifted, then reports what was actually
 * freed either way — the visible pass can't count bytes, only the API can.
 */
ipcMain.handle('senti:clean-temp-visible', async () => {
  const shown = await visibleCleanTemp()
  // Run the API sweep regardless: it catches the locked/nested files Explorer
  // skipped, and it's the only thing that can report a real figure.
  const swept = cleanTempDirs()
  return { ...swept, shown }
})
ipcMain.handle('senti:empty-recycle-bin', () => emptyRecycleBin())
ipcMain.handle('senti:open-folder', (_e: unknown, target: unknown) => openFolder(target))
// Serving a folder listing / a file to your other devices.
ipcMain.handle('senti:serve-list', (_e: unknown, root: unknown, rel: unknown) =>
  JSON.stringify(listRemoteFolder(String(root ?? ''), String(rel ?? ''), allowedUserRoots()))
)
ipcMain.handle('senti:serve-read', (_e: unknown, root: unknown, rel: unknown) =>
  JSON.stringify(readRemoteFile(String(root ?? ''), String(rel ?? ''), allowedUserRoots()))
)
ipcMain.handle('senti:open-file', (_e: unknown, target: unknown) => openFile(target))
/** The last file opened in its application, for the "open last file" quick command. Refused reads as "none". */
ipcMain.handle('senti:last-opened-file', (e) => (trustedBridgeCaller(e) ? lastOpenedFile.current() : null))
/** Switch the quick-command hotkey on or off. False when the combination is taken by another program. */
ipcMain.handle('senti:quick-command-hotkey', (e, enable: unknown) =>
  trustedBridgeCaller(e) && typeof enable === 'boolean' ? quickCommandHotkey.enable(enable) : false,
)
// Reading ONE document the user asked about. The renderer has already asked
// them about this specific file; main resolves it inside the shared roots,
// parses it, and returns a single capped chunk — never the whole file.
ipcMain.handle('senti:document-read', (e, request: unknown) => {
  if (!trustedBridgeCaller(e)) return { ok: false, error: 'unreadable' }
  const asked = request && typeof request === 'object' ? (request as Record<string, unknown>) : {}
  return readDocument(
    { target: asked.target, droppedPath: asked.droppedPath, chunk: asked.chunk },
    allowedUserRoots(),
  )
})
// Choosing a document with the native picker. Main owns the dialog so the
// renderer never supplies an absolute path of its own accord.
ipcMain.handle('senti:document-pick', async (e) => {
  if (!trustedBridgeCaller(e) || !mainWindow) return { ok: false, canceled: true }
  try {
    const chosen = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a document for Sentinel to read',
      properties: ['openFile'],
      filters: [
        { name: 'Documents', extensions: ['pdf', 'docx', 'txt', 'md', 'markdown', 'log', 'csv', 'json', 'yaml', 'yml', 'xml', 'html', 'css'] },
        { name: 'Source files', extensions: ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'cs', 'sh', 'sql'] },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    const file = chosen.canceled ? null : chosen.filePaths?.[0]
    return file ? { ok: true, path: file } : { ok: false, canceled: true }
  } catch {
    return { ok: false, canceled: true }
  }
})
ipcMain.handle('senti:reveal-in-explorer', (_e: unknown, target: unknown) => revealInExplorer(target))
ipcMain.handle('senti:lock-workstation', () => lockWorkstation())
ipcMain.handle('senti:power', (_e: unknown, mode: unknown) => powerAction(mode))

// What you're focused on — so Senti can speak up about it. Title bar only.
ipcMain.handle('senti:active-window', (_e, proactive) =>
  proactive === true && !proactiveAllowed() ? null : activeWindow()
)

// Remote control: apply input from the machine driving this one.
ipcMain.handle('senti:remote-input', (_e: unknown, events: unknown) => injectInput(events))

function validConfirmationLease(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
}

ipcMain.handle('senti:action-confirmation-input-begin', (e, id: unknown) =>
  trustedBridgeCaller(e) && validConfirmationLease(id) && confirmationInputGate.acquire(e.sender.id, id)
)
ipcMain.on('senti:action-confirmation-input-held', (e, id: unknown) => {
  e.returnValue = trustedBridgeCaller(e) && validConfirmationLease(id) && confirmationInputGate.isHeld(e.sender.id, id)
})
ipcMain.handle('senti:action-confirmation-input-end', (e, id: unknown) => {
  if (trustedBridgeCaller(e) && validConfirmationLease(id)) confirmationInputGate.release(e.sender.id, id)
})

ipcMain.handle('senti:remote-input-stop', () => stopInputProc())
ipcMain.handle('senti:reset-remote-key-state', () => {
  resetRemoteKeyState()
  return true
})
ipcMain.handle('senti:volume', (_e: unknown, dir: unknown) => {
  const d = dir === 'up' || dir === 'down' || dir === 'mute' ? dir : null
  return d ? changeVolume(d) : false
})
// Local fast-path reads for the voice matcher — no model, no network.
ipcMain.handle('senti:battery', () => readBattery())
ipcMain.handle('senti:volume-level', () => readVolumeLevel())

ipcMain.handle('senti:api', (_e: unknown, req: unknown) => {
  const r = (req ?? {}) as { baseUrl?: string; path?: string; method?: string; body?: unknown; auth?: boolean; proactive?: boolean; timeoutMs?: unknown }
  if (typeof r.path !== 'string') {
    return { ok: false, status: 400, data: { error: 'Bad request' }, net: 'none' }
  }
  return apiRequest({
    baseUrl: r.baseUrl,
    path: r.path,
    method: typeof r.method === 'string' ? r.method : 'GET',
    body: r.body,
    auth: r.auth !== false,
    proactive: r.proactive === true,
    // Clamped in apiTimeoutFor: a caller may shorten the wait, never remove it.
    timeoutMs: typeof r.timeoutMs === 'number' ? r.timeoutMs : undefined,
  })
})

ipcMain.handle('senti:get-platform', () => process.platform)

ipcMain.handle('senti:device-info', () => ({
  hostname: os.hostname(),
  platform: process.platform,
}))

/**
 * A fingerprint of the PHYSICAL machine, not the app install — it must
 * survive a reinstall or a "reset this device" wipe, otherwise it's just
 * a second local token and does nothing to stop a machine from being
 * relinked to a different account. Windows keeps a stable MachineGuid in
 * the registry for exactly this kind of use; that's the primary source.
 *
 * Falls back to hostname+platform+arch if the registry read fails (e.g.
 * non-Windows dev machine) — weaker (an attacker could rename the host),
 * but still better than no check at all.
 */
let cachedHardwareId: string | null = null

function readWindowsMachineGuid(): string | null {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true }
    )
    const match = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

ipcMain.handle('senti:hardware-id', () => {
  if (!cachedHardwareId) {
    cachedHardwareId = readWindowsMachineGuid() || `${os.hostname()}:${os.platform()}:${os.arch()}`
  }
  return cachedHardwareId
})

// --- Window modes + tray ---------------------------------------------
//
// Senti has to keep running after you unlock, or it can't hear you. So the
// window is never destroyed — it becomes a small HUD that stays hidden until
// the wake word fires, and the app lives in the tray.

type WindowMode = 'setup' | 'hud' | 'panel'
let windowMode: WindowMode = 'setup'
let tray: InstanceType<typeof Tray> | null = null
let quitting = false

// Square, so the floating orb has room to breathe.
// Two footprints: a small always-visible orb tucked in the corner (so you can
// SEE Senti is alive and listening), and a larger centred one when you talk to
// it.
const HUD_BIG = 420
const HUD_SMALL = 132

/** Small: bottom-right corner. Big: centred, slightly high. */
function positionHud(big: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const { workArea } = screen.getPrimaryDisplay()
  if (big) {
    mainWindow.setBounds({
      x: Math.round(workArea.x + (workArea.width - HUD_BIG) / 2),
      y: Math.round(workArea.y + (workArea.height - HUD_BIG) / 2 - workArea.height * 0.06),
      width: HUD_BIG,
      height: HUD_BIG,
    })
  } else {
    mainWindow.setBounds({
      x: Math.round(workArea.x + workArea.width - HUD_SMALL - 18),
      y: Math.round(workArea.y + workArea.height - HUD_SMALL - 18),
      width: HUD_SMALL,
      height: HUD_SMALL,
    })
  }
}

function setWindowMode(mode: WindowMode): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  windowMode = mode

  if (mode === 'hud') {
    // The orb LIVES here: a small, click-through presence in the corner that's
    // always visible, so you know Senti is listening. It grows to the centre
    // when you speak to it (showHud).
    mainWindow.setFullScreen(false)
    mainWindow.setResizable(false)
    mainWindow.setSkipTaskbar(true)
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    // Clicks pass straight through to whatever you're working in.
    mainWindow.setIgnoreMouseEvents(true, { forward: true })
    positionHud(false)
    mainWindow.showInactive()
  } else if (mode === 'setup') {
    mainWindow.setIgnoreMouseEvents(false)
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setFullScreen(false)
    mainWindow.setResizable(true)
    mainWindow.setSkipTaskbar(false)
    mainWindow.setSize(980, 760)
    mainWindow.center()
    mainWindow.show()
  } else if (mode === 'panel') {
    // The control center (Settings), reachable from the tray/orb once signed in.
    mainWindow.setIgnoreMouseEvents(false)
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setFullScreen(false)
    mainWindow.setResizable(false)
    mainWindow.setSkipTaskbar(false)
    mainWindow.setSize(760, 840)
    mainWindow.center()
    mainWindow.show()
    mainWindow.focus()
  } else {
    // Sign-in: a normal window you can move, minimise or Alt+Tab away from.
    mainWindow.setIgnoreMouseEvents(false)
    mainWindow.setFullScreen(false)
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setResizable(false)
    mainWindow.setSkipTaskbar(false)
    mainWindow.setSize(680, 780)
    mainWindow.center()
    mainWindow.show()
    mainWindow.focus()
  }
  updateTrayMenu()
}

/** Grow the orb to centre-screen while Senti is being spoken to. */
function showHud(): boolean {
  if (!mainWindow || mainWindow.isDestroyed() || windowMode !== 'hud') return false
  positionHud(true)
  mainWindow.showInactive()
  mainWindow.setAlwaysOnTop(true, 'screen-saver')
  return true
}

/** Shrink back to the small corner presence — it stays visible, not hidden. */
function hideHud(): void {
  if (!mainWindow || mainWindow.isDestroyed() || windowMode !== 'hud') return
  positionHud(false)
}

function trayIcon(): Electron.NativeImage {
  const candidates = [
    path.join(process.resourcesPath || '', 'build', 'icon.png'),
    path.join(__dirname, '..', 'build', 'icon.png'),
  ]
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const img = nativeImage.createFromPath(p)
        if (!img.isEmpty()) return img.resize({ width: 16, height: 16 })
      }
    } catch {
      // try the next one
    }
  }
  return nativeImage.createEmpty()
}

/** Open the control center (Settings): a normal window + tell the renderer. */
function openSettingsWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('senti:open-settings')
  setWindowMode('panel')
  mainWindow.show()
  mainWindow.focus()
}

function buildTray(): void {
  if (tray) return
  try {
    tray = new Tray(trayIcon())
    updateTrayMenu()
    // Left-click the tray icon opens / restores Senti — the natural "open the app".
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        // If already visible, focus it.
        mainWindow.focus()
      } else {
        restoreWindowFromTray()
      }
    })
  } catch {
    // A missing tray shouldn't stop Senti from running.
  }
}

function updateTrayMenu(): void {
  if (!tray) return
  const isHidden = mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()
  const upd = updater?.getState()
  // Label the restart item with the staged installer's version (not the newest
  // known release) and apply exactly that version when it is clicked.
  const stagedVersion = upd && upd.status !== 'applying' ? upd.stagedVersion : null
  const readyToApply = stagedVersion !== null
  const updateItem: Electron.MenuItemConstructorOptions = readyToApply
    ? {
        label: `Update ready (v${stagedVersion}) — Restart to apply`,
        click: () => {
          void updater?.applyUpdate(stagedVersion)
        },
      }
    : {
        label: upd?.status === 'checking' ? 'Checking for updates…' : 'Check for updates',
        enabled: upd?.status !== 'checking' && upd?.status !== 'downloading' && upd?.status !== 'applying',
        click: () => {
          void updater?.checkForUpdates()
        },
      }
  // What is pending, with a way to call one off without opening the window.
  // Shown by the time it is due — a menu is built once and cannot count down.
  const pending = reminders.list()
  const reminderItem: Electron.MenuItemConstructorOptions = pending.length
    ? {
        label: `Reminders & timers (${pending.length})`,
        submenu: [
          ...pending.slice(0, TRAY_REMINDER_ROWS).map((r): Electron.MenuItemConstructorOptions => ({
            label: `${trayLabel(reminderLabel(r))} — ${describeMoment(r.dueAt, Date.now())}`,
            submenu: [{ label: 'Cancel', click: () => {
              let ok = false
              try { ok = !!reminders.cancel(r.id) } catch { /* report no confirmed cancellation */ }
              if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('senti:tray-reminder-cancelled', ok)
            } }],
          })),
          ...(pending.length > TRAY_REMINDER_ROWS
            ? [{ label: `…and ${pending.length - TRAY_REMINDER_ROWS} more`, enabled: false }]
            : []),
          { type: 'separator' },
          { label: 'Open in Settings', click: () => openSettingsWindow() },
        ],
      }
    : { label: 'No reminders or timers', enabled: false }
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: isHidden ? 'Show Sentinel' : 'Hide Sentinel',
      click: () => {
        if (isHidden) restoreWindowFromTray()
        else hideWindowFromTray()
      },
    },
    { type: 'separator' },
    {
      label: 'Quick commands',
      click: () => openQuickCommands(),
    },
    reminderItem,
    {
      label: 'Stop screen capture and remote control',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return
        void stopInputProc()
        mainWindow.webContents.send('senti:tray-stop-capture')
      },
    },
    updateItem,
    {
      label: 'Settings',
      click: () => openSettingsWindow(),
    },
    {
      label: 'Quit Sentinel',
      click: () => {
        quitting = true
        app.quit()
      },
    },
  ]
  tray.setContextMenu(Menu.buildFromTemplate(template))
  tray.setToolTip(
    readyToApply
      ? `Sentinel — update v${stagedVersion} ready`
      : isHidden
      ? 'Sentinel — hidden, listening'
      : 'Sentinel — listening for you'
  )
}

function hideWindowFromTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.hide()
  updateTrayMenu()
}

function restoreWindowFromTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  setWindowMode('hud')
  mainWindow.showInactive()
  updateTrayMenu()
}

// Background operation: after unlock Senti becomes a hidden HUD in the tray so
// it can keep listening. The renderer drives these.
ipcMain.handle('senti:set-window-mode', (_e: unknown, mode: unknown) => {
  if (mode === 'setup' || mode === 'hud' || mode === 'panel') {
    setWindowMode(mode)
    if (mode === 'hud') buildTray()
    return true
  }
  return false
})
/**
 * Fill the display while driving another machine.
 *
 * The control surface is a normal element in the renderer, so without this it
 * would be boxed inside whatever size the Senti window happened to be. Taking
 * control should feel like sitting at the other computer, which means the
 * other computer's screen gets the whole screen.
 */
ipcMain.handle('senti:enter-fullscreen', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  mainWindow.setAlwaysOnTop(false)
  mainWindow.setFullScreen(true)
  mainWindow.focus()
  return true
})

ipcMain.handle('senti:exit-fullscreen', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  mainWindow.setFullScreen(false)
  // The orb lives above other windows; restore that once we're done.
  mainWindow.setAlwaysOnTop(true, 'screen-saver')
  return true
})

ipcMain.handle('senti:hud-show', () => {
  showHud()
  return true
})
ipcMain.on('senti:hud-show-proactive', (event) => {
  try { event.returnValue = proactiveAllowed() && showHud() }
  catch { event.returnValue = false }
})
/** Report focus mode, including deep work. A pending check holds actions even without a reason. */
ipcMain.on('senti:focus-state', (event) => {
  try { event.returnValue = focus.current() }
  catch { event.returnValue = null }
})
ipcMain.handle('senti:hud-hide', () => {
  hideHud()
  return true
})
ipcMain.handle('senti:set-hud-interactive', (_e: unknown, interactive: unknown, proactive?: boolean) => {
  if (!mainWindow || mainWindow.isDestroyed() || windowMode !== 'hud') return false
  if (interactive === true) {
    if (proactive === true && !proactiveAllowed()) return false
    showHud()
    mainWindow.setIgnoreMouseEvents(false)
    mainWindow.focus()
  } else {
    mainWindow.setIgnoreMouseEvents(true, { forward: true })
  }
  return true
})

/** Fully hide the Senti window — it keeps listening in the background. */
ipcMain.handle('senti:hide-window', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  mainWindow.hide()
  return true
})
/** Restore the Sentinel window to HUD mode after it was hidden. */
ipcMain.handle('senti:restore-window', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  setWindowMode('hud')
  mainWindow.showInactive()
  return true
})

ipcMain.handle('senti:quit', () => {
  app.quit()
  return true
})

// --- Background auto-updater -----------------------------------------
//
// Checks for releases on startup and periodically while running, downloads to
// an isolated staging folder, verifies size + SHA-512/SHA-256 + optional
// cryptographic / Authenticode signature, and only restarts when the user
// explicitly chooses "Restart & update". That restart is unattended: the
// verified installer runs silently and reopens Sentinel by itself.

const AUTHENTICODE_PS = `
$ErrorActionPreference = 'Stop'
$sig = Get-AuthenticodeSignature -FilePath $env:SENTI_AUTH_FILE
if ($sig.Status -eq 'Valid') {
  [Console]::Out.Write('{"valid":true}')
} else {
  $reason = if ($sig.StatusMessage) { [string]$sig.StatusMessage } else { [string]$sig.Status }
  [Console]::Out.Write((ConvertTo-Json @{ valid = $false; reason = $reason } -Compress))
}
`

function verifyWindowsAuthenticode(filePath: string): Promise<AuthenticodeResult> {
  if (process.platform !== 'win32') return Promise.resolve({ valid: true })
  const psExe = powershellPath()
  if (!psExe) return Promise.resolve({ valid: false, reason: 'PowerShell unavailable for Authenticode verification.' })
  return new Promise((resolve) => {
    try {
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', AUTHENTICODE_PS],
        {
          timeout: 15_000,
          windowsHide: true,
          env: { ...process.env, SENTI_AUTH_FILE: filePath },
        },
        (err, stdout) => {
          if (err && !stdout) {
            resolve({ valid: false, reason: 'Failed to inspect Windows code signature.' })
            return
          }
          try {
            const parsed = JSON.parse(String(stdout ?? '').trim()) as { valid?: unknown; reason?: unknown }
            if (parsed.valid === true) resolve({ valid: true })
            else resolve({ valid: false, reason: typeof parsed.reason === 'string' ? parsed.reason : 'Invalid signature.' })
          } catch {
            resolve({ valid: false, reason: 'Unreadable Authenticode verification result.' })
          }
        }
      )
    } catch {
      resolve({ valid: false, reason: 'Failed to start Authenticode verification.' })
    }
  })
}

let updater: AutoUpdater | null = null

function broadcastUpdateState(snapshot: UpdateSnapshot): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('senti:update-state', snapshot)
    }
  } catch {
    // ignore if renderer is not ready yet
  }
  updateTrayMenu()
}

function initAutoUpdater(): void {
  if (updater) return
  const publicKeyPem = process.env.SENTI_UPDATE_PUBLIC_KEY?.trim() || null
  const verifyAuth = process.env.SENTI_VERIFY_AUTHENTICODE === '1'
  updater = new AutoUpdater({
    currentVersion: app.getVersion(),
    storageDir: path.join(app.getPath('userData'), 'updates'),
    feedUrl: process.env.SENTI_UPDATE_FEED_URL?.trim() || DEFAULT_UPDATE_FEED_URL,
    publicKeyPem,
    requireSignature: Boolean(publicKeyPem) || process.env.SENTI_UPDATE_REQUIRE_SIGNATURE === '1',
    verifyAuthenticode: verifyAuth ? verifyWindowsAuthenticode : undefined,
    isOnline: () => (typeof net?.isOnline === 'function' ? net.isOnline() : true),
    launchInstaller: (stagedFilePath) => launchUnattendedInstaller(stagedFilePath),
    quitApp: () => {
      quitting = true
      app.quit()
    },
    onStateChange: broadcastUpdateState,
  })
  updater.start()
  broadcastUpdateState(updater.getState())
}

ipcMain.handle('senti:update-get-state', () => {
  return updater ? updater.getState() : createInitialUpdateSnapshot(app.getVersion())
})

ipcMain.handle('senti:update-check', () => {
  if (!updater) initAutoUpdater()
  return updater!.checkForUpdates()
})

ipcMain.handle('senti:update-apply', (_e: unknown, expectedVersion: unknown) => {
  if (!updater) {
    return {
      ok: false,
      error: {
        code: 'apply-failed',
        message: 'Updater is not initialized.',
        occurredAt: Date.now(),
      },
    }
  }
  // The renderer sends the version it showed on the button it was clicked on.
  return updater.applyUpdate(typeof expectedVersion === 'string' ? expectedVersion : undefined)
})

ipcMain.handle('senti:update-defer', (_e: unknown, durationMs: unknown) => {
  if (!updater) initAutoUpdater()
  const ms = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined
  return updater!.deferUpdate(ms)
})

// --- Reminders and timers ---------------------------------------------
//
// "Remind me to take a break in 20 minutes", "set a timer for 10 minutes".
// The renderer hears the request and works out the time; from then on the
// reminder belongs to this process. It is written to a file the moment it is
// accepted, timed here — where there is no window to be hidden, minimised or
// throttled — and announced from here with a system notification, so it still
// reaches you with only the tray icon left on screen.
//
// The spoken half of the alert needs the renderer's voice. Everything that
// fires is queued for it and collected with `senti:reminder-take-due`, rather
// than pushed in an event that a still-loading window would simply miss —
// which is exactly the case after a restart with something overdue.

const APP_USER_MODEL_ID = 'com.senti.desktop'
const TRAY_REMINDER_ROWS = 10
const DUE_QUEUE_LIMIT = 20

const trayLabel = (text: string) => (text.length > 44 ? `${text.slice(0, 43)}…` : text)

/** Fired, shown as a notification, and waiting for the renderer to say aloud. */
const dueQueue: Omit<DueReminder, 'speak'>[] = []
/** Held so a toast is not garbage-collected while it is still on screen. */
const liveToasts = new Set<Electron.Notification>()

function tellRenderer(channel: string, payload?: unknown): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
  } catch {
    // The window is still loading or already gone; the renderer asks on start.
  }
}

function showProactiveToast(title: unknown, body: unknown): boolean {
  if (!proactiveAllowed()) return false
  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 120) : ''
  const cleanBody = typeof body === 'string' ? body.trim().slice(0, 500) : ''
  if (!cleanTitle || !cleanBody) return false
  if (mainWindow && !mainWindow.isDestroyed()) return true
  try {
    const ready = typeof app.isReady !== 'function' || app.isReady()
    if (ready && typeof Notification?.isSupported === 'function' && Notification.isSupported()) {
      const toast = new Notification({ title: cleanTitle, body: cleanBody })
      const release = () => liveToasts.delete(toast)
      toast.on('close', release)
      toast.on('click', release)
      toast.on('failed', release)
      liveToasts.add(toast)
      toast.show()
    }
  } catch (err) {
    console.error('[Proactive] Could not show the notification:', err)
  }
  return true
}

ipcMain.on('senti:notify-proactive', (event, title: unknown, body: unknown) => {
  try { event.returnValue = showProactiveToast(title, body) }
  catch { event.returnValue = false }
})

function showReminderToast(due: Omit<DueReminder, 'speak'>): void {
  if (mainWindow && !mainWindow.isDestroyed()) return
  try {
    if (!Notification.isSupported()) return
    const { title, body } = reminderAlert(due)
    const toast = new Notification({ title, body })
    const release = () => liveToasts.delete(toast)
    toast.on('close', release)
    toast.on('click', release)
    toast.on('failed', release)
    liveToasts.add(toast)
    toast.show()
  } catch (err) {
    console.error('[Reminders] Could not show the notification:', err)
  }
}

function announceReminder(reminder: Reminder, lateMs: number): void {
  const due = { reminder, firedAt: Date.now(), lateMs }
  dueQueue.push(due)
  if (dueQueue.length > DUE_QUEUE_LIMIT) dueQueue.shift()
  // One overdue from before a restart fires while the app is still starting,
  // and a notification cannot be shown until Electron is ready.
  if (app.isReady()) showReminderToast(due)
  else void app.whenReady().then(() => showReminderToast(due))
  tellRenderer('senti:reminder-due')
}

const reminders = new ReminderScheduler({
  file: () => path.join(app.getPath('userData'), 'reminders.json'),
  onDue: announceReminder,
  onChange: (pending) => {
    tellRenderer('senti:reminders-changed', pending)
    updateTrayMenu()
  },
})

ipcMain.handle('senti:reminder-list', () => reminders.list())
ipcMain.handle('senti:reminder-add', (_e: unknown, request: unknown) => reminders.add(request))
ipcMain.handle('senti:reminder-cancel', (_e: unknown, id: unknown) => reminders.cancel(id) !== null)
/**
 * Hand over what has fired since the renderer last asked, each exactly once.
 * `speak` is whether Sentinel may talk unprompted at this moment — the same
 * switch and quiet hours that govern everything else it says first.
 */
ipcMain.handle('senti:reminder-take-due', (): DueReminder[] => {
  let speak = false
  try { speak = proactiveAllowed() } catch { speak = false }
  return dueQueue.splice(0).map((due) => ({ ...due, speak }))
})

// --- Macros ---------------------------------------------------------------
//
// Stored in main like memories and reminders — typed text may be a password,
// so the file never leaves this PC. Main only ever validates, stores and
// records results; every step is executed by the renderer through the same
// action layer a voice request uses, never by this channel.
const macros = new MacroStore({ file: path.join(app.getPath('userData'), 'macros.json') })
const macroBridgeRefused = { ok: false, error: 'denied' as const }

ipcMain.handle('senti:macro-list', (e) => (trustedBridgeCaller(e) ? macros.list() : macroBridgeRefused))
ipcMain.handle('senti:macro-save', (e, macro: unknown) =>
  trustedBridgeCaller(e) ? macros.save(macro) : macroBridgeRefused)
ipcMain.handle('senti:macro-delete', (e, id: unknown) => trustedBridgeCaller(e) && macros.delete(id))
ipcMain.handle('senti:macro-approve', (e, id: unknown, stepsHash: unknown) =>
  trustedBridgeCaller(e) ? macros.approve(id, stepsHash) : null)
ipcMain.handle('senti:macro-record-run', (e, id: unknown, run: unknown) =>
  trustedBridgeCaller(e) ? macros.recordRun(id, run) : null)

/**
 * Type text into the focused window, through the one existing input injector.
 * Refused while Sentinel's own window has the focus (the renderer retries
 * until the user clicks the target window), while a confirmation holds the
 * input lease, and while the injector is unavailable — never forced.
 */
ipcMain.handle('senti:type-text', (e, text: unknown): { ok: boolean; error?: TypeTextError } => {
  if (!trustedBridgeCaller(e)) return { ok: false, error: 'denied' }
  const plan = planTypeText(text)
  if (!plan.ok) return plan
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return { ok: false, error: 'own-window' }
  if (typeTextUnavailable({
    quitting, pairing: pairing !== null,
    confirmationInput: confirmationInputGate.blocked,
    draining: inputDrain !== null,
    drainFailed: inputDrainFailed,
  })) return { ok: false, error: 'busy' }
  return injectInput([{ t: 'type', text: plan.text }]) ? { ok: true } : { ok: false, error: 'busy' }
})

// The clock runs from the moment the process starts, not from the first
// window: a reminder set before a restart is read back here and, if it came
// due while Sentinel was closed, fires straight away. A second copy of the app
// is about to quit and must not announce anything.
if (isPrimaryInstance) reminders.start()

// --- Backup and restore ------------------------------------------------
//
// Main owns the file dialogs and every file a backup touches. The renderer
// supplies its own preferences (they live in its localStorage) and shows the
// plan main returns. Nothing is applied until the user confirms, and only the
// plan that was previewed can be applied: the token names a validated file
// held in memory here, so there is no path that writes unvalidated data.
const backup = createBackupStore({
  files: {
    memories: memoryFile,
    conversations: () => path.join(app.getPath('userData'), 'conversations.json'),
    reminders: () => path.join(app.getPath('userData'), 'reminders.json'),
    proactive: () => path.join(app.getPath('userData'), 'proactive.json'),
  },
  reminders: {
    list: () => reminders.list(),
    replaceAll: (list) => reminders.replaceAll(list),
  },
  policy: { save: saveProactivePolicy },
})

const backupOnlyFromSentinel = { ok: false, error: 'Backups can only be saved or restored from Sentinel.' }
const backupFilters = [{ name: 'Sentinel backup', extensions: ['json'] }]

ipcMain.handle('senti:backup-export', async (e, settings: unknown) => {
  if (!trustedBridgeCaller(e) || !mainWindow) return backupOnlyFromSentinel
  try {
    const chosen = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Sentinel backup',
      defaultPath: path.join(app.getPath('documents'), `sentinel-backup-${new Date().toISOString().slice(0, 10)}.json`),
      filters: backupFilters,
    })
    if (chosen.canceled || !chosen.filePath) return { ok: false, canceled: true, error: 'No backup was saved.' }
    return backup.exportToFile(chosen.filePath, settings)
  } catch (err) {
    return { ok: false, error: `No backup was saved: ${err instanceof Error ? err.message : String(err)}.` }
  }
})

ipcMain.handle('senti:backup-inspect', async (e, currentSettings: unknown) => {
  if (!trustedBridgeCaller(e) || !mainWindow) return backupOnlyFromSentinel
  try {
    const chosen = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a Sentinel backup',
      properties: ['openFile'],
      filters: backupFilters,
    })
    const file = chosen.canceled ? null : chosen.filePaths?.[0]
    if (!file) return { ok: false, canceled: true, error: 'No file was chosen.' }
    return backup.inspectFile(file, currentSettings)
  } catch (err) {
    return { ok: false, error: `That file could not be opened: ${err instanceof Error ? err.message : String(err)}.` }
  }
})

ipcMain.handle('senti:backup-apply', (e, token: unknown) =>
  trustedBridgeCaller(e) ? backup.apply(token) : backupOnlyFromSentinel)
ipcMain.handle('senti:backup-cancel', (e, token: unknown) =>
  trustedBridgeCaller(e) && backup.cancel(token))

// --- Settings export and import ------------------------------------------
//
// How a setup moves to another PC: voice, quiet hours, feature switches and
// macro definitions in one file. Nothing sensitive is written unless it was
// asked for, and then only after a NATIVE prompt owned by main — the renderer
// can tick a box, but it cannot answer that prompt, read the device token, or
// choose where the file goes. Importing follows the backup rules: validate,
// preview, then apply exactly what was previewed.
const settingsTransfer = createSettingsTransfer({
  appVersion: () => { try { return app.getVersion() } catch { return '' } },
  policyFile: () => path.join(app.getPath('userData'), 'proactive.json'),
  policy: { save: saveProactivePolicy },
  macros: {
    readStrict: () => macros.readStrict(),
    replaceAll: (list) => macros.replaceAll(list),
  },
  deviceLink: {
    server: configuredServerOrigin,
    present: () => !!loadToken(),
    read: loadToken,
    save: saveToken,
    clear: clearToken,
  },
})

const settingsOnlyFromSentinel = { ok: false, error: 'Settings can only be exported or imported from Sentinel.' }
const settingsFilters = [{ name: 'Sentinel settings', extensions: ['json'] }]

ipcMain.handle('senti:settings-export', async (e, local: unknown, options: unknown) => {
  const owner = mainWindow
  if (!trustedBridgeCaller(e) || !owner) return settingsOnlyFromSentinel
  return settingsTransfer.exportWithPrompts(local, options, {
    confirmSecrets: async (labels) => {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning',
        title: 'Sentinel — export credentials',
        message: 'Write sign-in and credentials into this settings file?',
        detail:
          'The file will contain, unencrypted:\n\n' + labels.map((label) => `  •  ${label}`).join('\n') + '\n\n' +
          'Anyone who gets the file can act as this PC and read what your macros type. ' +
          'Keep it off shared drives, email and chat, and delete it once the other PC is set up.\n\n' +
          'Choose “Leave them out” to export your settings without any of this.',
        buttons: ['Leave them out', 'Include them'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1
    },
    choosePath: async (suggestedName) => {
      const chosen = await dialog.showSaveDialog(owner, {
        title: 'Export Sentinel settings',
        defaultPath: path.join(app.getPath('documents'), suggestedName),
        filters: settingsFilters,
      })
      return chosen.canceled || !chosen.filePath ? null : chosen.filePath
    },
  })
})

ipcMain.handle('senti:settings-import-inspect', async (e, local: unknown) => {
  if (!trustedBridgeCaller(e) || !mainWindow) return settingsOnlyFromSentinel
  try {
    const chosen = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a Sentinel settings file',
      properties: ['openFile'],
      filters: settingsFilters,
    })
    const file = chosen.canceled ? null : chosen.filePaths?.[0]
    if (!file) return { ok: false, canceled: true, error: 'No file was chosen.' }
    return settingsTransfer.inspectFile(file, local)
  } catch (err) {
    return { ok: false, error: `That file could not be opened: ${err instanceof Error ? err.message : String(err)}.` }
  }
})

ipcMain.handle('senti:settings-import-apply', async (e, token: unknown, options: unknown) => {
  const owner = mainWindow
  if (!trustedBridgeCaller(e) || !owner) return settingsOnlyFromSentinel
  return settingsTransfer.applyWithPrompts(token, options, {
    confirmDeviceLink: async ({ server, replaces }) => {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning',
        title: 'Sentinel — import device link',
        message: replaces ? 'Replace this PC’s sign-in with the one in the file?' : 'Sign this PC in with the device link in the file?',
        detail:
          `Server: ${server}\n\n` +
          'This PC will act as the device that link belongs to. Only continue if the file is your own, ' +
          'and unlink the PC it came from — two PCs sharing one link both answer remote commands.',
        buttons: ['Cancel', replaces ? 'Replace sign-in' : 'Sign in'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1
    },
  })
})

ipcMain.handle('senti:settings-import-cancel', (e, token: unknown) =>
  trustedBridgeCaller(e) && settingsTransfer.cancel(token))
