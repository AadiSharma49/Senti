import { memo, useMemo } from 'react'
import { useActionLogStore } from '../../state/actionLogStore'
import { useClipboardContextStore } from '../../state/clipboardContextStore'
import { useEditorContextStore } from '../../state/editorContextStore'
import { useDocumentContextStore } from '../../state/documentContextStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useScreenContextStore } from '../../state/screenContextStore'
import {
  PRIVACY_LOG_KIND_LABEL,
  privacyLogEntries,
  privacyLogToneClass,
  type PrivacyLogEntry,
} from '../../services/privacyLog'
import { searchHighlightClass, useSearchJump } from './useSearchJump'

/**
 * Everything Sentinel read, ran, blocked or decided on this PC, in one place
 * and in time order.
 *
 * This is a merged view, not another store: each row is a record that
 * already exists — a desktop action, a clipboard read, an editor read, a screen summary or a
 * proactive entry — shown with the retention it already has. Clearing
 * happens where each record lives (the sections for clipboard, screen
 * context, desktop actions and proactive activity), so there is exactly one
 * copy of anything to remove.
 */

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const when = (at: number) => (Number.isFinite(at) ? TIME.format(at) : '')

function PrivacyLog() {
  const actions = useActionLogStore((state) => state.entries)
  const clipboard = useClipboardContextStore((state) => state.history)
  const editor = useEditorContextStore((state) => state.history)
  const documents = useDocumentContextStore((state) => state.history)
  const screen = useScreenContextStore((state) => state.history)
  const proactive = useProactiveLogStore((state) => state.entries)
  const { activeId, containerRef } = useSearchJump('privacy')

  const entries = useMemo(
    () => privacyLogEntries({ actions, clipboard, editor, documents, screen, proactive }),
    [actions, clipboard, editor, documents, screen, proactive]
  )

  const counts = useMemo(() => {
    const tally: Record<PrivacyLogEntry['kind'], number> = { action: 0, clipboard: 0, editor: 0, document: 0, screen: 0, proactive: 0 }
    for (const entry of entries) tally[entry.kind]++
    return tally
  }, [entries])

  return (
    <section
      ref={containerRef}
      aria-labelledby="sentinel-privacy-log-title"
      data-testid="privacy-log"
      className="ds-card p-5"
    >
      <div className="mb-3.5">
        <h4 id="sentinel-privacy-log-title" className="section-title">
          Privacy log
        </h4>
        <p className="section-sub mt-1">
          Everywhere Sentinel&apos;s own data comes from, in time order: what it ran or blocked, when it
          read the clipboard, your editor or the screen, and what it did on its own. All of it stays on this PC.
        </p>
      </div>

      {entries.length === 0 ? (
        <p
          role="status"
          data-testid="privacy-log-empty"
          className="ds-well border-dashed p-4 text-xs leading-relaxed text-secondary"
        >
          Nothing recorded yet. Desktop actions, clipboard and screen reads, and automatic
          suggestions will appear here as they happen.
        </p>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2" data-testid="privacy-log-counts">
            {(Object.keys(counts) as PrivacyLogEntry['kind'][]).map((kind) =>
              counts[kind] > 0 ? (
                <span key={kind} className="ds-badge ds-badge-neutral">
                  {counts[kind]} {PRIVACY_LOG_KIND_LABEL[kind]}
                  {counts[kind] === 1 ? '' : kind === 'proactive' ? ' entries' : 's'}
                </span>
              ) : null
            )}
          </div>

          <ol
            aria-label="Privacy log, newest first"
            tabIndex={0}
            data-testid="privacy-log-list"
            className="grid max-h-80 gap-2 overflow-y-auto rounded-ds-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {entries.map((entry) => {
              const tone = privacyLogToneClass(entry.tone)
              return (
                <li key={entry.id} className="list-none">
                  <div
                    tabIndex={-1}
                    data-search-target={`privacy:${entry.id}`}
                    data-testid="privacy-log-entry"
                    data-kind={entry.kind}
                    data-highlighted={activeId === entry.id ? 'true' : undefined}
                    className={`ds-well px-3.5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-accent ${searchHighlightClass(activeId === entry.id)}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`ds-badge ${tone.badge}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} aria-hidden="true" />
                        {PRIVACY_LOG_KIND_LABEL[entry.kind]}
                      </span>
                      <time dateTime={new Date(entry.at).toISOString()} className="font-mono text-xs text-muted">
                        {when(entry.at)}
                      </time>
                    </div>
                    <p className="mt-1.5 break-words text-sm font-medium text-primary">{entry.title}</p>
                    {entry.detail && (
                      <p className="mt-1 break-words text-xs leading-relaxed text-secondary">{entry.detail}</p>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>

          <p className="mt-3 text-xs leading-relaxed text-muted">
            Each kind keeps its own retention: desktop actions and automatic entries are kept on
            disk; clipboard, editor and screen reads are held in memory until Sentinel closes. To remove
            something, clear it in its own section below.
          </p>
        </>
      )}
    </section>
  )
}

export default memo(PrivacyLog)
