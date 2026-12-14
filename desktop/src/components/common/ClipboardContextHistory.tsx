import { memo } from 'react'
import { CLIPBOARD_MAX_CHARS } from '../../../../shared/clipboardTypes'
import {
  CLIPBOARD_HISTORY_LIMIT,
  useClipboardContextStore,
  type ClipboardUseEntry,
} from '../../state/clipboardContextStore'

const usedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

const WHY: Record<ClipboardUseEntry['reference'], string> = {
  clipboard: 'you named the clipboard',
  copy: 'you asked what you had copied',
  this: 'you asked about “this”',
}

export const outcomeLine = (entry: ClipboardUseEntry): string => {
  switch (entry.outcome) {
    case 'prepared':
      return entry.truncated
        ? `Prepared the first ${CLIPBOARD_MAX_CHARS} of ${entry.chars} characters`
        : `${entry.chars} character${entry.chars === 1 ? '' : 's'} prepared`
    case 'empty':
      return 'Empty — nothing was sent'
    case 'image':
      return 'An image — only text can be used, nothing was sent'
    case 'file':
      return 'A file — only text can be used, nothing was sent'
    case 'other':
      return 'Not text — nothing was sent'
    case 'unavailable':
      return 'Could not be read — nothing was sent'
  }
}

export interface ClipboardHistoryListProps {
  history: ClipboardUseEntry[]
  onClear: () => void
}

/**
 * Each on-demand clipboard read and a preview of the text prepared for it,
 * without implying that the request was delivered to the model.
 */
export function ClipboardHistoryList({ history, onClear }: ClipboardHistoryListProps) {
  return (
    <section aria-labelledby="clipboard-history-title" className="ds-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h4 id="clipboard-history-title" className="section-title">
            Clipboard used for answers
          </h4>
          <span
            role="status"
            aria-live="polite"
            className="ds-badge ds-badge-neutral font-mono tabular-nums"
            aria-label={`${history.length} clipboard reads`}
          >
            {history.length}
          </span>
        </div>
        <button
          type="button"
          onClick={onClear}
          disabled={history.length === 0}
          aria-label="Forget what the clipboard held"
          className="ds-btn ds-btn-danger ds-btn-sm"
        >
          Forget it
        </button>
      </div>
      <p className="section-sub mt-1">
        Sentinel never reads your clipboard in the background — no timer, no polling, nothing while
        you are not asking. It asks for confirmation when you only say &ldquo;this&rdquo;. This history
        shows previews of text prepared for your request (first {CLIPBOARD_MAX_CHARS} characters at most),
        held in memory only until you clear it or restart.
      </p>

      {history.length === 0 ? (
        <p
          data-testid="clipboard-history-empty"
          className="ds-well mt-3.5 border-dashed px-4 py-3.5 text-xs leading-relaxed text-secondary"
        >
          Nothing used yet. Try copying an error message and asking &ldquo;what does this say?&rdquo;
        </p>
      ) : (
        <ol
          aria-label="Recent clipboard reads"
          tabIndex={0}
          className="mt-3.5 max-h-64 space-y-2 overflow-y-auto rounded-ds-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {history.slice().reverse().map((entry) => (
            <li key={entry.id} data-testid="clipboard-read" className="ds-well px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
                <span className="font-medium text-accent">Because {WHY[entry.reference]}</span>
                <time dateTime={new Date(entry.ts).toISOString()} className="font-mono tabular-nums text-muted">
                  {usedAt.format(entry.ts)}
                </time>
              </div>
              <p className="mt-1 break-words text-sm text-primary">You said: {entry.request}</p>
              <p className="mt-1 text-xs text-secondary">{outcomeLine(entry)}</p>
              {entry.outcome === 'prepared' && entry.preview && (
                <p
                  data-testid="clipboard-preview"
                  className="mt-2 whitespace-pre-wrap break-all rounded-ds-md border border-line-subtle bg-bg-panel px-2.5 py-2 font-mono text-xs text-primary"
                >
                  {entry.preview}
                </p>
              )}
            </li>
          ))}
          {history.length >= CLIPBOARD_HISTORY_LIMIT && (
            <li className="font-mono text-xs text-muted">Older reads have dropped off.</li>
          )}
        </ol>
      )}
    </section>
  )
}

/**
 * The history held in memory only, so the user's own copied content is gone on
 * restart — the action log keeps counts and outcomes instead of content.
 */
function ClipboardContextHistory() {
  const history = useClipboardContextStore((s) => s.history)
  const clear = useClipboardContextStore((s) => s.clear)
  return <ClipboardHistoryList history={history} onClear={clear} />
}

export default memo(ClipboardContextHistory)
