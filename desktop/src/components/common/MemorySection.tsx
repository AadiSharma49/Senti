import React, { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { SentinelMemory } from '../../vite-env'
import { useSearchNavStore } from '../../state/searchNavStore'
import { searchHighlightClass, useSearchJump } from './useSearchJump'

/**
 * "What Sentinel remembers" — the full audit of the local memory file.
 *
 * Every fact Sentinel keeps is listed here with when it was learned, and can be
 * searched, edited, or forgotten, so nothing sits on disk unseen. Search is a
 * plain partial match over the text (case- and whitespace-insensitive, every
 * word must appear): predictable, instant, and easy to explain.
 */

const LEARNED_AT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function learnedOn(createdAt: number): string | null {
  // A hand-edited file could hold anything; never let a bad date break the panel.
  return Number.isFinite(createdAt) ? LEARNED_AT.format(createdAt) : null
}

export function filterMemories(memories: SentinelMemory[], query: string): SentinelMemory[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return memories
  return memories.filter((memory) => {
    const text = String(memory.text ?? '').toLowerCase().replace(/\s+/g, ' ')
    return terms.every((term) => text.includes(term))
  })
}

export interface MemorySectionProps {
  memories: SentinelMemory[]
  /** Forget one fact. */
  onForget: (id: string) => void
  /** Forget every fact. The caller confirms with the user first. */
  onForgetAll: () => void
  /** Save an edited fact. Resolves false when main refused to store it. */
  onEdit: (id: string, text: string) => Promise<boolean> | boolean
  /** Reflect on demand so the user can watch it learn instead of waiting hours. */
  onLearnNow?: () => void
  learning?: boolean
  notice?: string
  error?: string
  /** Show "Forget all" even when the visible list is empty (Undo history may still hold facts). */
  canForgetAll?: boolean
  /** Seed the search box. */
  initialQuery?: string
  /** Seed which fact is open for editing. */
  initialEditingId?: string
}

function MemorySection({
  memories,
  onForget,
  onForgetAll,
  onEdit,
  onLearnNow,
  learning = false,
  notice,
  error,
  canForgetAll = false,
  initialQuery = '',
  initialEditingId = '',
}: MemorySectionProps) {
  const [query, setQuery] = useState(initialQuery)
  const [editingId, setEditingId] = useState<string | null>(initialEditingId || null)
  // A seeded editor opens with the fact's own text, ready to change or cancel.
  const [draft, setDraft] = useState(
    initialEditingId ? memories.find((m) => m.id === initialEditingId)?.text ?? '' : ''
  )
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState('')
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)
  // The Edit button is unmounted while editing and remounted on close, so
  // remember the row and re-find the live button rather than holding a stale node.
  const editButtonsRef = useRef(new Map<string, HTMLButtonElement>())
  const lastEditIdRef = useRef<string | null>(null)
  const restoreEditFocus = useRef(false)

  const filtered = useMemo(() => filterMemories(memories, query), [memories, query])
  const searching = query.trim().length > 0

  const startEdit = (memory: SentinelMemory) => {
    setEditingId(memory.id)
    setDraft(memory.text)
    setEditError('')
  }
  const closeEdit = (restoreFocus: boolean) => {
    restoreEditFocus.current = restoreFocus
    setEditingId(null)
    setDraft('')
    setEditError('')
  }
  const cancelEdit = () => closeEdit(false)
  const cancelEditWithFocus = () => closeEdit(true)

  // Opening the editor puts the cursor in it; closing it (Cancel, Escape, or
  // a successful save) hands focus back to the Edit button that opened it —
  // otherwise focus drops to <body> when the textarea is unmounted.
  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus()
      return
    }
    if (restoreEditFocus.current) {
      restoreEditFocus.current = false
      const id = lastEditIdRef.current
      if (id) editButtonsRef.current.get(id)?.focus()
    }
  }, [editingId])

  // A unified-search jump lands on one fact: drop this section's own filter
  // if it is hiding that fact, then scroll to it and highlight it.
  const target = useSearchNavStore((state) => (state.target?.kind === 'memory' ? state.target : null))
  const { activeId, containerRef } = useSearchJump('memory')
  useEffect(() => {
    if (target && query !== '') {
      setQuery('')
      cancelEdit()
    }
  }, [target])
  const saveEdit = async (id: string) => {
    setSaving(true)
    setEditError('')
    let ok = false
    try {
      ok = await onEdit(id, draft)
    } catch {
      ok = false
    }
    setSaving(false)
    if (ok) {
      restoreEditFocus.current = true
      setEditingId(null)
      setDraft('')
    } else {
      setEditError("Couldn't save that edit. Try again.")
    }
  }

  return (
    <section
      ref={containerRef}
      aria-labelledby="sentinel-memories-title"
      data-testid="memory-section"
      className="ds-card p-5"
    >
      <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 id="sentinel-memories-title" className="section-title">
            What Sentinel remembers
          </h4>
          <p className="section-sub mt-1">
            Facts it keeps about you, so it stops asking twice — some you told it, some it
            worked out from how you actually use this PC. All stored only on this machine.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {onLearnNow && (
            <button
              type="button"
              onClick={onLearnNow}
              data-testid="memory-learn"
              className="ds-btn ds-btn-accent ds-btn-sm"
            >
              {learning ? 'Thinking…' : 'Learn from my habits'}
            </button>
          )}
          {canForgetAll && (
            <button
              type="button"
              onClick={onForgetAll}
              data-testid="memory-forget-all"
              className="ds-btn ds-btn-danger ds-btn-sm"
            >
              Forget all
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" data-testid="memory-error" className="mb-2.5 text-xs text-status-danger-ink">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-testid="memory-notice" className="mb-2.5 text-xs text-accent">
          {notice}
        </div>
      )}

      {memories.length === 0 ? (
        <div
          data-testid="memory-empty"
          className="ds-well border-dashed p-4 text-xs leading-relaxed text-secondary"
        >
          Nothing yet. Tell Sentinel something about you or your setup — &ldquo;my main drive
          is D&rdquo;, &ldquo;I hate apps that auto-start&rdquo; — and it&apos;ll keep it.
          It also works this out on its own over time from how you actually use the PC.
        </div>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-2.5">
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                cancelEdit()
              }}
              placeholder="Search what Sentinel remembers…"
              aria-label="Search memories"
              data-testid="memory-search"
              className="ds-input min-w-0 flex-1"
            />
            {searching && (
              <span
                role="status"
                data-testid="memory-match-count"
                className="shrink-0 font-mono text-xs tabular-nums text-muted"
              >
                {filtered.length} of {memories.length}
              </span>
            )}
          </div>

          {filtered.length === 0 ? (
            <div
              role="status"
              data-testid="memory-no-match"
              className="ds-well p-4 text-xs text-secondary"
            >
              No memories match &ldquo;{query.trim()}&rdquo;.
              <button
                type="button"
                onClick={() => setQuery('')}
                data-testid="memory-clear-search"
                className="ml-2 font-medium text-accent underline hover:text-accent-hover"
              >
                Clear search
              </button>
            </div>
          ) : (
            <div className="grid gap-2">
              {filtered.map((memory) => {
                const when = learnedOn(memory.createdAt)
                return (
                  <div
                    key={memory.id}
                    tabIndex={-1}
                    data-search-target={`memory:${memory.id}`}
                    data-testid="memory-item"
                    data-memory-id={memory.id}
                    data-highlighted={activeId === memory.id ? 'true' : undefined}
                    className={`ds-well px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-accent ${searchHighlightClass(activeId === memory.id)}`}
                  >
                    {editingId === memory.id ? (
                      <div className="space-y-2.5">
                        <textarea
                          ref={editInputRef}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              cancelEditWithFocus()
                            }
                          }}
                          rows={2}
                          maxLength={300}
                          aria-label={`Edit memory: ${memory.text}`}
                          data-testid="memory-edit-input"
                          className="ds-input resize-y bg-bg-panel"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={cancelEditWithFocus}
                            data-testid="memory-edit-cancel"
                            className="ds-btn ds-btn-secondary ds-btn-sm"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveEdit(memory.id)}
                            disabled={saving || !draft.trim()}
                            data-testid="memory-edit-save"
                            className="ds-btn ds-btn-primary ds-btn-sm"
                          >
                            {saving ? 'Saving…' : 'Save'}
                          </button>
                        </div>
                        {editError && (
                          <div role="alert" data-testid="memory-edit-error" className="text-xs text-status-danger-ink">
                            {editError}
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        <p className="text-sm text-primary" data-testid="memory-text">
                          {memory.text}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-xs text-muted" data-testid="memory-learned-at">
                            {memory.source === 'learned' ? 'Learned from your activity' : 'Learned'}
                            {when ? ` on ${when}` : ''}
                          </span>
                          <div className="flex shrink-0 gap-3 text-xs font-medium">
                            <button
                              type="button"
                              ref={(el) => {
                                if (el) editButtonsRef.current.set(memory.id, el)
                                else editButtonsRef.current.delete(memory.id)
                              }}
                              onClick={() => {
                                lastEditIdRef.current = memory.id
                                startEdit(memory)
                              }}
                              data-testid="memory-edit"
                              aria-label={`Edit memory: ${memory.text}`}
                              className="text-secondary transition hover:text-accent"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onForget(memory.id)}
                              data-testid="memory-forget"
                              aria-label={`Forget memory: ${memory.text}`}
                              className="text-secondary transition hover:text-status-danger-ink"
                            >
                              Forget
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <p
            className="mt-3 text-xs leading-relaxed text-muted"
            data-testid="memory-context-note"
          >
            Every memory here is sent to Sentinel&apos;s model as context when you talk to it —
            narrowed to what matters for that turn. It never leaves this PC otherwise, and
            forgetting it here removes it everywhere.
          </p>
        </>
      )}
    </section>
  )
}

export default memo(MemorySection)
