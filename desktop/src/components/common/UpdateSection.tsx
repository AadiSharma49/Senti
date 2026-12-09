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
    badgeClass: 'border-white/15 bg-white/5 text-white/75',
    dotClass: 'bg-white/40',
  },
  checking: {
    label: 'Checking for updates',
    badgeClass: 'border-accent/40 bg-accent/10 text-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  'up-to-date': {
    label: 'Up to date',
    badgeClass: 'border-emerald-400/35 bg-emerald-500/10 text-emerald-300',
    dotClass: 'bg-emerald-400',
  },
  available: {
    label: 'Update available',
    badgeClass: 'border-accent/40 bg-accent/10 text-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  downloading: {
    label: 'Downloading update',
    badgeClass: 'border-accent/40 bg-accent/10 text-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  ready: {
    label: 'Update ready',
    badgeClass: 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
    dotClass: 'bg-emerald-400',
  },
  applying: {
    label: 'Restarting to update',
    badgeClass: 'border-accent/45 bg-accent/15 text-accent',
    dotClass: 'bg-accent',
    pulse: true,
  },
  error: {
    label: 'Update issue',
    badgeClass: 'border-rose-400/40 bg-rose-500/10 text-rose-300',
    dotClass: 'bg-rose-400',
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
      className="rounded-2xl border border-white/10 bg-white/5 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h4 id="sentinel-updates-title" className="section-title">
              Updates
            </h4>
            <span
              role="status"
              data-testid="update-status-indicator"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[0.7rem] font-medium ${display.badgeClass}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${display.dotClass} ${
                  display.pulse ? 'animate-pulse' : ''
                }`}
              />
              {display.label}
            </span>
          </div>
          <p className="section-sub mt-1">
            Installed version <span className="font-mono text-white/80">v{snapshot.currentVersion}</span>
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
          className="rounded-full border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-white transition hover:border-accent/40 hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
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
          className="mt-3.5 rounded-xl border border-accent/25 bg-black/30 p-3.5"
        >
          <div className="flex items-center justify-between text-xs text-white/85">
            <span>
              Downloading <strong className="text-accent">v{snapshot.availableVersion}</strong> in the background…
            </span>
            <span className="tabular-nums text-white/60">
              {pct !== null ? `${pct}%` : ''}
              {snapshot.progress?.bytesReceived
                ? ` (${formatBytes(snapshot.progress.bytesReceived)}${
                    snapshot.progress.totalBytes ? ` / ${formatBytes(snapshot.progress.totalBytes)}` : ''
                  })`
                : ''}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200"
              style={{ width: `${pct !== null ? pct : 25}%` }}
            />
          </div>
          <p className="mt-2 text-[0.7rem] text-white/50">
            Keep working — Sentinel verifies checksums and signatures before asking you to restart.
          </p>
        </div>
      )}

      {/* Verified update ready to apply */}
      {canApply && (
        <div
          data-testid="update-ready-card"
          className="mt-3.5 rounded-xl border border-emerald-400/35 bg-emerald-500/10 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-white" data-testid="update-ready-version">
                Sentinel v{stagedVersion} is ready to install
              </div>
              <p className="mt-0.5 text-xs text-white/75">
                Downloaded and verified. Restarting installs it in the background and reopens Sentinel by itself, with no
                setup steps. Sentinel never restarts while you&apos;re in the middle of something.
              </p>
              {newerPending && (
                <p className="mt-1 text-[0.7rem] text-white/60" data-testid="update-ready-newer-pending">
                  v{snapshot.availableVersion} is still downloading. Restarting now installs v{stagedVersion}.
                </p>
              )}
              {deferredActive && snapshot.deferredUntil !== null && (
                <p className="mt-1 text-[0.7rem] text-emerald-200/80">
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
                  className="rounded-full border border-white/20 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-white/85 transition hover:bg-white/10"
                >
                  Later
                </button>
              )}
              <button
                type="button"
                onClick={() => void applyUpdate(stagedVersion)}
                data-testid="update-settings-apply"
                className="rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-black transition hover:brightness-110"
              >
                Restart &amp; update
              </button>
            </div>
          </div>

          {snapshot.releaseNotes && snapshot.availableVersion === stagedVersion && (
            <p className="mt-3 whitespace-pre-line rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-xs text-white/75">
              {snapshot.releaseNotes}
            </p>
          )}
        </div>
      )}

      {/* Unattended install in progress */}
      {snapshot.status === 'applying' && stagedVersion !== null && (
        <p data-testid="update-applying-note" className="mt-3 text-xs text-white/70">
          Installing v{stagedVersion}. Sentinel will close and reopen by itself in a moment — there is nothing to click.
        </p>
      )}

      {/* Up-to-date reassurance */}
      {snapshot.status === 'up-to-date' && (
        <p className="mt-3 text-xs text-white/55">
          You&apos;re running the latest version of Sentinel. Updates are checked automatically on startup and every few hours in the background.
        </p>
      )}

      {/* Explicit failure reporting */}
      {snapshot.status === 'error' && snapshot.error && (
        <div
          role="alert"
          data-testid="update-error-banner"
          className="mt-3.5 rounded-xl border border-rose-400/35 bg-rose-500/10 p-3.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-rose-400/35 bg-rose-500/15 px-2 py-0.5 text-[0.65rem] font-semibold uppercase tracking-wider text-rose-200">
              {ERROR_BADGE_LABEL[snapshot.error.code]}
            </span>
            <span className="font-medium text-rose-100">{snapshot.error.message}</span>
          </div>
          {snapshot.error.detail && (
            <p className="mt-1.5 break-words font-mono text-[0.7rem] text-rose-200/75">
              {snapshot.error.detail}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

export default memo(UpdateSection)
