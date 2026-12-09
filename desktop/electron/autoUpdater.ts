import { spawn, type ChildProcess, type SpawnOptions } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  createInitialUpdateSnapshot,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_DEFER_MS,
  DEFAULT_STARTUP_CHECK_DELAY_MS,
  DEFAULT_UPDATE_FEED_URL,
  MAX_UPDATE_BYTES,
  type UpdateApplyResult,
  type UpdateError,
  type UpdateErrorCode,
  type UpdateSnapshot,
} from '../../shared/updateTypes'

/**
 * Sentinel background auto-updater (Electron-free core).
 *
 * Design guarantees:
 *  1. Checks on startup (after a short grace delay) and periodically while running.
 *  2. Downloads silently in the background into an isolated `staging/` directory
 *     and never modifies the running install directory or any existing good stage.
 *  3. Verifies exact file size, cryptographic digest (SHA-512 / SHA-256), and
 *     cryptographic signature (Ed25519 / RSA + optional Windows Authenticode)
 *     BEFORE promoting to `ready/` AND again immediately before applying.
 *  4. Every failure mode (offline, network error, truncated/corrupted download,
 *     digest mismatch, invalid signature, installer launch failure) cleans up
 *     partial artifacts, keeps the current installation untouched, and exposes
 *     an explicit status + message.
 *  5. Never forces a restart mid-task. Prompts only once an update is verified
 *     and ready, and persists user deferrals so it never nags on every check.
 *  6. `stagedVersion` in every snapshot is derived from the installer that
 *     "Restart & update" will run, so the UI can never name a different one.
 *  7. Applying runs the installer unattended and reopens Sentinel. Because a
 *     silent install has no window of its own, an install that does not finish
 *     is reported the next time Sentinel starts.
 */

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: (string | number)[]
}

export interface UpdateManifest {
  version: string
  url: string
  filename: string
  sha512: string | null
  sha256: string | null
  size: number | null
  signature: string | null
  releaseNotes: string | null
  releaseDate: string | null
}

interface StagedReadyMetadata {
  version: string
  filename: string
  sha512: string | null
  sha256: string | null
  size: number
  signature: string | null
  releaseNotes: string | null
  releaseDate: string | null
  verifiedAt: number
}

interface PersistedDeferral {
  version: string
  deferredAt: number
  deferUntil: number
}

/** Written just before the installer starts; still present if the install never finished. */
interface PendingApplyMarker {
  version: string
  startedAt: number
}

export interface AuthenticodeResult {
  valid: boolean
  reason?: string
}

export interface AutoUpdaterOptions {
  currentVersion: string
  storageDir: string
  feedUrl?: string
  /** Optional PEM public key (Ed25519 / RSA / EC) to verify detached release signatures. */
  publicKeyPem?: string | null
  /** Require a valid cryptographic signature even if `publicKeyPem` was omitted (fails closed). */
  requireSignature?: boolean
  /** Optional platform code-signature hook (e.g. Windows Authenticode verification). */
  verifyAuthenticode?: (filePath: string) => Promise<AuthenticodeResult> | AuthenticodeResult
  /** Fetch implementation (defaults to global `fetch`). */
  fetchImpl?: typeof fetch
  /** Optional connectivity hint (e.g. Electron `net.isOnline`). */
  isOnline?: () => boolean
  /**
   * Start the verified staged installer unattended (see `launchUnattendedInstaller`).
   * Resolves true once the installer process is running.
   */
  launchInstaller?: (stagedFilePath: string) => Promise<boolean> | boolean
  /** Gracefully quit the app so the installer can replace files. */
  quitApp?: () => void
  /** Called whenever the updater snapshot changes. */
  onStateChange?: (snapshot: UpdateSnapshot) => void
  /** Delay before the automatic startup check (default 15s). */
  startupDelayMs?: number
  /** Interval between automatic periodic checks (default 4h). */
  checkIntervalMs?: number
  /** Default duration to suppress prompts when the user defers an update (default 24h). */
  deferDurationMs?: number
  /** Per-request timeout for metadata check (default 15s). */
  manifestTimeoutMs?: number
  /** Download inactivity / total timeout (default 10m). */
  downloadTimeoutMs?: number
  /** Hard byte limit for downloaded artifacts (default 512 MB). */
  maxDownloadBytes?: number
  /** Injectable clock for deterministic testing. */
  now?: () => number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_MANIFEST_REDIRECTS = 20

/**
 * Switches that make the electron-builder NSIS installer update in place with
 * no wizard, the same contract electron-updater uses:
 *  - `--updated`   this is an update of a running app, so wait for it to exit
 *  - `/S`          silent: no pages, reuse the existing install mode and folder
 *  - `--force-run` reopen Sentinel when the silent install finishes
 */
export const UNATTENDED_INSTALLER_ARGS: readonly string[] = ['--updated', '/S', '--force-run']

type InstallerSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => Pick<ChildProcess, 'once' | 'unref'>

/**
 * Start a verified installer so it replaces the running app without any
 * clicks and then relaunches it. The process is detached so it outlives
 * Sentinel, and is never run through a shell. Resolves false if it could not
 * be started.
 */
export function launchUnattendedInstaller(
  installerPath: string,
  spawnImpl: InstallerSpawn = spawn
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(installerPath, UNATTENDED_INSTALLER_ARGS, {
        detached: true,
        stdio: 'ignore',
        shell: false,
      })
      child.once('error', () => resolve(false))
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}

export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major, minor, patch, prerelease }
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw)
  const b = parseSemver(bRaw)
  if (!a || !b) return 0
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1

  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

export function isNewerVersion(remote: string, current: string): boolean {
  if (!parseSemver(remote) || !parseSemver(current)) return false
  return compareSemver(remote, current) > 0
}

/**
 * Only HTTPS (or loopback HTTP for local development/tests) URLs without
 * embedded credentials are permitted for update metadata and installers.
 */
export function isSafeUpdateUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return true
  return false
}

function isSafeManifestRedirect(fromUrl: string, targetUrl: string): boolean {
  // Loopback HTTP is for explicitly configured development feeds, not HTTPS downgrades.
  return isSafeUpdateUrl(targetUrl) &&
    (new URL(fromUrl).protocol !== 'https:' || new URL(targetUrl).protocol === 'https:')
}

export function decodeDigest(raw: unknown, expectedBytes: 32 | 64): Buffer | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const hexLen = expectedBytes * 2
  if (trimmed.length === hexLen && /^[0-9a-fA-F]+$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex')
    return buf.length === expectedBytes ? buf : null
  }

  // Canonical base64 (electron-builder emits base64 SHA-512 in latest.yml)
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64')
    if (buf.length === expectedBytes && buf.toString('base64') === trimmed) {
      return buf
    }
  }

  return null
}

function sanitizeArtifactFilename(assetUrl: string, version: string): string {
  try {
    const parsed = new URL(assetUrl)
    const base = path.posix.basename(parsed.pathname)
    if (base && base !== '.' && base !== '..' && SAFE_FILENAME_RE.test(base) && !base.startsWith('.')) {
      return base
    }
  } catch {
    // fall through
  }
  const safeVer = version.replace(/[^0-9A-Za-z.-]/g, '')
  return `Sentinel-Setup-${safeVer || 'update'}.exe`
}

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * Parse either a Sentinel JSON manifest or an electron-builder `latest.yml`
 * document. Fails closed if the version is not valid semver, the download URL
 * is unsafe, or no valid SHA-512 / SHA-256 integrity digest is declared.
 */
export function parseUpdateManifest(rawText: string, feedUrl: string): UpdateManifest | null {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  if (!isSafeUpdateUrl(feedUrl)) return null

  let version = ''
  let assetRef = ''
  let sha512Raw: string | null = null
  let sha256Raw: string | null = null
  let size: number | null = null
  let signature: string | null = null
  let releaseNotes: string | null = null
  let releaseDate: string | null = null

  const trimmed = rawText.trim()
  if (trimmed.startsWith('{')) {
    let parsed: Record<string, unknown>
    try {
      const obj = JSON.parse(trimmed)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
      parsed = obj as Record<string, unknown>
    } catch {
      return null
    }
    version = typeof parsed.version === 'string' ? parsed.version.trim() : ''
    assetRef =
      typeof parsed.url === 'string'
        ? parsed.url.trim()
        : typeof parsed.path === 'string'
        ? parsed.path.trim()
        : ''
    sha512Raw = typeof parsed.sha512 === 'string' ? parsed.sha512.trim() : null
    sha256Raw = typeof parsed.sha256 === 'string' ? parsed.sha256.trim() : null
    if (typeof parsed.size === 'number' && Number.isFinite(parsed.size) && parsed.size > 0) {
      size = Math.floor(parsed.size)
    }
    signature = typeof parsed.signature === 'string' && parsed.signature.trim() ? parsed.signature.trim() : null
    releaseNotes =
      typeof parsed.releaseNotes === 'string' && parsed.releaseNotes.trim()
        ? parsed.releaseNotes.trim().slice(0, 2000)
        : null
    releaseDate =
      typeof parsed.releaseDate === 'string' && parsed.releaseDate.trim() ? parsed.releaseDate.trim() : null
  } else {
    // Minimal strict parser for electron-builder `latest.yml`
    const lines = trimmed.split(/\r?\n/)
    let inFiles = false
    let firstFileUrl = ''
    let firstFileSha512 = ''
    let firstFileSize: number | null = null

    for (const line of lines) {
      const clean = line.replace(/\s+#.*$/, '')
      if (!clean.trim()) continue
      if (/^files:\s*$/.test(clean)) {
        inFiles = true
        continue
      }
      if (!/^\s/.test(clean)) {
        inFiles = false
      }

      if (inFiles) {
        const urlMatch = /^\s*-\s*url:\s*(.+)$/.exec(clean) || /^\s+url:\s*(.+)$/.exec(clean)
        if (urlMatch && !firstFileUrl) firstFileUrl = unquoteYaml(urlMatch[1])
        const shaMatch = /^\s+sha512:\s*(.+)$/.exec(clean)
        if (shaMatch && !firstFileSha512) firstFileSha512 = unquoteYaml(shaMatch[1])
        const sizeMatch = /^\s+size:\s*(\d+)\s*$/.exec(clean)
        if (sizeMatch && firstFileSize === null) firstFileSize = Number(sizeMatch[1])
        continue
      }

      const kv = /^([A-Za-z0-9_]+):\s*(.+)$/.exec(clean)
      if (!kv) continue
      const key = kv[1]
      const val = unquoteYaml(kv[2])
      if (key === 'version') version = val
      else if (key === 'path' || key === 'url') assetRef = val
      else if (key === 'sha512') sha512Raw = val
      else if (key === 'sha256') sha256Raw = val
      else if (key === 'size' && /^\d+$/.test(val)) size = Number(val)
      else if (key === 'signature') signature = val
      else if (key === 'releaseDate') releaseDate = val
      else if (key === 'releaseNotes') releaseNotes = val.slice(0, 2000)
    }

    if (!assetRef && firstFileUrl) assetRef = firstFileUrl
    if (!sha512Raw && firstFileSha512) sha512Raw = firstFileSha512
    if (size === null && firstFileSize !== null && firstFileSize > 0) size = firstFileSize
  }

  if (!parseSemver(version) || !assetRef) return null

  let resolvedUrl: string
  try {
    resolvedUrl = new URL(assetRef, feedUrl).toString()
  } catch {
    return null
  }
  if (!isSafeUpdateUrl(resolvedUrl)) return null

  // Require at least one valid cryptographic digest — never accept unhashed binaries.
  const validSha512 = sha512Raw && decodeDigest(sha512Raw, 64) ? sha512Raw : null
  const validSha256 = sha256Raw && decodeDigest(sha256Raw, 32) ? sha256Raw : null
  if (!validSha512 && !validSha256) return null
  if (sha512Raw && !validSha512) return null
  if (sha256Raw && !validSha256) return null
  if (size !== null && (size <= 0 || size > MAX_UPDATE_BYTES)) return null

  return {
    version: version.replace(/^v/i, ''),
    url: resolvedUrl,
    filename: sanitizeArtifactFilename(resolvedUrl, version),
    sha512: validSha512,
    sha256: validSha256,
    size,
    signature,
    releaseNotes,
    releaseDate,
  }
}

/**
 * Sign raw artifact bytes with a PEM private key (Ed25519, RSA, or EC).
 * Exported for release tooling and unit tests to match `verifyArtifactSignature`.
 */
export function signUpdateArtifact(data: Buffer, privateKeyPem: string): string {
  const key = crypto.createPrivateKey(privateKeyPem)
  const alg = key.asymmetricKeyType === 'ed25519' || key.asymmetricKeyType === 'ed448' ? null : 'sha256'
  return crypto.sign(alg, data, key).toString('base64')
}

/**
 * Verify a detached base64 cryptographic signature against artifact bytes.
 * Fails closed on malformed keys, malformed signatures, or mismatches.
 */
export function verifyArtifactSignature(
  data: Buffer,
  signatureBase64: string,
  publicKeyPem: string
): boolean {
  try {
    if (!signatureBase64 || !publicKeyPem) return false
    const sig = Buffer.from(signatureBase64.trim(), 'base64')
    if (sig.length === 0) return false
    const key = crypto.createPublicKey(publicKeyPem)
    const alg = key.asymmetricKeyType === 'ed25519' || key.asymmetricKeyType === 'ed448' ? null : 'sha256'
    return crypto.verify(alg, data, key, sig)
  } catch {
    return false
  }
}

function hashBuffer(data: Buffer, algorithm: 'sha512' | 'sha256'): Buffer {
  return crypto.createHash(algorithm).update(data).digest()
}

function digestsEqual(actual: Buffer, expected: Buffer): boolean {
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function isOfflineError(err: unknown): boolean {
  if (!err) return false
  const codes = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ERR_INTERNET_DISCONNECTED',
    'ERR_NAME_NOT_RESOLVED',
  ])
  const obj = err as { code?: unknown; cause?: { code?: unknown; message?: unknown }; message?: unknown }
  const code = typeof obj.code === 'string' ? obj.code : ''
  const causeCode = typeof obj.cause?.code === 'string' ? obj.cause.code : ''
  if (codes.has(code) || codes.has(causeCode)) return true

  const msg = `${typeof obj.message === 'string' ? obj.message : ''} ${
    typeof obj.cause?.message === 'string' ? obj.cause.message : ''
  }`
  return /ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|offline|network is unreachable|no internet/i.test(
    msg
  )
}

function formatErrorMessage(code: UpdateErrorCode): string {
  switch (code) {
    case 'offline':
      return 'No internet connection — Sentinel will check for updates again later.'
    case 'network-error':
      return 'Could not reach the update server. Your current version is unaffected.'
    case 'update-feed-unavailable':
      return 'Update metadata is unavailable.'
    case 'invalid-manifest':
      return 'Update metadata was invalid or missing integrity checksums. Ignored safely.'
    case 'download-corrupted':
      return 'The update download was interrupted or corrupted. Partial files were discarded and your current install was not changed.'
    case 'integrity-failed':
      return 'Update checksum verification failed. The downloaded file was deleted and your current install is intact.'
    case 'signature-failed':
      return 'Update signature verification failed. The file was rejected and your current install is intact.'
    case 'apply-failed':
      return 'Could not start the update installer. Your current version is still running normally.'
  }
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup errors
  }
}

function safeRmDir(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    safeUnlink(tmpPath)
    throw err
  }
}

export class AutoUpdater {
  private readonly currentVersion: string
  private readonly storageDir: string
  private readonly stagingDir: string
  private readonly readyDir: string
  private readonly readyMetaPath: string
  private readonly deferPath: string
  private readonly applyMarkerPath: string
  private readonly feedUrl: string
  private readonly publicKeyPem: string | null
  private readonly requireSignature: boolean
  private readonly verifyAuthenticode?: (filePath: string) => Promise<AuthenticodeResult> | AuthenticodeResult
  private readonly fetchImpl: typeof fetch
  private readonly isOnline?: () => boolean
  private readonly launchInstaller?: (stagedFilePath: string) => Promise<boolean> | boolean
  private readonly quitApp?: () => void
  private readonly onStateChange?: (snapshot: UpdateSnapshot) => void
  private readonly startupDelayMs: number
  private readonly checkIntervalMs: number
  private readonly deferDurationMs: number
  private readonly manifestTimeoutMs: number
  private readonly downloadTimeoutMs: number
  private readonly maxDownloadBytes: number
  private readonly now: () => number

  private state: UpdateSnapshot
  private deferral: PersistedDeferral | null = null
  private stagedMeta: StagedReadyMetadata | null = null
  /** Set when the staged version was started on a previous run but is still not installed. */
  private failedApply: { version: string; error: UpdateError } | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private periodicTimer: ReturnType<typeof setInterval> | null = null
  private inFlightCheck: Promise<UpdateSnapshot> | null = null
  private inFlightApply: Promise<UpdateApplyResult> | null = null
  private activeAbort: AbortController | null = null
  private stopped = false

  constructor(options: AutoUpdaterOptions) {
    this.currentVersion = options.currentVersion.replace(/^v/i, '')
    this.storageDir = path.resolve(options.storageDir)
    this.stagingDir = path.join(this.storageDir, 'staging')
    this.readyDir = path.join(this.storageDir, 'ready')
    this.readyMetaPath = path.join(this.readyDir, 'ready.json')
    this.deferPath = path.join(this.storageDir, 'defer.json')
    this.applyMarkerPath = path.join(this.storageDir, 'apply.json')
    this.feedUrl = options.feedUrl || DEFAULT_UPDATE_FEED_URL
    this.publicKeyPem = options.publicKeyPem ?? null
    this.requireSignature = options.requireSignature === true || Boolean(options.publicKeyPem)
    this.verifyAuthenticode = options.verifyAuthenticode
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.isOnline = options.isOnline
    this.launchInstaller = options.launchInstaller
    this.quitApp = options.quitApp
    this.onStateChange = options.onStateChange
    this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.deferDurationMs = options.deferDurationMs ?? DEFAULT_DEFER_MS
    this.manifestTimeoutMs = options.manifestTimeoutMs ?? 15_000
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 10 * 60_000
    this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_UPDATE_BYTES
    this.now = options.now ?? (() => Date.now())

    this.state = createInitialUpdateSnapshot(this.currentVersion)
    this.bootstrapDiskState()
  }

  /** Returns a shallow clone of the current update state snapshot. */
  getState(): UpdateSnapshot {
    return {
      ...this.state,
      progress: this.state.progress ? { ...this.state.progress } : null,
      error: this.state.error ? { ...this.state.error } : null,
    }
  }

  /**
   * Start background checks: one after `startupDelayMs`, then every `checkIntervalMs`.
   * Idempotent — calling `start()` twice will not create duplicate timers.
   */
  start(): void {
    this.stopped = false
    if (this.startupTimer === null && this.startupDelayMs >= 0) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null
        if (!this.stopped) void this.checkForUpdates()
      }, this.startupDelayMs)
    }
    if (this.periodicTimer === null && this.checkIntervalMs > 0) {
      this.periodicTimer = setInterval(() => {
        if (!this.stopped) void this.checkForUpdates()
      }, this.checkIntervalMs)
    }
  }

  /** Stop all scheduled checks and abort any in-progress download cleanly. */
  stop(): void {
    this.stopped = true
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.periodicTimer !== null) {
      clearInterval(this.periodicTimer)
      this.periodicTimer = null
    }
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
  }

  /**
   * Defer prompting the user for the currently ready update for `durationMs`
   * (default 24 hours). Persisted to disk so restarts and periodic checks never
   * nag the user again until the deferral window expires or a newer release arrives.
   */
  deferUpdate(durationMs: number = this.deferDurationMs): UpdateSnapshot {
    const version = this.stagedMeta?.version ?? this.state.availableVersion
    if (!version) return this.getState()

    const nowMs = this.now()
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs) : this.deferDurationMs
    const record: PersistedDeferral = {
      version,
      deferredAt: nowMs,
      deferUntil: nowMs + safeDuration,
    }
    this.deferral = record
    try {
      writeJsonAtomic(this.deferPath, record)
    } catch {
      // keep in-memory deferral even if disk write fails
    }

    this.updateState({
      promptVisible: false,
      deferredVersion: record.version,
      deferredUntil: record.deferUntil,
    })
    return this.getState()
  }

  /**
   * Check for a new release and, if one exists, download & verify it silently in
   * the background. Coalesces concurrent callers so two checks never race.
   */
  checkForUpdates(): Promise<UpdateSnapshot> {
    if (this.inFlightApply || this.state.status === 'applying') {
      return Promise.resolve(this.getState())
    }
    if (this.inFlightCheck) return this.inFlightCheck
    const run = this.runCheckCycle().finally(() => {
      if (this.inFlightCheck === run) this.inFlightCheck = null
    })
    this.inFlightCheck = run
    return run
  }

  /**
   * Re-verify the staged artifact on disk (size, cryptographic hash, and
   * signature) and launch the installer only after all checks pass.
   * Never runs automatically — only when explicitly requested by the user.
   *
   * Pass the version the user was shown as `expectedVersion`. If a different
   * installer has been staged since, nothing runs and the result reports
   * `stagedVersionChanged` so the user can confirm the version now on offer.
   */
  applyUpdate(expectedVersion?: string): Promise<UpdateApplyResult> {
    if (
      expectedVersion !== undefined &&
      this.stagedMeta &&
      this.stagedMeta.version !== expectedVersion.replace(/^v/i, '')
    ) {
      // Leave the state (and any download in progress) alone; just make sure
      // every surface is showing the version that is staged now.
      this.updateState({})
      const error: UpdateError = {
        ...this.makeError('apply-failed'),
        message: `A different update (v${this.stagedMeta.version}) is now ready, so nothing was installed. Check the version and choose Restart & update again.`,
      }
      return Promise.resolve({ ok: false, error, stagedVersionChanged: true })
    }

    if (this.inFlightApply) return this.inFlightApply
    const run = this.runApplyUpdate().finally(() => {
      if (this.inFlightApply === run) this.inFlightApply = null
    })
    this.inFlightApply = run
    return run
  }

  private async runApplyUpdate(): Promise<UpdateApplyResult> {
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    if (!this.stagedMeta) {
      const err = this.makeError('apply-failed', 'No verified update is currently staged.')
      this.updateState({
        status: 'error',
        error: err,
        ...this.stagedRecoveryPatch(),
      })
      return { ok: false, error: err }
    }

    const meta = this.stagedMeta
    const stagedPath = this.stagedFilePath(meta)
    const verification = await this.verifyStagedArtifact(stagedPath, {
      version: meta.version,
      sha512: meta.sha512,
      sha256: meta.sha256,
      size: meta.size,
      signature: meta.signature,
    })

    if (!verification.ok) {
      // Disk tampering or post-download corruption: discard the bad stage and keep current app running!
      this.clearStagedReady()
      const err = this.makeError(verification.code, verification.detail)
      this.updateState({
        status: 'error',
        error: err,
        progress: null,
        ...this.stagedRecoveryPatch(),
      })
      return { ok: false, error: err }
    }

    this.failedApply = null
    this.updateState({
      status: 'applying',
      availableVersion: meta.version,
      releaseNotes: meta.releaseNotes,
      releaseDate: meta.releaseDate,
      promptVisible: false,
      error: null,
    })

    const launchFailed = (detail: string): UpdateApplyResult => {
      safeUnlink(this.applyMarkerPath)
      const err = this.makeError('apply-failed', detail)
      this.updateState({
        status: 'error',
        error: err,
        ...this.stagedRecoveryPatch(),
      })
      return { ok: false, error: err }
    }

    try {
      // The unattended installer cannot show its own errors, so leave a marker
      // that the next launch uses to tell whether this version was installed.
      const marker: PendingApplyMarker = { version: meta.version, startedAt: this.now() }
      try {
        writeJsonAtomic(this.applyMarkerPath, marker)
      } catch {
        // the install can still go ahead without failure reporting
      }
      const launched = this.launchInstaller ? await this.launchInstaller(stagedPath) : false
      if (!launched) return launchFailed('Installer process failed to start.')
      this.quitApp?.()
      return { ok: true }
    } catch (e) {
      return launchFailed(e instanceof Error ? e.message : String(e))
    }
  }

  // --- Internal lifecycle -----------------------------------------------

  private bootstrapDiskState(): void {
    // 1. Clean up any incomplete `.part` files left in staging/ by a prior crash.
    safeRmDir(this.stagingDir)

    // 2. Load persisted deferral (if valid).
    try {
      if (fs.existsSync(this.deferPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.deferPath, 'utf8')) as Partial<PersistedDeferral>
        if (
          parsed &&
          typeof parsed.version === 'string' &&
          parseSemver(parsed.version) &&
          typeof parsed.deferUntil === 'number' &&
          Number.isFinite(parsed.deferUntil)
        ) {
          this.deferral = {
            version: parsed.version.replace(/^v/i, ''),
            deferredAt: typeof parsed.deferredAt === 'number' ? parsed.deferredAt : 0,
            deferUntil: parsed.deferUntil,
          }
        }
      }
    } catch {
      safeUnlink(this.deferPath)
    }

    // 3. Restore a previously verified staged update from ready/, and report it
    //    as a failed install if it was already started once but never landed.
    const interruptedVersion = this.readApplyMarkerVersion()
    this.restoreStagedUpdate()
    if (this.stagedMeta) {
      if (interruptedVersion === this.stagedMeta.version) {
        this.failedApply = {
          version: interruptedVersion,
          error: {
            ...this.makeError('apply-failed'),
            message: `The last attempt to install v${interruptedVersion} did not finish, so Sentinel is still on v${this.currentVersion}. Choose Restart & update to try again.`,
          },
        }
      }
      this.state = { ...this.state, ...this.readyPatch(), ...this.stagedFields() }
    }
    if (!this.failedApply) safeUnlink(this.applyMarkerPath)
  }

  private readApplyMarkerVersion(): string | null {
    try {
      if (!fs.existsSync(this.applyMarkerPath)) return null
      const parsed = JSON.parse(fs.readFileSync(this.applyMarkerPath, 'utf8')) as Partial<PendingApplyMarker>
      return typeof parsed?.version === 'string' && parseSemver(parsed.version)
        ? parsed.version.replace(/^v/i, '')
        : null
    } catch {
      return null
    }
  }

  /** Loads `stagedMeta` from ready/ if the staged installer is still newer, present, and intact. */
  private restoreStagedUpdate(): void {
    try {
      if (!fs.existsSync(this.readyMetaPath)) return
      const meta = JSON.parse(fs.readFileSync(this.readyMetaPath, 'utf8')) as Partial<StagedReadyMetadata>
      if (
        !meta ||
        typeof meta.version !== 'string' ||
        !parseSemver(meta.version) ||
        typeof meta.filename !== 'string' ||
        !SAFE_FILENAME_RE.test(meta.filename) ||
        typeof meta.size !== 'number' ||
        meta.size <= 0
      ) {
        this.clearStagedReady()
        return
      }

      // If the user is already running this version or newer, clean up the old installer.
      if (!isNewerVersion(meta.version, this.currentVersion)) {
        this.clearStagedReady()
        if (this.deferral && !isNewerVersion(this.deferral.version, this.currentVersion)) {
          this.clearDeferral()
        }
        return
      }

      const candidatePath = path.join(this.readyDir, meta.version, meta.filename)
      if (!fs.existsSync(candidatePath)) {
        this.clearStagedReady()
        return
      }

      const fullMeta: StagedReadyMetadata = {
        version: meta.version.replace(/^v/i, ''),
        filename: meta.filename,
        sha512: typeof meta.sha512 === 'string' ? meta.sha512 : null,
        sha256: typeof meta.sha256 === 'string' ? meta.sha256 : null,
        size: meta.size,
        signature: typeof meta.signature === 'string' ? meta.signature : null,
        releaseNotes: typeof meta.releaseNotes === 'string' ? meta.releaseNotes : null,
        releaseDate: typeof meta.releaseDate === 'string' ? meta.releaseDate : null,
        verifiedAt: typeof meta.verifiedAt === 'number' ? meta.verifiedAt : this.now(),
      }

      // Synchronous integrity + signature check on startup so a tampered ready file is never exposed as ready.
      const quickCheck = this.verifyStagedArtifactSync(candidatePath, fullMeta)
      if (!quickCheck.ok) {
        this.clearStagedReady()
        return
      }

      this.stagedMeta = fullMeta
    } catch {
      this.clearStagedReady()
    }
  }

  /** The staged fields of every snapshot come from the installer that apply will run. */
  private stagedFields(): Pick<UpdateSnapshot, 'stagedReady' | 'stagedVersion'> {
    return { stagedReady: this.stagedMeta !== null, stagedVersion: this.stagedMeta?.version ?? null }
  }

  /**
   * Snapshot fields describing the staged update as the newest known version.
   * A staged install that was started but never landed stays an explicit
   * error, without re-prompting, until the user retries it.
   */
  private readyPatch(): Partial<UpdateSnapshot> {
    const meta = this.stagedMeta
    if (!meta) return {}
    const suppressed = this.isVersionDeferred(meta.version)
    const failed = this.failedApply?.version === meta.version ? this.failedApply.error : null
    return {
      status: failed ? 'error' : 'ready',
      error: failed,
      availableVersion: meta.version,
      releaseNotes: meta.releaseNotes,
      releaseDate: meta.releaseDate,
      promptVisible: !failed && !suppressed,
      deferredVersion: suppressed ? this.deferral!.version : null,
      deferredUntil: suppressed ? this.deferral!.deferUntil : null,
    }
  }

  private stagedFilePath(meta: StagedReadyMetadata): string {
    return path.join(this.readyDir, meta.version, meta.filename)
  }

  private clearStagedReady(): void {
    this.stagedMeta = null
    this.failedApply = null
    safeRmDir(this.readyDir)
    safeUnlink(this.applyMarkerPath)
  }

  private clearDeferral(): void {
    this.deferral = null
    safeUnlink(this.deferPath)
  }

  private isVersionDeferred(version: string): boolean {
    if (!this.deferral) return false
    if (this.deferral.version !== version) return false
    return this.now() < this.deferral.deferUntil
  }

  private makeError(code: UpdateErrorCode, detail?: string): UpdateError {
    return {
      code,
      message: formatErrorMessage(code),
      ...(detail ? { detail: detail.slice(0, 240) } : {}),
      occurredAt: this.now(),
    }
  }

  private makeFeedUnavailableError(message: string, detail?: string): UpdateError {
    return { ...this.makeError('update-feed-unavailable', detail), message }
  }

  private updateState(patch: Partial<UpdateSnapshot>): void {
    this.state = { ...this.state, ...patch, ...this.stagedFields() }
    try {
      this.onStateChange?.(this.getState())
    } catch {
      // listener errors must never break updater state transitions
    }
  }

  private async runCheckCycle(): Promise<UpdateSnapshot> {
    if (this.isOnline && !this.isOnline()) {
      return this.handleNonFatalError(this.makeError('offline', 'Device reported offline.'))
    }

    if (!isSafeUpdateUrl(this.feedUrl)) {
      const error = this.makeFeedUnavailableError(
        'The configured update feed URL is unsafe. Check your custom feed and use HTTPS without embedded credentials.'
      )
      return this.handleNonFatalError(error)
    }

    this.updateState({
      status: 'checking',
      error: null,
      progress: null,
    })

    // 1. Fetch release manifest with timeout.
    const result = await this.fetchManifestText()
    if (typeof result !== 'string') {
      return this.handleNonFatalError(result)
    }

    const checkedAt = this.now()
    const manifest = parseUpdateManifest(result, this.feedUrl)
    if (!manifest) {
      return this.handleNonFatalError(
        this.makeError('invalid-manifest', 'Manifest missing valid semver version, safe URL, or SHA-512/SHA-256 digest.'),
        checkedAt
      )
    }

    // 2. Compare versions — never downgrade or re-install the same version.
    if (!isNewerVersion(manifest.version, this.currentVersion)) {
      if (this.stagedMeta) this.clearStagedReady()
      this.updateState({
        status: 'up-to-date',
        availableVersion: null,
        releaseNotes: null,
        releaseDate: null,
        progress: null,
        lastCheckedAt: checkedAt,
        promptVisible: false,
        deferredVersion: null,
        deferredUntil: null,
        error: null,
      })
      return this.getState()
    }

    // 3. Already have THIS exact version verified & staged on disk? Do not re-download and respect deferral!
    if (
      this.stagedMeta &&
      this.stagedMeta.version === manifest.version &&
      this.stagedMeta.sha512 === manifest.sha512 &&
      this.stagedMeta.sha256 === manifest.sha256
    ) {
      const stagedPath = this.stagedFilePath(this.stagedMeta)
      const stillValid = await this.verifyStagedArtifact(stagedPath, this.stagedMeta)
      if (stillValid.ok) {
        this.updateState({
          ...this.readyPatch(),
          releaseNotes: manifest.releaseNotes ?? this.stagedMeta.releaseNotes,
          releaseDate: manifest.releaseDate ?? this.stagedMeta.releaseDate,
          progress: null,
          lastCheckedAt: checkedAt,
        })
        return this.getState()
      }
      // Existing staged copy was corrupted on disk — discard it and re-download fresh.
      this.clearStagedReady()
    }

    // 4. Download the newer release in the background into staging/ without touching ready/ or the app install.
    //    An older verified stage stays applicable meanwhile: `availableVersion` now names the release being
    //    downloaded, while `stagedVersion` keeps naming the installer a restart would run.
    this.updateState({
      status: 'available',
      availableVersion: manifest.version,
      releaseNotes: manifest.releaseNotes,
      releaseDate: manifest.releaseDate,
      lastCheckedAt: checkedAt,
      progress: { bytesReceived: 0, totalBytes: manifest.size, percent: 0 },
      error: null,
    })

    return this.downloadAndVerify(manifest, checkedAt)
  }

  /** Fields to fall back to after a failure: the intact staged update if there is one, else nothing. */
  private stagedRecoveryPatch(): Partial<UpdateSnapshot> {
    if (this.stagedMeta && !fs.existsSync(this.stagedFilePath(this.stagedMeta))) {
      // Never keep offering an installer that is no longer on disk.
      this.clearStagedReady()
    }
    if (this.stagedMeta) {
      const suppressed = this.isVersionDeferred(this.stagedMeta.version)
      return {
        availableVersion: this.stagedMeta.version,
        releaseNotes: this.stagedMeta.releaseNotes,
        releaseDate: this.stagedMeta.releaseDate,
        deferredVersion: suppressed ? this.deferral!.version : null,
        deferredUntil: suppressed ? this.deferral!.deferUntil : null,
        promptVisible: false,
      }
    }
    return {
      availableVersion: null,
      releaseNotes: null,
      releaseDate: null,
      deferredVersion: null,
      deferredUntil: null,
      promptVisible: false,
    }
  }

  private handleNonFatalError(error: UpdateError, checkedAt?: number): UpdateSnapshot {
    // If a verified update was already staged on disk, keep it available to
    // apply while clearly reporting the failed check.
    this.updateState({
      status: 'error',
      error,
      progress: null,
      ...(checkedAt !== undefined ? { lastCheckedAt: checkedAt } : {}),
      ...this.stagedRecoveryPatch(),
    })
    return this.getState()
  }

  private async fetchManifestText(): Promise<string | UpdateError> {
    const controller = new AbortController()
    this.activeAbort = controller
    const timer = setTimeout(() => controller.abort(), this.manifestTimeoutMs)
    const usesDefaultFeed = this.feedUrl === DEFAULT_UPDATE_FEED_URL
    const unsafeRedirect = () =>
      this.makeFeedUnavailableError(
        usesDefaultFeed
          ? 'Update metadata is unavailable because the feed redirected to an unsafe URL. The latest stable release must serve latest.yml over HTTPS.'
          : 'The update feed redirected to an unsafe URL. Check that your custom feed redirects to HTTPS without embedded credentials.'
      )
    try {
      let url = this.feedUrl
      // Validate each redirect before requesting it; checking only Response.url
      // would miss unsafe intermediate hops and redirects that fetch rejects.
      for (let redirects = 0; ; redirects++) {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'application/json, text/yaml, text/plain, */*' },
        })
        if (res.url && !isSafeManifestRedirect(url, res.url)) {
          void res.body?.cancel().catch(() => {})
          return unsafeRedirect()
        }
        if (!res.ok) {
          void res.body?.cancel().catch(() => {})
          const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null
          if (location) {
            let targetUrl: string
            try {
              targetUrl = new URL(location, url).toString()
            } catch {
              return unsafeRedirect()
            }
            if (!isSafeManifestRedirect(url, targetUrl)) return unsafeRedirect()
            if (redirects === MAX_MANIFEST_REDIRECTS) {
              return this.makeError('network-error', 'Too many redirects fetching update metadata.')
            }
            url = targetUrl
            continue
          }
          const detail = `HTTP ${res.status} fetching update manifest`
          if (res.status === 404 || res.status === 410) {
            return this.makeFeedUnavailableError(
              usesDefaultFeed
                ? 'Update metadata is missing. The latest stable release must include latest.yml.'
                : 'Update metadata is missing. Check that your custom update feed points to a published manifest.',
              detail
            )
          }
          return this.makeError('network-error', detail)
        }
        const text = await res.text()
        if (text.length > 512 * 1024) {
          return this.makeError('network-error', 'Update manifest exceeded 512 KB size cap')
        }
        return text
      }
    } catch (err) {
      // Fetch exceptions may include credentials or signed query strings.
      const code = isOfflineError(err) ? 'offline' : 'network-error'
      return this.makeError(code, controller.signal.aborted ? 'The update metadata request was canceled.' : undefined)
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
    }
  }

  private async downloadAndVerify(manifest: UpdateManifest, checkedAt: number): Promise<UpdateSnapshot> {
    fs.mkdirSync(this.stagingDir, { recursive: true })
    const partName = `${manifest.version}-${crypto.randomBytes(6).toString('hex')}.part`
    const partPath = path.join(this.stagingDir, partName)

    const controller = new AbortController()
    this.activeAbort = controller
    const timer = setTimeout(() => controller.abort(), this.downloadTimeoutMs)

    let fh: fs.promises.FileHandle | null = null
    try {
      const res = await this.fetchImpl(manifest.url, {
        method: 'GET',
        signal: controller.signal,
      })
      if (res.url && !isSafeUpdateUrl(res.url)) {
        const err = this.makeError('network-error', 'Unsafe redirect target while downloading update.')
        this.updateState({
          status: 'error',
          error: err,
          progress: null,
          lastCheckedAt: checkedAt,
          ...this.stagedRecoveryPatch(),
        })
        return this.getState()
      }
      if (!res.ok) {
        const err = this.makeError('network-error', `HTTP ${res.status} downloading update`)
        this.updateState({
          status: 'error',
          error: err,
          progress: null,
          lastCheckedAt: checkedAt,
          ...this.stagedRecoveryPatch(),
        })
        return this.getState()
      }

      const hasContentEncoding = Boolean(res.headers?.get?.('content-encoding')?.trim())
      const contentLengthHeader = res.headers?.get?.('content-length')
      const headerBytes =
        !hasContentEncoding && contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())
          ? Number(contentLengthHeader.trim())
          : null
      const expectedTotal = manifest.size ?? headerBytes

      if (expectedTotal !== null && expectedTotal > this.maxDownloadBytes) {
        const err = this.makeError('download-corrupted', 'Advertised update size exceeds safety cap.')
        this.updateState({
          status: 'error',
          error: err,
          progress: null,
          lastCheckedAt: checkedAt,
          ...this.stagedRecoveryPatch(),
        })
        return this.getState()
      }

      this.updateState({
        status: 'downloading',
        progress: { bytesReceived: 0, totalBytes: expectedTotal, percent: expectedTotal ? 0 : null },
      })

      fh = await fs.promises.open(partPath, 'wx')
      const sha512Hash = manifest.sha512 ? crypto.createHash('sha512') : null
      const sha256Hash = manifest.sha256 ? crypto.createHash('sha256') : null
      let bytesReceived = 0
      let lastReportedPct = -1

      const writeChunk = async (chunk: Buffer): Promise<void> => {
        if (chunk.length === 0) return
        bytesReceived += chunk.length
        if (bytesReceived > this.maxDownloadBytes) {
          throw new Error('DOWNLOAD_SIZE_EXCEEDED')
        }
        sha512Hash?.update(chunk)
        sha256Hash?.update(chunk)
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await fh!.write(chunk, offset, chunk.length - offset)
          if (bytesWritten <= 0) throw new Error('Short write while staging update')
          offset += bytesWritten
        }
        const pct =
          expectedTotal && expectedTotal > 0
            ? Math.min(100, Math.round((bytesReceived / expectedTotal) * 100))
            : null
        if (pct === null || pct !== lastReportedPct) {
          lastReportedPct = pct ?? -1
          this.updateState({
            status: 'downloading',
            progress: { bytesReceived, totalBytes: expectedTotal, percent: pct },
          })
        }
      }

      if (res.body && typeof (res.body as ReadableStream<Uint8Array>).getReader === 'function') {
        const reader = (res.body as ReadableStream<Uint8Array>).getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) await writeChunk(Buffer.from(value))
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer())
        await writeChunk(buf)
      }

      await fh.close()
      fh = null

      // 1. Verify non-empty and exact byte length against Content-Length and manifest.size.
      if (bytesReceived <= 0) {
        return this.failAndDiscardPart(partPath, 'download-corrupted', 'Downloaded update file was empty.', checkedAt)
      }
      if (manifest.size !== null && bytesReceived !== manifest.size) {
        return this.failAndDiscardPart(
          partPath,
          'download-corrupted',
          `Expected ${manifest.size} bytes, received ${bytesReceived} bytes.`,
          checkedAt
        )
      }
      if (headerBytes !== null && bytesReceived !== headerBytes) {
        return this.failAndDiscardPart(
          partPath,
          'download-corrupted',
          `Truncated stream: Content-Length was ${headerBytes}, received ${bytesReceived}.`,
          checkedAt
        )
      }

      // 2. Verify cryptographic digest(s) with constant-time comparison.
      if (manifest.sha512 && sha512Hash) {
        const expected = decodeDigest(manifest.sha512, 64)!
        const actual = sha512Hash.digest()
        if (!digestsEqual(actual, expected)) {
          return this.failAndDiscardPart(partPath, 'integrity-failed', 'SHA-512 digest mismatch.', checkedAt)
        }
      }
      if (manifest.sha256 && sha256Hash) {
        const expected = decodeDigest(manifest.sha256, 32)!
        const actual = sha256Hash.digest()
        if (!digestsEqual(actual, expected)) {
          return this.failAndDiscardPart(partPath, 'integrity-failed', 'SHA-256 digest mismatch.', checkedAt)
        }
      }

      // 3. Verify cryptographic signature (detached Ed25519/RSA + optional Authenticode).
      const sigResult = await this.verifySignatureChecks(partPath, manifest.signature)
      if (!sigResult.ok) {
        return this.failAndDiscardPart(partPath, 'signature-failed', sigResult.detail, checkedAt)
      }

      // If shutdown or apply started while verifying, drop the staged part without mutating ready/.
      if (this.stopped || this.inFlightApply) {
        safeUnlink(partPath)
        return this.getState()
      }

      // 4. Promote verified artifact atomically into `ready/<version>/<filename>`.
      const versionDir = path.join(this.readyDir, manifest.version)
      fs.mkdirSync(versionDir, { recursive: true })
      const finalPath = path.join(versionDir, manifest.filename)
      safeUnlink(finalPath)
      fs.renameSync(partPath, finalPath)

      // Prune older staged version directories so disk usage stays bounded.
      this.pruneOldReadyVersions(manifest.version)

      const nextMeta: StagedReadyMetadata = {
        version: manifest.version,
        filename: manifest.filename,
        sha512: manifest.sha512,
        sha256: manifest.sha256,
        size: bytesReceived,
        signature: manifest.signature,
        releaseNotes: manifest.releaseNotes,
        releaseDate: manifest.releaseDate,
        verifiedAt: this.now(),
      }
      writeJsonAtomic(this.readyMetaPath, nextMeta)
      this.stagedMeta = nextMeta
      this.failedApply = null
      safeUnlink(this.applyMarkerPath)

      this.updateState({
        ...this.readyPatch(),
        progress: { bytesReceived, totalBytes: bytesReceived, percent: 100 },
        lastCheckedAt: checkedAt,
      })
      return this.getState()
    } catch (err) {
      if (fh) {
        try {
          await fh.close()
        } catch {
          // ignore
        }
        fh = null
      }
      safeUnlink(partPath)

      if (this.stopped || this.inFlightApply) {
        return this.getState()
      }

      const code: UpdateErrorCode = isOfflineError(err) ? 'offline' : 'download-corrupted'
      const detail = err instanceof Error ? err.message : String(err)
      const updateErr = this.makeError(code, detail)
      this.updateState({
        status: 'error',
        error: updateErr,
        progress: null,
        lastCheckedAt: checkedAt,
        ...this.stagedRecoveryPatch(),
      })
      return this.getState()
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
      if (fh) {
        try {
          await fh.close()
        } catch {
          // ignore
        }
        fh = null
      }
      safeUnlink(partPath)
    }
  }

  private failAndDiscardPart(
    partPath: string,
    code: UpdateErrorCode,
    detail: string,
    checkedAt: number
  ): UpdateSnapshot {
    safeUnlink(partPath)
    const err = this.makeError(code, detail)
    this.updateState({
      status: 'error',
      error: err,
      progress: null,
      lastCheckedAt: checkedAt,
      ...this.stagedRecoveryPatch(),
    })
    return this.getState()
  }

  private pruneOldReadyVersions(keepVersion: string): void {
    try {
      const entries = fs.readdirSync(this.readyDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== keepVersion) {
          safeRmDir(path.join(this.readyDir, entry.name))
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  private verifySignatureChecksSync(
    filePath: string,
    signature: string | null
  ): { ok: true } | { ok: false; detail: string } {
    if (this.requireSignature) {
      if (!this.publicKeyPem) {
        return { ok: false, detail: 'Signature required but no release public key is configured.' }
      }
      if (!signature) {
        return { ok: false, detail: 'Release manifest is missing a cryptographic signature.' }
      }
      const bytes = fs.readFileSync(filePath)
      if (!verifyArtifactSignature(bytes, signature, this.publicKeyPem)) {
        return { ok: false, detail: 'Detached release signature did not match the downloaded binary.' }
      }
    }
    return { ok: true }
  }

  private async verifySignatureChecks(
    filePath: string,
    signature: string | null
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    const cryptoCheck = this.verifySignatureChecksSync(filePath, signature)
    if (!cryptoCheck.ok) return cryptoCheck

    if (this.verifyAuthenticode) {
      try {
        const auth = await this.verifyAuthenticode(filePath)
        if (!auth?.valid) {
          return { ok: false, detail: auth?.reason || 'OS code signature verification failed.' }
        }
      } catch (e) {
        return { ok: false, detail: e instanceof Error ? e.message : 'Authenticode verification threw an error.' }
      }
    }

    return { ok: true }
  }

  private verifyStagedArtifactSync(
    filePath: string,
    expected: {
      version: string
      sha512: string | null
      sha256: string | null
      size: number
      signature: string | null
    }
  ): { ok: true } | { ok: false; code: UpdateErrorCode; detail: string } {
    try {
      if (!fs.existsSync(filePath)) {
        return { ok: false, code: 'download-corrupted', detail: 'Staged installer file is missing.' }
      }
      const stat = fs.statSync(filePath)
      if (!stat.isFile() || stat.size !== expected.size || stat.size <= 0) {
        return { ok: false, code: 'download-corrupted', detail: 'Staged installer file size mismatch.' }
      }
      const wantSha512 = expected.sha512 ? decodeDigest(expected.sha512, 64) : null
      const wantSha256 = expected.sha256 ? decodeDigest(expected.sha256, 32) : null
      if (!wantSha512 && !wantSha256) {
        return { ok: false, code: 'integrity-failed', detail: 'Staged update metadata is missing a valid checksum.' }
      }
      if (expected.sha512 && !wantSha512) {
        return { ok: false, code: 'integrity-failed', detail: 'Staged SHA-512 checksum metadata is invalid.' }
      }
      if (expected.sha256 && !wantSha256) {
        return { ok: false, code: 'integrity-failed', detail: 'Staged SHA-256 checksum metadata is invalid.' }
      }
      const bytes = fs.readFileSync(filePath)
      if (wantSha512 && !digestsEqual(hashBuffer(bytes, 'sha512'), wantSha512)) {
        return { ok: false, code: 'integrity-failed', detail: 'Staged SHA-512 checksum mismatch.' }
      }
      if (wantSha256 && !digestsEqual(hashBuffer(bytes, 'sha256'), wantSha256)) {
        return { ok: false, code: 'integrity-failed', detail: 'Staged SHA-256 checksum mismatch.' }
      }
      const sig = this.verifySignatureChecksSync(filePath, expected.signature)
      if (!sig.ok) {
        return { ok: false, code: 'signature-failed', detail: sig.detail }
      }
      return { ok: true }
    } catch (e) {
      return {
        ok: false,
        code: 'integrity-failed',
        detail: e instanceof Error ? e.message : 'Could not verify staged update.',
      }
    }
  }

  private async verifyStagedArtifact(
    filePath: string,
    expected: {
      version: string
      sha512: string | null
      sha256: string | null
      size: number
      signature: string | null
    }
  ): Promise<{ ok: true } | { ok: false; code: UpdateErrorCode; detail: string }> {
    const syncRes = this.verifyStagedArtifactSync(filePath, expected)
    if (!syncRes.ok) return syncRes

    if (this.verifyAuthenticode) {
      try {
        const auth = await this.verifyAuthenticode(filePath)
        if (!auth?.valid) {
          return {
            ok: false,
            code: 'signature-failed',
            detail: auth?.reason || 'OS code signature verification failed.',
          }
        }
      } catch (e) {
        return {
          ok: false,
          code: 'signature-failed',
          detail: e instanceof Error ? e.message : 'Authenticode verification threw an error.',
        }
      }
    }

    return { ok: true }
  }
}
