import React, { memo } from 'react'
import type { UpdateErrorCode, UpdateStatus } from '../../../../shared/updateTypes'
import { useUpdateStore } from '../../state/updateStore'

const formatDateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

const STATUS_DISPLAY: Record<
  UpdateStatus,
  { label: string; badgeClass: string; dotClass: string; pulse?: boolean }
> = {
  idle: {
    label: 'Ready to check',
    badgeClass: 'ds-badge-neutral',
    dotClass: 'bg-line-strong',
  },
  checking: {
    label: 'Checking for updates',
    badgeClass: 'ds-badge-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  'up-to-date': {
    label: 'Up to date',
    badgeClass: 'ds-badge-success',
    dotClass: 'bg-status-success',
  },
  available: {
    label: 'Update available',
    badgeClass: 'ds-badge-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  downloading: {
    label: 'Downloading update',
    badgeClass: 'ds-badge-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  ready: {
    label: 'Update ready',
    badgeClass: 'ds-badge-success',
    dotClass: 'bg-status-success',
  },
  applying: {
    label: 'Restarting to update',
    badgeClass: 'ds-badge-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  error: {
    label: 'Update issue',
    badgeClass: 'ds-badge-danger',
    dotClass: 'bg-status-danger',
  },
}

const ERROR_BADGE_LABEL: Record<UpdateErrorCode, string> = {
  offline: 'Offline',
  'network-error': 'Network error',
  'update-feed-unavailable': 'Update feed unavailable',
  'invalid-manifest': 'Invalid metadata',
  'download-corrupted': 'Corrupted download',
  'integrity-failed': 'Checksum mismatch',
  'signature-failed': 'Signature rejected',
  'apply-failed': 'Install failed',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function UpdateSection() {
  const snapshot = useUpdateStore((s) => s.snapshot)
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates)
  const applyUpdate = useUpdateStore((s) => s.applyUpdate)
  const deferUpdate = useUpdateStore((s) => s.deferUpdate)

  const display = STATUS_DISPLAY[snapshot.status]
  const busy =
    snapshot.status === 'checking' ||
    snapshot.status === 'available' ||
    snapshot.status === 'downloading' ||
    snapshot.status === 'applying'
  const pct = snapshot.progress?.percent ?? null
  // Everything about restarting is labelled with the staged installer's
  // version: it is the one that will run, even while a newer release
  // (`availableVersion`) is still downloading.
  const stagedVersion = snapshot.stagedVersion
  const canApply = stagedVersion !== null && snapshot.status !== 'applying'
  const newerPending =
    canApply &&
    (snapshot.status === 'available' || snapshot.status === 'downloading') &&
    Boolean(snapshot.availableVersion) &&
    snapshot.availableVersion !== stagedVersion
  const deferredActive =
    Boolean(snapshot.deferredVersion) &&
    snapshot.deferredVersion === stagedVersion &&
    snapshot.deferredUntil !== null &&
    snapshot.deferredUntil > Date.now()

  return (
    <section
      aria-labelledby="sentinel-updates-title"
      data-testid="update-settings-section"
      className="ds-card p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h4 id="sentinel-updates-title" className="section-title">
              Updates
            </h4>
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid="update-status-indicator"
              className={`ds-badge ${display.badgeClass}`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${display.dotClass} ${
                  display.pulse ? 'animate-pulse' : ''
                }`}
              />
              {display.label}
            </span>
          </div>
          <p className="section-sub mt-1">
            Installed version <span className="font-mono text-primary">v{snapshot.currentVersion}</span>
            {snapshot.lastCheckedAt !== null && (
              <> · Last checked {formatDateTime.format(snapshot.lastCheckedAt)}</>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void checkForUpdates()}
          disabled={busy}
          data-testid="update-check-button"
          className="ds-btn ds-btn-secondary ds-btn-sm"
        >
          {snapshot.status === 'checking'
            ? 'Checking…'
            : snapshot.status === 'error'
            ? 'Retry check'
            : 'Check for updates'}
        </button>
      </div>

      {/* Background download progress */}
      {(snapshot.status === 'available' || snapshot.status === 'downloading') && (
        <div
          data-testid="update-download-progress"
          className="ds-well mt-3.5 border-line-accent p-3.5"
        >
          <div className="flex items-center justify-between text-xs text-primary">
            <span>
              Downloading <strong className="font-mono text-accent">v{snapshot.availableVersion}</strong> in the background…
            </span>
            <span className="font-mono tabular-nums text-secondary">
              {pct !== null ? `${pct}%` : ''}
              {snapshot.progress?.bytesReceived
                ? ` (${formatBytes(snapshot.progress.bytesReceived)}${
                    snapshot.progress.totalBytes ? ` / ${formatBytes(snapshot.progress.totalBytes)}` : ''
                  })`
                : ''}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Update download progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
            className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full border border-line-subtle bg-bg-panel"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200"
              style={{ width: `${pct !== null ? pct : 25}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-muted">
            Keep working — Sentinel verifies checksums and signatures before asking you to restart.
          </p>
        </div>
      )}

      {/* Verified update ready to apply */}
      {canApply && (
        <div
          data-testid="update-ready-card"
          className="ds-callout-success mt-3.5 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-primary" data-testid="update-ready-version">
                Sentinel v{stagedVersion} is ready to install
              </div>
              <p className="mt-1 text-xs leading-relaxed text-secondary">
                Downloaded and verified. Restarting installs it in the background and reopens Sentinel by itself, with no
                setup steps. Sentinel never restarts while you&apos;re in the middle of something.
              </p>
              {newerPending && (
                <p className="mt-1.5 text-xs text-secondary" data-testid="update-ready-newer-pending">
                  v{snapshot.availableVersion} is still downloading. Restarting now installs v{stagedVersion}.
                </p>
              )}
              {deferredActive && snapshot.deferredUntil !== null && (
                <p className="mt-1.5 text-xs text-status-success-ink">
                  Prompt deferred until {formatDateTime.format(snapshot.deferredUntil)}.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!deferredActive && (
                <button
                  type="button"
                  onClick={() => void deferUpdate()}
                  data-testid="update-settings-defer"
                  className="ds-btn ds-btn-secondary ds-btn-sm"
                >
                  Later
                </button>
              )}
              <button
                type="button"
                onClick={() => void applyUpdate(stagedVersion)}
                data-testid="update-settings-apply"
                className="ds-btn ds-btn-primary ds-btn-sm"
              >
                Restart &amp; update
              </button>
            </div>
          </div>

          {snapshot.releaseNotes && snapshot.availableVersion === stagedVersion && (
            <p className="ds-well mt-3 whitespace-pre-line px-3 py-2 text-xs leading-relaxed text-secondary">
              {snapshot.releaseNotes}
            </p>
          )}
        </div>
      )}

      {/* Unattended install in progress */}
      {snapshot.status === 'applying' && stagedVersion !== null && (
        <p data-testid="update-applying-note" className="mt-3 text-xs text-secondary">
          Installing v{stagedVersion}. Sentinel will close and reopen by itself in a moment — there is nothing to click.
        </p>
      )}

      {/* Up-to-date reassurance */}
      {snapshot.status === 'up-to-date' && (
        <p className="mt-3 text-xs leading-relaxed text-secondary">
          You&apos;re running the latest version of Sentinel. Updates are checked automatically on startup and every few hours in the background.
        </p>
      )}

      {/* Explicit failure reporting */}
      {snapshot.status === 'error' && snapshot.error && (
        <div
          role="alert"
          data-testid="update-error-banner"
          className="ds-callout-danger mt-3.5 p-3.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="ds-badge ds-badge-danger font-mono uppercase tracking-[0.08em]">
              {ERROR_BADGE_LABEL[snapshot.error.code]}
            </span>
            <span className="font-medium text-primary">{snapshot.error.message}</span>
          </div>
          {snapshot.error.detail && (
            <p className="mt-1.5 break-words font-mono text-xs text-status-danger-ink">
              {snapshot.error.detail}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

export default memo(UpdateSection)
