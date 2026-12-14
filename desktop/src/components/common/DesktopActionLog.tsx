import React, { memo } from 'react'
import {
  ACTION_LOG_LIMIT,
  useActionLogStore,
  type ActionAttemptStatus,
  type ActionRejectionReason,
} from '../../state/actionLogStore'

const formatTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
})

const STATUS_BADGE: Record<ActionAttemptStatus, { label: string; className: string; dot: string }> = {
  executed: {
    label: 'Executed',
    className: 'ds-badge-success',
    dot: 'bg-status-success',
  },
  rejected: {
    label: 'Blocked',
    className: 'ds-badge-danger',
    dot: 'bg-status-danger',
  },
  failed: {
    label: 'Failed',
    className: 'ds-badge-warning',
    dot: 'bg-status-warning',
  },
}

const REASON_LABELS: Record<ActionRejectionReason, string> = {
  'not-allowlisted': 'Not allowlisted',
  'permission-denied': 'Permission off',
  'user-cancelled': 'Cancelled',
  'path-traversal': 'Path blocked',
  'denied-root': 'Outside safe folders',
  'blocked-type': 'Blocked file type',
  'blocked-target': 'Blocked target',
  'remote-restricted': 'Local only',
  'invalid-args': 'Invalid input',
}

function DesktopActionLog() {
  const entries = useActionLogStore((s) => s.entries)
  const clearLog = useActionLogStore((s) => s.clearLog)

  return (
    <section
      aria-labelledby="desktop-action-log-title"
      data-testid="desktop-action-log"
      className="ds-card p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h4 id="desktop-action-log-title" className="section-title">
            Recent desktop actions
          </h4>
          <span
            role="status"
            className="ds-badge ds-badge-neutral font-mono tabular-nums"
            aria-label={`${entries.length} recorded actions`}
          >
            {entries.length}
          </span>
        </div>
        <button
          type="button"
          onClick={clearLog}
          disabled={entries.length === 0}
          aria-label="Clear recent desktop action log"
          className="ds-btn ds-btn-danger ds-btn-sm"
        >
          Clear log
        </button>
      </div>

      <p className="section-sub mt-1">
        The last {ACTION_LOG_LIMIT} actions Sentinel ran — or blocked — on this PC, stored locally so
        nothing happens behind your back.
      </p>

      {entries.length === 0 ? (
        <div className="ds-well mt-3.5 border-dashed px-4 py-3.5 text-xs leading-relaxed text-secondary">
          No desktop actions recorded yet. When Sentinel opens an app, switches windows, opens or
          reveals a file, or blocks an unsafe request, it appears here immediately.
        </div>
      ) : (
        <ol
          aria-label="Desktop action history"
          tabIndex={0}
          className="mt-3.5 max-h-72 space-y-2 overflow-y-auto rounded-ds-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {entries.map((entry) => {
            const badge = STATUS_BADGE[entry.status]
            const reasonLabel = entry.reason ? REASON_LABELS[entry.reason] : null
            return (
              <li
                key={entry.id}
                data-testid={`action-log-entry-${entry.status}`}
                className="ds-well px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${badge.dot}`} />
                    <span className="text-sm font-medium text-primary">{entry.label}</span>
                    {entry.target && (
                      <code className="max-w-[220px] truncate rounded-ds-md border border-line-subtle bg-bg-panel px-2 py-0.5 font-mono text-xs text-accent">
                        {entry.target}
                      </code>
                    )}
                    <span
                      className={`ds-badge ${badge.className} font-mono uppercase tracking-[0.08em]`}
                    >
                      {badge.label}
                    </span>
                    {reasonLabel && (
                      <span className="ds-badge ds-badge-neutral">
                        {reasonLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2 font-mono text-xs text-muted">
                    <span className="uppercase tracking-wider">{entry.source}</span>
                    <span>·</span>
                    <time dateTime={new Date(entry.ts).toISOString()} className="tabular-nums">
                      {formatTime.format(entry.ts)}
                    </time>
                  </div>
                </div>

                <p className="mt-1.5 break-words text-xs leading-relaxed text-secondary">{entry.outcome}</p>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

export default memo(DesktopActionLog)
