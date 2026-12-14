import { memo, useEffect, useMemo, useState } from 'react'
import { CONVERSATION_LOG_LIMIT } from '../../../../shared/conversationTypes'
import { useConversationLogStore } from '../../state/conversationLogStore'
import { useSearchNavStore } from '../../state/searchNavStore'
import { useSettingsStore } from '../../state/settingsStore'
import StatusMessage from './StatusMessage'
import { searchHighlightClass, useSearchJump } from './useSearchJump'

/**
 * The conversation log — what was said to Sentinel and what it answered,
 * kept on this PC so it can be searched later.
 *
 * This is a history, not the assistant's memory of a chat: nothing here is
 * read back into a conversation or sent anywhere. Private turns are never
 * written, the whole log can be switched off or cleared here, and at most
 * `CONVERSATION_LOG_LIMIT` turns are kept.
 */

/** Turns on screen before "show older" — the rest are one click or one search jump away. */
const TURNS_SHOWN = 60

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const when = (at: number) => (Number.isFinite(at) ? TIME.format(at) : '')

function ConversationHistory() {
  const turns = useConversationLogStore((state) => state.turns)
  const error = useConversationLogStore((state) => state.error)
  const clear = useConversationLogStore((state) => state.clear)
  const enabled = useSettingsStore((state) => state.conversationHistory)
  const setEnabled = useSettingsStore((state) => state.setConversationHistory)
  const target = useSearchNavStore((state) => (state.target?.kind === 'conversation' ? state.target : null))
  const { activeId, containerRef } = useSearchJump('conversation')
  const [limit, setLimit] = useState(TURNS_SHOWN)
  const [notice, setNotice] = useState('')

  // Newest first, which is also the order the log is searched and shown in.
  const newest = useMemo(() => [...turns].reverse(), [turns])

  // A search can jump to a turn older than the ones on screen: widen the
  // window so the turn exists before the scroll looks for it.
  useEffect(() => {
    if (!target) return
    const position = newest.findIndex((turn) => turn.id === target.id)
    if (position >= limit) setLimit(position + TURNS_SHOWN)
  }, [target, newest, limit])

  const shown = newest.slice(0, limit)

  return (
    <section
      ref={containerRef}
      aria-labelledby="sentinel-conversation-history-title"
      data-testid="conversation-history"
      className="ds-card p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 id="sentinel-conversation-history-title" className="section-title">
            Conversation history
          </h4>
          <p className="section-sub mt-1">
            What you said to Sentinel and what it answered, so you can find it again from the
            search box. Stored only on this PC and never sent anywhere — it is a history, not
            something later conversations read.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              setNotice('')
              void clear().then(() => setNotice(turns.length > 0 ? 'Conversation history cleared.' : ''))
            }}
            disabled={turns.length === 0}
            data-testid="conversation-history-clear"
            className="ds-btn ds-btn-danger ds-btn-sm"
          >
            Clear history
          </button>
          <button
            type="button"
            onClick={() => {
              setEnabled(!enabled)
              setNotice('')
            }}
            aria-pressed={enabled}
            aria-label="Keep a searchable history of conversations"
            data-testid="conversation-history-switch"
            className="ds-switch"
          >
            <span className="ds-switch-thumb" />
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" data-testid="conversation-history-error" className="mb-2.5 text-xs text-status-danger-ink">
          {error}
        </p>
      )}
      <StatusMessage message={notice} testId="conversation-history-status" />

      {!enabled && (
        <p role="status" data-testid="conversation-history-off" className="ds-well mt-3.5 border-dashed p-4 text-xs leading-relaxed text-secondary">
          History is off — Sentinel is not adding to it.
          {turns.length > 0
            ? ` The ${turns.length} turn${turns.length === 1 ? '' : 's'} already here stay on this PC until you clear them.`
            : ''}
        </p>
      )}

      {turns.length === 0 ? (
        enabled ? (
          <p className="ds-well mt-3.5 border-dashed p-4 text-xs leading-relaxed text-secondary" data-testid="conversation-history-empty">
            Nothing logged yet. What you say in the next conversation will appear here. Private
            replies — things you copy, your screen, reminders and editor results — are never kept.
          </p>
        ) : null
      ) : (
        <>
          <ol
            aria-label="Past conversations, newest first"
            tabIndex={0}
            data-testid="conversation-history-list"
            className="mt-3.5 grid max-h-80 gap-2 overflow-y-auto rounded-ds-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {shown.map((turn, index) => {
              const startsConversation =
                index === 0 || shown[index - 1].conversationId !== turn.conversationId
              return (
                <li key={turn.id} className="list-none">
                  {startsConversation && (
                    <div className="mb-2 mt-1 flex items-center gap-2 px-0.5 first:mt-0">
                      <span className="font-mono text-[0.625rem] font-semibold uppercase tracking-[0.18em] text-muted">
                        Conversation
                      </span>
                      <span className="h-px flex-1 bg-line-subtle" />
                    </div>
                  )}
                  <div
                    tabIndex={-1}
                    data-search-target={`conversation:${turn.id}`}
                    data-testid="conversation-turn"
                    data-role={turn.role}
                    data-highlighted={activeId === turn.id ? 'true' : undefined}
                    className={`ds-well px-3.5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-accent ${searchHighlightClass(activeId === turn.id)}`}
                  >
                    <div className="flex items-center gap-2">
                      <span className={`ds-badge ${turn.role === 'user' ? 'ds-badge-accent' : 'ds-badge-neutral'}`}>
                        {turn.role === 'user' ? 'You' : 'Sentinel'}
                      </span>
                      <time dateTime={new Date(turn.at).toISOString()} className="font-mono text-xs text-muted">
                        {when(turn.at)}
                      </time>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-primary">
                      {turn.text}
                    </p>
                  </div>
                </li>
              )
            })}
          </ol>
          {turns.length > shown.length && (
            <button
              type="button"
              onClick={() => setLimit(limit + TURNS_SHOWN)}
              data-testid="conversation-history-older"
              className="ds-btn ds-btn-secondary ds-btn-sm mt-3"
            >
              Show {Math.min(TURNS_SHOWN, turns.length - shown.length)} older turns
            </button>
          )}
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Keeps the last {CONVERSATION_LOG_LIMIT} turns. Turning history off stops new entries;
            <span className="text-primary"> Clear history</span> removes what is already here.
          </p>
        </>
      )}
    </section>
  )
}

export default memo(ConversationHistory)
