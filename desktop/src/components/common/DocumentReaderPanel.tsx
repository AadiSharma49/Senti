import { memo, useCallback, useRef, useState } from 'react'
import { DOCUMENT_KIND_LABEL, DOCUMENT_MAX_CHARS } from '../../../../shared/documentTypes'
import { askSenti } from '../../services/assistantService'
import { deviceLang } from '../../services/greetingService'
import { documentContext, documentReply, readDocumentForTurn } from '../../services/documentContext'
import {
  DOCUMENT_HISTORY_LIMIT,
  useDocumentContextStore,
  type DocumentUseEntry,
} from '../../state/documentContextStore'

const usedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

const VIA: Record<DocumentUseEntry['via'], string> = {
  voice: 'you asked by voice',
  drop: 'you dropped it here',
  picker: 'you chose it',
}

export const outcomeLine = (entry: DocumentUseEntry): string => {
  switch (entry.outcome) {
    case 'prepared':
      return entry.truncated
        ? `Part ${entry.chunk} of ${entry.chunks} prepared (${entry.chars} characters in the whole file)`
        : `${entry.chars} character${entry.chars === 1 ? '' : 's'} prepared — the whole file`
    case 'declined':
      return 'Not approved — nothing was read or sent'
    case 'failed':
      return 'Could not be read — nothing was sent'
  }
}

export interface DocumentHistoryListProps {
  history: DocumentUseEntry[]
  onClear: () => void
}

/** Each document read, with a preview of what was prepared — never the file itself. */
export function DocumentHistoryList({ history, onClear }: DocumentHistoryListProps) {
  return (
    <section aria-labelledby="document-history-title" className="ds-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h4 id="document-history-title" className="section-title">
            Documents read for answers
          </h4>
          <span
            role="status"
            aria-live="polite"
            className="ds-badge ds-badge-neutral font-mono tabular-nums"
            aria-label={`${history.length} document reads`}
          >
            {history.length}
          </span>
        </div>
        <button
          type="button"
          onClick={onClear}
          disabled={history.length === 0}
          aria-label="Forget which documents were read"
          className="ds-btn ds-btn-danger ds-btn-sm"
        >
          Forget it
        </button>
      </div>
      <p className="section-sub mt-1">
        Every file asks for your approval before it is read, and only {DOCUMENT_MAX_CHARS} characters
        at a time are sent. This history holds a short preview in memory only, until you clear it or
        restart. The action log keeps the file name and counts, never the contents.
      </p>

      {history.length === 0 ? (
        <p
          data-testid="document-history-empty"
          className="ds-well mt-3.5 border-dashed px-4 py-3.5 text-xs leading-relaxed text-secondary"
        >
          Nothing read yet. Drop a PDF, Word, text or Markdown file above, or ask
          &ldquo;summarize report.pdf&rdquo;.
        </p>
      ) : (
        <ol
          aria-label="Recent document reads"
          tabIndex={0}
          className="mt-3.5 max-h-64 space-y-2 overflow-y-auto rounded-ds-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {history.slice().reverse().map((entry) => (
            <li key={entry.id} data-testid="document-read" className="ds-well px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
                <span className="font-medium text-accent">
                  {entry.name || 'A file'} — because {VIA[entry.via]}
                </span>
                <time dateTime={new Date(entry.ts).toISOString()} className="font-mono tabular-nums text-muted">
                  {usedAt.format(entry.ts)}
                </time>
              </div>
              <p className="mt-1 break-words text-sm text-primary">You said: {entry.request}</p>
              <p className="mt-1 text-xs text-secondary">
                {entry.kind ? `${DOCUMENT_KIND_LABEL[entry.kind]} · ` : ''}{outcomeLine(entry)}
              </p>
              {entry.outcome === 'prepared' && entry.preview && (
                <p
                  data-testid="document-preview"
                  className="mt-2 whitespace-pre-wrap break-all rounded-ds-md border border-line-subtle bg-bg-panel px-2.5 py-2 font-mono text-xs text-primary"
                >
                  {entry.preview}
                </p>
              )}
            </li>
          ))}
          {history.length >= DOCUMENT_HISTORY_LIMIT && (
            <li className="font-mono text-xs text-muted">Older reads have dropped off.</li>
          )}
        </ol>
      )}
    </section>
  )
}

type Phase = 'idle' | 'working' | 'answered' | 'failed'

/**
 * Reading a document by dropping it here or choosing it with the native picker.
 *
 * The drop only supplies a path: main still proves it is inside a shared folder,
 * and the same per-file approval stands in front of the read as for a spoken
 * request. Nothing is read while a file is merely dragged over the window.
 */
function DocumentReaderPanel() {
  const history = useDocumentContextStore((s) => s.history)
  const clear = useDocumentContextStore((s) => s.clear)
  const [phase, setPhase] = useState<Phase>('idle')
  const [message, setMessage] = useState('')
  const [answer, setAnswer] = useState('')
  const [dragging, setDragging] = useState(false)
  const question = useRef<HTMLInputElement>(null)

  const read = useCallback(async (options: { droppedPath?: string; request: string; via: 'drop' | 'picker' }) => {
    setPhase('working')
    setAnswer('')
    setMessage('Waiting for your approval…')
    const use = await readDocumentForTurn({
      request: options.request,
      via: options.via,
      droppedPath: options.droppedPath,
      source: 'voice',
    })
    const line = documentReply(use)
    if (line !== null) {
      setPhase('failed')
      setMessage(line)
      return
    }
    const context = documentContext(use)
    if (!context) {
      setPhase('failed')
      setMessage('That file could not be read. Nothing was sent.')
      return
    }
    setMessage(`Read ${context.name}. Answering…`)
    const asked = question.current?.value.trim() || 'Summarize this document.'
    const reply = await askSenti(
      [{ role: 'user', content: asked }],
      deviceLang(),
      null, null, false, undefined, null, null, undefined, context,
    )
    if (reply.failure || !reply.text) {
      setPhase('failed')
      setMessage(`${context.name} was read, but I couldn't reach my brain to answer. Try again in a moment.`)
      return
    }
    setPhase('answered')
    setMessage(
      context.truncated
        ? `${context.name} — part ${context.chunk} of ${context.chunks}. Ask me to keep reading for the next part.`
        : `${context.name} — the whole file.`,
    )
    setAnswer(reply.text)
  }, [])

  const onDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer?.files?.[0]
    if (!file) {
      setPhase('failed')
      setMessage('That drop had no file in it.')
      return
    }
    // The real path comes from the preload world; `File.path` is gone in newer
    // Electron. Main re-checks containment, so this is a hint, not a permission.
    const path = window.senti?.documentPathForFile?.(file) ?? ''
    if (!path) {
      setPhase('failed')
      setMessage("I couldn't get a path for that drop. Use Choose a file instead.")
      return
    }
    void read({ droppedPath: path, request: `Read ${file.name}`, via: 'drop' })
  }, [read])

  const onPick = useCallback(async () => {
    const chosen = await window.senti?.documentPick?.()
    if (!chosen?.ok || !chosen.path) return
    const name = chosen.path.split(/[\\/]/).pop() || 'the file'
    await read({ droppedPath: chosen.path, request: `Read ${name}`, via: 'picker' })
  }, [read])

  return (
    <div className="space-y-4">
      <section aria-labelledby="document-reader-title" className="ds-card p-5">
        <h4 id="document-reader-title" className="section-title">Read a document</h4>
        <p className="section-sub mt-1">
          Drop a file here or choose one, and ask about it. PDF, Word (.docx), text, Markdown and
          source files, from your Desktop, Documents, Downloads, Pictures, Videos and Music folders.
          You approve each file before it is read.
        </p>

        <label className="mt-3 block text-xs font-medium text-secondary" htmlFor="document-question">
          What should I do with it?
        </label>
        <input
          id="document-question"
          ref={question}
          type="text"
          defaultValue="Summarize this document."
          data-testid="document-question"
          className="ds-input mt-1 w-full"
          placeholder="Summarize this document."
        />

        <div
          data-testid="document-dropzone"
          role="button"
          tabIndex={0}
          aria-label="Drop a document here, or press Enter to choose a file"
          onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          onClick={() => void onPick()}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              void onPick()
            }
          }}
          className={`mt-3 cursor-pointer rounded-ds-md border-2 border-dashed px-4 py-6 text-center text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            dragging ? 'border-accent bg-bg-panel text-accent' : 'border-line-subtle text-secondary'
          }`}
        >
          {dragging ? 'Drop it to read it' : 'Drop a document here, or click to choose one'}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="document-choose"
            onClick={() => void onPick()}
            className="ds-btn ds-btn-sm"
          >
            Choose a file
          </button>
          <span data-testid="document-status" className="text-xs text-secondary">
            {phase === 'working' ? message : ''}
          </span>
          {/* Mounted for the whole lifetime of the panel so each phase change
              (working → answered) is announced, rather than appearing with
              its text already in a brand-new live region. Failures also use
              role="alert" below. */}
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="document-live-status"
            className="sr-only"
          >
            {phase === 'working'
              ? message
              : phase === 'answered'
                ? `${message} ${answer}`
                : ''}
          </span>
        </div>

        {phase === 'failed' && (
          <p data-testid="document-error" role="alert" className="ds-well mt-3 px-3.5 py-2.5 text-xs text-status-danger">
            {message}
          </p>
        )}
        {phase === 'answered' && (
          <div data-testid="document-answer" className="ds-well mt-3 px-3.5 py-2.5">
            <p className="text-xs font-medium text-accent">{message}</p>
            <p className="mt-1.5 whitespace-pre-wrap text-sm text-primary">{answer}</p>
          </div>
        )}
      </section>

      <DocumentHistoryList history={history} onClear={clear} />
    </div>
  )
}

export default memo(DocumentReaderPanel)
