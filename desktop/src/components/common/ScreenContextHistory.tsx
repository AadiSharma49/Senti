import { memo } from 'react'
import { SCREEN_CONTEXT_HISTORY_LIMIT, useScreenContextStore } from '../../state/screenContextStore'

const capturedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

function ScreenContextHistory() {
  const history = useScreenContextStore((s) => s.history)
  const watching = useScreenContextStore((s) => s.watching)
  const clearHistory = useScreenContextStore((s) => s.clearHistory)

  return (
    <section aria-labelledby="screen-history-title" className="mt-4 border-t border-line-subtle pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h5 id="screen-history-title" className="text-sm font-semibold text-primary">
            Screen context history
          </h5>
          <span
            role="status"
            aria-live="polite"
            className="ds-badge ds-badge-neutral font-mono tabular-nums"
            aria-label={`${history.length} summaries`}
          >
            {history.length}
          </span>
        </div>
        <button
          type="button"
          onClick={clearHistory}
          disabled={history.length === 0}
          aria-label="Clear history of screen summaries"
          className="ds-btn ds-btn-danger ds-btn-sm"
        >
          Clear history
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-secondary">
        Up to {SCREEN_CONTEXT_HISTORY_LIMIT} recent summaries, newest first. This history holds text in memory, not screenshots.
        Clearing it doesn’t turn off background watching.
      </p>
      {history.length === 0 ? (
        <p className="ds-well mt-3 border-dashed px-3.5 py-3 text-xs text-secondary">
          No screen summaries. {watching ? 'New summaries will appear here as your screen changes.' : 'The background watcher isn’t running.'}
        </p>
      ) : (
        <ol
          aria-label="Recent screen summaries"
          tabIndex={0}
          className="mt-3 max-h-64 space-y-2 overflow-y-auto rounded-ds-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {history.slice().reverse().map((entry) => (
            <li key={entry.ts} className="ds-well px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
                <span className="font-mono font-semibold capitalize text-accent">{entry.activity}</span>
                <time dateTime={new Date(entry.ts).toISOString()} className="font-mono tabular-nums text-muted">
                  {capturedAt.format(entry.ts)}
                </time>
              </div>
              {entry.label && entry.label !== entry.summary && (
                <p className="mt-1 break-words text-sm font-semibold text-primary">{entry.label}</p>
              )}
              <p className="mt-1 break-words text-sm text-primary">{entry.summary}</p>
              {entry.apps.length > 0 && (
                <p className="mt-1 break-words text-xs text-secondary">Apps: {entry.apps.join(', ')}</p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

export default memo(ScreenContextHistory)
