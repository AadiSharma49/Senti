import { memo } from 'react'
import { clearScreenContext } from '../../services/screenContext'
import { SCREEN_CONTEXT_HISTORY_LIMIT, useScreenContextStore } from '../../state/screenContextStore'

const capturedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

function ScreenContextHistory() {
  const history = useScreenContextStore((s) => s.history)
  const watching = useScreenContextStore((s) => s.watching)

  return (
    <section aria-labelledby="screen-history-title" className="mt-4 border-t border-white/10 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h5 id="screen-history-title" className="text-sm font-semibold text-white">Screen context history</h5>
          <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs tabular-nums text-white/70" aria-label={`${history.length} summaries`}>
            {history.length}
          </span>
        </div>
        <button
          type="button"
          onClick={clearScreenContext}
          disabled={history.length === 0}
          aria-label="Clear history of screen summaries"
          className="rounded-full border border-red-400/30 px-3 py-1 text-xs text-red-300 hover:bg-red-500/10 disabled:cursor-not-allowed disabled:border-white/10 disabled:text-white/40 disabled:hover:bg-transparent"
        >
          Clear history
        </button>
      </div>
      <p className="mt-1 text-xs text-secondary">
        Up to {SCREEN_CONTEXT_HISTORY_LIMIT} recent summaries, newest first. This history holds text in memory, not screenshots.
        Clearing it doesn’t turn off background watching.
      </p>
      {history.length === 0 ? (
        <p className="mt-3 rounded-xl border border-dashed border-white/15 px-3 py-3 text-xs text-white/60">
          No screen summaries. {watching ? 'New summaries will appear here as your screen changes.' : 'The background watcher isn’t running.'}
        </p>
      ) : (
        <ol aria-label="Recent screen summaries" tabIndex={0} className="mt-3 max-h-64 space-y-2 overflow-y-auto rounded-xl focus-visible:outline-accent">
          {history.slice().reverse().map((entry) => (
            <li key={entry.ts} className="rounded-xl border border-white/10 bg-black/20 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
                <span className="font-medium capitalize text-accent">{entry.activity}</span>
                <time dateTime={new Date(entry.ts).toISOString()} className="tabular-nums text-white/60">{capturedAt.format(entry.ts)}</time>
              </div>
              {entry.label && entry.label !== entry.summary && <p className="mt-1 break-words text-sm font-semibold">{entry.label}</p>}
              <p className="mt-1 break-words text-sm text-white/85">{entry.summary}</p>
              {entry.apps.length > 0 && <p className="mt-1 break-words text-xs text-secondary">Apps: {entry.apps.join(', ')}</p>}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

export default memo(ScreenContextHistory)
