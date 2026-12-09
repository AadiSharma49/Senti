/**
 * Shared auto-update state machine types and constants.
 *
 * Imported by the Electron main-process updater, preload bridge, renderer
 * Zustand store, UI components, and tests so there is one source of truth.
 */

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'applying'
  | 'error'

export type UpdateErrorCode =
  | 'offline'
  | 'network-error'
  | 'update-feed-unavailable'
  | 'invalid-manifest'
  | 'download-corrupted'
  | 'integrity-failed'
  | 'signature-failed'
  | 'apply-failed'

export interface UpdateProgress {
  bytesReceived: number
  totalBytes: number | null
  percent: number | null
}

export interface UpdateError {
  code: UpdateErrorCode
  message: string
  detail?: string
  occurredAt: number
}

export interface UpdateSnapshot {
  status: UpdateStatus
  currentVersion: string
  /**
   * Newest version the updater currently knows about. While a newer release is
   * still downloading this can be ahead of `stagedVersion`, so never use it to
   * label the restart action.
   */
  availableVersion: string | null
  /** Release notes and date for `availableVersion`. */
  releaseNotes: string | null
  releaseDate: string | null
  progress: UpdateProgress | null
  lastCheckedAt: number | null
  /**
   * True when an update is downloaded, verified, and ready to install AND the
   * user has not deferred prompting for this version.
   */
  promptVisible: boolean
  /** Version the user explicitly deferred, if any. */
  deferredVersion: string | null
  /** Epoch ms until which ready prompts stay suppressed for `deferredVersion`. */
  deferredUntil: number | null
  /** Explicit failure detail when an update check, download, or verification fails. */
  error: UpdateError | null
  /** True when a verified update artifact is staged safely on disk and ready to apply. */
  stagedReady: boolean
  /**
   * Version of the verified installer that "Restart & update" will run, or
   * null when nothing is staged. Every restart control must show this version.
   */
  stagedVersion: string | null
}

export interface UpdateApplyResult {
  ok: boolean
  error?: UpdateError
  /**
   * True when nothing was installed because the staged installer is no longer
   * the version the user was shown. The current snapshot has the new version.
   */
  stagedVersionChanged?: boolean
}

/** Delay after app ready before running the initial startup update check. */
export const DEFAULT_STARTUP_CHECK_DELAY_MS = 15_000
/** Interval between background update checks while Sentinel stays running (4 hours). */
export const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
/** How long deferring an update suppresses re-prompting for that version (24 hours). */
export const DEFAULT_DEFER_MS = 24 * 60 * 60 * 1000
/** Hard upper bound on a downloaded installer artifact (512 MB). */
export const MAX_UPDATE_BYTES = 512 * 1024 * 1024
/** Default release metadata feed (electron-builder `latest.yml` on GitHub Releases). */
export const DEFAULT_UPDATE_FEED_URL =
  'https://github.com/AadiSharma49/Senti/releases/latest/download/latest.yml'

export function createInitialUpdateSnapshot(currentVersion: string): UpdateSnapshot {
  return {
    status: 'idle',
    currentVersion,
    availableVersion: null,
    releaseNotes: null,
    releaseDate: null,
    progress: null,
    lastCheckedAt: null,
    promptVisible: false,
    deferredVersion: null,
    deferredUntil: null,
    error: null,
    stagedReady: false,
    stagedVersion: null,
  }
}
