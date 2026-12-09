import React, { memo, useMemo, useState } from 'react'
import type { SentinelMemory } from '../../vite-env'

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

  const filtered = useMemo(() => filterMemories(memories, query), [memories, query])
  const searching = query.trim().length > 0

  const startEdit = (memory: SentinelMemory) => {
    setEditingId(memory.id)
    setDraft(memory.text)
    setEditError('')
  }
  const cancelEdit = () => {
    setEditingId(null)
    setDraft('')
    setEditError('')
  }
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
      setEditingId(null)
      setDraft('')
    } else {
      setEditError("Couldn't save that edit. Try again.")
    }
  }

  return (
    <section aria-labelledby="sentinel-memories-title" data-testid="memory-section">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 id="sentinel-memories-title" className="section-title">
            What Sentinel remembers
          </h4>
          <p className="section-sub">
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
              className="rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent hover:bg-accent/20"
            >
              {learning ? 'Thinking…' : 'Learn from my habits'}
            </button>
          )}
          {canForgetAll && (
            <button
              type="button"
              onClick={onForgetAll}
              data-testid="memory-forget-all"
              className="rounded-full border border-red-400/30 px-3 py-1 text-xs text-red-300 hover:bg-red-500/10"
            >
              Forget all
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" data-testid="memory-error" className="mb-2 text-xs text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-testid="memory-notice" className="mb-2 text-xs text-accent">
          {notice}
        </div>
      )}

      {memories.length === 0 ? (
        <div
          data-testid="memory-empty"
          className="rounded-2xl border border-white/10 bg-white/5 p-4 text-xs text-white/45"
        >
          Nothing yet. Tell Sentinel something about you or your setup — &ldquo;my main drive
          is D&rdquo;, &ldquo;I hate apps that auto-start&rdquo; — and it&apos;ll keep it.
          It also works this out on its own over time from how you actually use the PC.
        </div>
      ) : (
        <>
          <div className="mb-2.5 flex items-center gap-2">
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
              className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-sm text-white outline-none focus:border-accent/60"
            />
            {searching && (
              <span
                data-testid="memory-match-count"
                className="shrink-0 text-[0.7rem] tabular-nums text-white/45"
              >
                {filtered.length} of {memories.length}
              </span>
            )}
          </div>

          {filtered.length === 0 ? (
            <div
              data-testid="memory-no-match"
              className="rounded-2xl border border-white/10 bg-white/5 p-4 text-xs text-white/45"
            >
              No memories match &ldquo;{query.trim()}&rdquo;.
              <button
                type="button"
                onClick={() => setQuery('')}
                data-testid="memory-clear-search"
                className="ml-2 underline hover:text-white/80"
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
                    data-testid="memory-item"
                    data-memory-id={memory.id}
                    className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3"
                  >
                    {editingId === memory.id ? (
                      <div className="space-y-2">
                        <textarea
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              cancelEdit()
                            }
                          }}
                          rows={2}
                          maxLength={300}
                          aria-label={`Edit memory: ${memory.text}`}
                          data-testid="memory-edit-input"
                          className="w-full resize-y rounded-lg border border-white/15 bg-black/30 px-2.5 py-2 text-sm text-white outline-none focus:border-accent/60"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={cancelEdit}
                            data-testid="memory-edit-cancel"
                            className="rounded-full border border-white/20 bg-white/5 px-3 py-1 text-xs text-white/85 hover:bg-white/10"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveEdit(memory.id)}
                            disabled={saving || !draft.trim()}
                            data-testid="memory-edit-save"
                            className="rounded-full bg-accent px-3.5 py-1 text-xs font-semibold text-black hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {saving ? 'Saving…' : 'Save'}
                          </button>
                        </div>
                        {editError && (
                          <div role="alert" data-testid="memory-edit-error" className="text-xs text-red-300">
                            {editError}
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        <p className="text-sm text-white/85" data-testid="memory-text">
                          {memory.text}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[0.7rem] text-white/45" data-testid="memory-learned-at">
                            {memory.source === 'learned' ? 'Learned from your activity' : 'Learned'}
                            {when ? ` on ${when}` : ''}
                          </span>
                          <div className="flex shrink-0 gap-3 text-xs">
                            <button
                              type="button"
                              onClick={() => startEdit(memory)}
                              data-testid="memory-edit"
                              aria-label={`Edit memory: ${memory.text}`}
                              className="text-white/50 hover:text-accent"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onForget(memory.id)}
                              data-testid="memory-forget"
                              aria-label={`Forget memory: ${memory.text}`}
                              className="text-white/50 hover:text-red-300"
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
            className="mt-3 text-[0.7rem] leading-relaxed text-white/40"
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