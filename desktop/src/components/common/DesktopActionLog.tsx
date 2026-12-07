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
    className: 'border-emerald-400/35 bg-emerald-500/10 text-emerald-300',
    dot: 'bg-emerald-400',
  },
  rejected: {
    label: 'Blocked',
    className: 'border-rose-400/35 bg-rose-500/10 text-rose-300',
    dot: 'bg-rose-400',
  },
  failed: {
    label: 'Failed',
    className: 'border-amber-400/35 bg-amber-500/10 text-amber-300',
    dot: 'bg-amber-400',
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
      className="rounded-2xl border border-white/10 bg-white/5 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h4 id="desktop-action-log-title" className="section-title">
            Recent desktop actions
          </h4>
          <span
            className="rounded-full bg-white/10 px-2.5 py-0.5 text-xs tabular-nums text-white/75"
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
          className="rounded-full border border-red-400/30 px-3 py-1 text-xs text-red-300 transition hover:bg-red-500/10 disabled:cursor-not-allowed disabled:border-white/10 disabled:text-white/35 disabled:hover:bg-transparent"
        >
          Clear log
        </button>
      </div>

      <p className="section-sub mt-1">
        The last {ACTION_LOG_LIMIT} actions Sentinel ran — or blocked — on this PC, stored locally so
        nothing happens behind your back.
      </p>

      {entries.length === 0 ? (
        <div className="mt-3 rounded-xl border border-dashed border-white/15 px-3.5 py-3 text-xs text-white/55">
          No desktop actions recorded yet. When Sentinel opens an app, switches windows, opens or
          reveals a file, or blocks an unsafe request, it appears here immediately.
        </div>
      ) : (
        <ol
          aria-label="Desktop action history"
          className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-1 scrollbar-thin scrollbar-thumb-cyan-500/30 scrollbar-track-transparent"
        >
          {entries.map((entry) => {
            const badge = STATUS_BADGE[entry.status]
            const reasonLabel = entry.reason ? REASON_LABELS[entry.reason] : null
            return (
              <li
                key={entry.id}
                data-testid={`action-log-entry-${entry.status}`}
                className="rounded-xl border border-white/10 bg-black/30 px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${badge.dot}`} />
                    <span className="font-medium text-sm text-white">{entry.label}</span>
                    {entry.target && (
                      <code className="max-w-[220px] truncate rounded bg-white/10 px-1.5 py-0.5 text-xs text-accent">
                        {entry.target}
                      </code>
                    )}
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[0.65rem] font-medium uppercase tracking-wider ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                    {reasonLabel && (
                      <span className="rounded-full border border-white/15 bg-white/5 px-2 py-0.5 text-[0.65rem] text-white/70">
                        {reasonLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2 text-[0.7rem] text-white/45">
                    <span className="uppercase tracking-wider">{entry.source}</span>
                    <span>·</span>
                    <time dateTime={new Date(entry.ts).toISOString()} className="tabular-nums">
                      {formatTime.format(entry.ts)}
                    </time>
                  </div>
                </div>

                <p className="mt-1.5 break-words text-xs text-white/80">{entry.outcome}</p>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

export default memo(DesktopActionLog)
