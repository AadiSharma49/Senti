import { memo } from 'react'
import { EDITOR_HISTORY_LIMIT, useEditorContextStore, type EditorUseEntry } from '../../state/editorContextStore'
import { EDITOR_MAX_CHARS } from '../../../../shared/editorTypes'

const readAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

const WHY: Record<EditorUseEntry['reference'], string> = {
  code: 'you asked about your code',
  file: 'you asked about a file',
  selection: 'you asked about your selection',
  this: 'you asked about “this”',
}

const MODE: Record<EditorUseEntry['mode'], string> = { explain: 'explain', review: 'review' }

/** One line on what was prepared, without implying it reached the model. */
export const editorOutcomeLine = (entry: EditorUseEntry): string => {
  switch (entry.outcome) {
    case 'prepared':
      return entry.truncated
        ? `Prepared the first ${EDITOR_MAX_CHARS} of ${entry.chars} characters to ${MODE[entry.mode]}`
        : `${entry.chars} character${entry.chars === 1 ? '' : 's'} prepared to ${MODE[entry.mode]}`
    case 'empty':
      return 'Empty — nothing was sent'
    case 'unavailable':
      return 'Could not be read — nothing was sent'
    case 'no-editor':
      return 'No code editor was focused — nothing was read'
    case 'declined':
      return 'Not allowed — nothing was read'
  }
}

export interface EditorHistoryListProps {
  history: EditorUseEntry[]
  onClear: () => void
}

/**
 * Each on-demand editor read and a preview of the code prepared for it,
 * without implying that the request was delivered to the model.
 */
export function EditorHistoryList({ history, onClear }: EditorHistoryListProps) {
  return (
    <section aria-labelledby="editor-history-title" className="ds-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h4 id="editor-history-title" className="section-title">
            Editor code used for answers
          </h4>
          <span
            role="status"
            aria-live="polite"
            className="ds-badge ds-badge-neutral font-mono tabular-nums"
            aria-label={`${history.length} editor reads`}
          >
            {history.length}
          </span>
        </div>
        <button
          type="button"
          onClick={onClear}
          disabled={history.length === 0}
          aria-label="Forget the editor code that was read"
          className="ds-btn ds-btn-danger ds-btn-sm"
        >
          Forget it
        </button>
      </div>
      <p className="section-sub mt-1">
        Sentinel reads your editor only when you ask it to explain or review what is in it — never in
        the background. With the VS Code bridge it takes the exact selection (or the file); otherwise
        it reads one screenshot, which may contain transcription errors. This history shows previews
        of the code prepared for your request (first {EDITOR_MAX_CHARS} characters at most), held in
        memory only until you clear it or restart.
      </p>

      {history.length === 0 ? (
        <p
          data-testid="editor-history-empty"
          className="ds-well mt-3.5 border-dashed px-4 py-3.5 text-xs leading-relaxed text-secondary"
        >
          Nothing used yet. Click into some code and ask &ldquo;explain this&rdquo; or &ldquo;review this&rdquo;.
        </p>
      ) : (
        <ol
          aria-label="Recent editor reads"
          tabIndex={0}
          className="mt-3.5 max-h-64 space-y-2 overflow-y-auto rounded-ds-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {history.slice().reverse().map((entry) => (
            <li key={entry.id} data-testid="editor-read" className="ds-well px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
                <span className="font-medium text-accent">Because {WHY[entry.reference]}</span>
                <time dateTime={new Date(entry.ts).toISOString()} className="font-mono tabular-nums text-muted">
                  {readAt.format(entry.ts)}
                </time>
              </div>
              <p className="mt-1 break-words text-sm text-primary">You said: {entry.request}</p>
              <p className="mt-1 text-xs text-secondary">
                {editorOutcomeLine(entry)}
                {entry.outcome === 'prepared' && entry.editor && (
                  <> · {entry.editor}{entry.path ? `, ${entry.path}` : ''}{entry.scope ? ` (${entry.scope})` : ''}
                    {entry.source === 'screen' ? ' · from a screenshot' : entry.source === 'bridge' ? ' · through the VS Code bridge' : ''}</>
                )}
              </p>
              {entry.outcome === 'prepared' && entry.preview && (
                <p
                  data-testid="editor-preview"
                  className="mt-2 whitespace-pre-wrap break-all rounded-ds-md border border-line-subtle bg-bg-panel px-2.5 py-2 font-mono text-xs text-primary"
                >
                  {entry.preview}
                </p>
              )}
            </li>
          ))}
          {history.length >= EDITOR_HISTORY_LIMIT && (
            <li className="font-mono text-xs text-muted">Older reads have dropped off.</li>
          )}
        </ol>
      )}
    </section>
  )
}

/**
 * The history is held in memory only, so the user's code is gone on restart —
 * the action log keeps file names and counts instead of content.
 */
function EditorContextHistory() {
  const history = useEditorContextStore((s) => s.history)
  const clear = useEditorContextStore((s) => s.clear)
  return <EditorHistoryList history={history} onClear={clear} />
}

export default memo(EditorContextHistory)
