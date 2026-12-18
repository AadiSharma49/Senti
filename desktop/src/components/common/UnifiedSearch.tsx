import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { SentinelMemory } from '../../vite-env'
import { useActionLogStore } from '../../state/actionLogStore'
import { useClipboardContextStore } from '../../state/clipboardContextStore'
import { useEditorContextStore } from '../../state/editorContextStore'
import { useDocumentContextStore } from '../../state/documentContextStore'
import { useConversationLogStore } from '../../state/conversationLogStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useScreenContextStore } from '../../state/screenContextStore'
import { useSearchNavStore } from '../../state/searchNavStore'
import { useSettingsStore } from '../../state/settingsStore'
import { privacyLogEntries } from '../../services/privacyLog'
import {
  searchConversations,
  type ConversationSearchResult,
} from '../../services/conversationSearch'
import {
  CONVERSATION_RANK_MAX_CANDIDATES,
  CONVERSATION_SEARCH_SCAN_LIMIT,
} from '../../../../shared/conversationSearchTypes'
import {
  SEARCH_DEBOUNCE_MS,
  UnifiedSearchIndex,
  createDebounced,
  type SearchHit,
  type SearchKind,
} from '../../services/unifiedSearch'

/**
 * One search box for everything Sentinel keeps on this PC.
 *
 * Typing searches three sources at once — the conversation log, the memory
 * file and the privacy log — and groups the matches by kind. Choosing a
 * match jumps straight to the item: the section that owns it scrolls it
 * into view, highlights it and takes focus.
 *
 * It is local-only. Nothing here calls the network; the only work is over
 * arrays already in memory, against an index that is built once per source
 * and updated only when that source changes.
 */

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const when = (at: number) => (Number.isFinite(at) ? TIME.format(at) : '')

const plain = (hit: SearchHit) => hit.snippet.map((part) => part.text).join('')

const describe = (kind: SearchKind) =>
  kind === 'conversation' ? 'conversations' : kind === 'memory' ? 'memories' : 'privacy log entries'

function UnifiedSearch({ memories }: { memories: SentinelMemory[] }) {
  const turns = useConversationLogStore((state) => state.turns)
  const conversationHistory = useSettingsStore((state) => state.conversationHistory)
  const actions = useActionLogStore((state) => state.entries)
  const clipboard = useClipboardContextStore((state) => state.history)
  const editor = useEditorContextStore((state) => state.history)
  const documents = useDocumentContextStore((state) => state.history)
  const screen = useScreenContextStore((state) => state.history)
  const proactive = useProactiveLogStore((state) => state.entries)

  const [query, setQuery] = useState('')
  /** The query actually searched — `query` once typing has paused. */
  const [settled, setSettled] = useState('')
  const [meaningBusy, setMeaningBusy] = useState(false)
  const [meaningResult, setMeaningResult] = useState<ConversationSearchResult | null>(null)
  const meaningAbort = useRef<AbortController | null>(null)
  const meaningSeq = useRef(0)
  const debounced = useMemo(() => createDebounced((value: string) => setSettled(value), SEARCH_DEBOUNCE_MS), [])
  useEffect(() => () => {
    debounced.cancel()
    meaningAbort.current?.abort()
  }, [debounced])

  useEffect(() => {
    meaningAbort.current?.abort()
    meaningAbort.current = null
    setMeaningBusy(false)
    setMeaningResult(null)
  }, [settled, conversationHistory])

  const inputRef = useRef<HTMLInputElement | null>(null)
  const resultsRef = useRef<HTMLDivElement | null>(null)

  const privacyEntries = useMemo(
    () => privacyLogEntries({ actions, clipboard, editor, documents, screen, proactive }),
    [actions, clipboard, editor, documents, screen, proactive]
  )

  // One index for the life of this box. Each `set` is a no-op unless that
  // source's array changed, so a keystroke only runs the query.
  const index = useRef<UnifiedSearchIndex | null>(null)
  if (index.current === null) index.current = new UnifiedSearchIndex()

  const activeTurns = useMemo(() => (conversationHistory ? turns : []), [conversationHistory, turns])

  const result = useMemo(() => {
    const current = index.current!
    current.setConversations(activeTurns)
    current.setMemories(memories)
    current.setPrivacy(privacyEntries)
    return current.search(settled)
  }, [activeTurns, memories, privacyEntries, settled])

  const runMeaningSearch = async () => {
    const q = settled.trim()
    if (!q || !conversationHistory) return
    meaningAbort.current?.abort()
    const controller = new AbortController()
    meaningAbort.current = controller
    const seq = ++meaningSeq.current
    setMeaningBusy(true)
    try {
      const res = await searchConversations(turns, q, {
        enabled: conversationHistory,
        allowLlmRanking: true,
        forceLlmRanking: true,
        signal: controller.signal,
      })
      if (meaningSeq.current === seq && !controller.signal.aborted) {
        setMeaningResult(res)
      }
    } finally {
      if (meaningSeq.current === seq) setMeaningBusy(false)
    }
  }

  const onChange = (value: string) => {
    setQuery(value)
    // Clearing the box is immediate; anything else waits for a pause in typing.
    if (value.trim() === '') debounced.flush('')
    else debounced.call(value)
  }

  const open = (hit: SearchHit) => {
    useSearchNavStore.getState().jump(hit.kind, hit.id)
    // Close the results so the jumped-to item is what the user now sees.
    debounced.flush('')
    setQuery('')
  }

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && query !== '') {
      // With text in the box, Escape clears the search; the Control Center's
      // own Escape (closing it) is left for when the box is empty.
      event.preventDefault()
      event.stopPropagation()
      onChange('')
      return
    }
    if (event.key === 'ArrowDown' || (event.key === 'Enter' && result.total > 0)) {
      const first = resultsRef.current?.querySelector<HTMLButtonElement>('[data-search-hit]')
      if (first) {
        event.preventDefault()
        if (event.key === 'Enter') first.click()
        else first.focus()
      }
    }
  }

  // Arrow keys move between results in display order, across groups.
  const onResultsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const buttons = Array.from(resultsRef.current?.querySelectorAll<HTMLButtonElement>('[data-search-hit]') ?? [])
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let next = current
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % buttons.length
    else if (event.key === 'ArrowUp') next = current < 0 ? buttons.length - 1 : (current - 1 + buttons.length) % buttons.length
    else if (event.key === 'Home') next = 0
    else next = buttons.length - 1
    event.preventDefault()
    buttons[next]?.focus()
  }

  const searching = settled.trim() !== ''
  const status = !searching
    ? ''
    : result.total === 0
    ? conversationHistory
      ? `No matches for “${settled.trim()}” on this PC.`
      : `No matches for “${settled.trim()}” on this PC. Conversation history is turned off in Settings, so past conversations are not being searched.`
    : `${result.total} match${result.total === 1 ? '' : 'es'}: ` +
      result.groups.map((group) => `${group.total} in ${describe(group.kind)}`).join(', ') +
      '.'

  return (
    <section aria-labelledby="sentinel-search-title" data-testid="unified-search" className="ds-card p-5">
      <div className="mb-3">
        <h4 id="sentinel-search-title" className="section-title">
          Search this PC
        </h4>
        <p className="section-sub mt-1">
          Past conversations, what Sentinel remembers, and the privacy log — all at once, and all
          from data already on this device. Typing stays local; you can also choose to rank past
          conversations by rough meaning.
        </p>
      </div>

      <label htmlFor="sentinel-search-input" className="ds-label">
        Search conversations, memories and the privacy log
      </label>
      <input
        ref={inputRef}
        id="sentinel-search-input"
        type="search"
        value={query}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onInputKeyDown}
        placeholder="Search… (Ctrl+K)"
        autoComplete="off"
        spellCheck={false}
        aria-controls={searching && result.total > 0 ? 'unified-search-results' : undefined}
        data-testid="unified-search-input"
        // Tells the Control Center not to treat Escape as "close" while the box has text.
        data-keep-open-on-escape={query !== '' ? '' : undefined}
        className="ds-input mt-1.5"
      />

      <div
        role="status"
        data-testid="unified-search-status"
        className={status ? 'mt-2.5 text-xs text-muted' : 'sr-only'}
      >
        {status}
        {searching && result.total > 0 ? ` Searched in ${result.elapsedMs < 1 ? '<1' : Math.round(result.elapsedMs)} ms.` : ''}
      </div>

      {searching && !conversationHistory && (
        <p
          role="status"
          data-testid="unified-search-history-off"
          className="ds-well mt-2.5 border-dashed px-3.5 py-2.5 text-xs leading-relaxed text-secondary"
        >
          Conversation history is turned off in Settings, so past conversations aren&apos;t being
          logged or searched. Turn it on in Conversation history below to search chats.
        </p>
      )}

      {searching && conversationHistory && turns.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void runMeaningSearch()}
            disabled={meaningBusy}
            data-testid="unified-search-meaning-btn"
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            {meaningBusy ? 'Searching conversations by meaning…' : 'Search conversations by meaning'}
          </button>
          <span className="text-xs text-muted">
            Scans up to {CONVERSATION_SEARCH_SCAN_LIMIT} recent turns; sends at most {CONVERSATION_RANK_MAX_CANDIDATES} short excerpts if online.
          </span>
        </div>
      )}

      {searching && meaningResult && (
        <div data-testid="unified-search-meaning-results" className="mt-3">
          <div className="mb-2 flex items-center gap-2">
            <span className="ds-eyebrow">Conversations by meaning</span>
            <span className="ds-badge ds-badge-neutral font-mono tabular-nums">
              {meaningResult.hits.length}
              {meaningResult.resultCapped ? ` of ${meaningResult.totalMatches}` : ''}
            </span>
          </div>
          {meaningResult.hits.length === 0 ? (
            <p className="ds-well px-3.5 py-2.5 text-xs text-secondary">{meaningResult.spoken}</p>
          ) : (
            <ul className="grid gap-2">
              {meaningResult.hits.map((hit) => (
                <li key={hit.id} className="list-none">
                  <button
                    type="button"
                    data-search-hit
                    data-kind="conversation"
                    data-target={hit.id}
                    data-testid="unified-search-meaning-hit"
                    onClick={() => {
                      useSearchNavStore.getState().jump('conversation', hit.id)
                      debounced.flush('')
                      setQuery('')
                    }}
                    className="ds-well w-full px-3.5 py-2.5 text-left transition hover:border-line-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span className="block text-xs text-muted">
                      {hit.role === 'user' ? 'You said' : 'Sentinel replied'} · {hit.dateLabel}
                    </span>
                    <span className="mt-1 block break-words text-sm leading-relaxed text-primary">
                      {hit.snippet}
                    </span>
                    {hit.context && (
                      <span className="mt-1 block break-words text-xs leading-relaxed text-muted">
                        {hit.context.role === 'user' ? 'You: ' : 'Sentinel: '}
                        {hit.context.text}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {searching && result.total > 0 && (
        <div
          id="unified-search-results"
          ref={resultsRef}
          data-testid="unified-search-results"
          onKeyDown={onResultsKeyDown}
          className="mt-3 grid gap-4"
        >
          {result.groups.map((group) => (
            <div key={group.kind} role="group" aria-label={group.label}>
              <div className="mb-2 flex items-center gap-2">
                <span className="ds-eyebrow">{group.label}</span>
                <span className="ds-badge ds-badge-neutral font-mono tabular-nums" aria-label={`${group.total} matches`}>
                  {group.total}
                </span>
              </div>
              <ul className="grid gap-2">
                {group.hits.map((hit) => (
                  <li key={hit.id} className="list-none">
                    <button
                      type="button"
                      data-search-hit
                      data-kind={hit.kind}
                      data-target={hit.id}
                      data-testid="unified-search-hit"
                      onClick={() => open(hit)}
                      aria-label={`Open this match in ${describe(hit.kind)}: ${plain(hit)}`}
                      className="ds-well w-full px-3.5 py-2.5 text-left transition hover:border-line-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <span className="block text-xs text-muted">
                        {hit.title} · {when(hit.at)}
                      </span>
                      <span className="mt-1 block break-words text-sm leading-relaxed text-primary">
                        {hit.snippet.map((part, index) =>
                          part.match ? (
                            <mark key={index} className="rounded-xs bg-accent-soft text-accent">
                              {part.text}
                            </mark>
                          ) : (
                            part.text
                          )
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export default memo(UnifiedSearch)
