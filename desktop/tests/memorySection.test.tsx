import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import MemorySection, { filterMemories } from '../src/components/common/MemorySection'
import type { SentinelMemory } from '../src/vite-env'

const MANUAL_AT = Date.parse('2026-11-02T10:15:00Z')
const LEARNED_AT = Date.parse('2026-12-01T08:00:00Z')
const RECENT_AT = Date.parse('2026-12-05T22:45:00Z')

const memories: SentinelMemory[] = [
  { id: 'm-1', text: 'My main drive is D and it is nearly full', createdAt: MANUAL_AT, source: 'manual' },
  { id: 'm-2', text: 'I hate apps that auto-start', createdAt: LEARNED_AT, source: 'learned' },
  { id: 'm-3', text: 'Prefers dark mode in every application', createdAt: RECENT_AT },
]

/** Same formatter the section uses — asserts the shown date IS this memory's timestamp. */
const learnedOn = (at: number) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at)

function props(overrides: Partial<React.ComponentProps<typeof MemorySection>> = {}) {
  return {
    memories,
    onForget: vi.fn(),
    onForgetAll: vi.fn(),
    onEdit: vi.fn().mockResolvedValue(true),
    canForgetAll: true,
    ...overrides,
  }
}

describe('filterMemories — search over the audit list', () => {
  it('returns every memory for an empty or whitespace query', () => {
    expect(filterMemories(memories, '')).toEqual(memories)
    expect(filterMemories(memories, '   ')).toEqual(memories)
  })

  it('matches a PARTIAL word, ignoring case', () => {
    expect(filterMemories(memories, 'driv')).toEqual([memories[0]])
    expect(filterMemories(memories, 'DRIVE')).toEqual([memories[0]])
    expect(filterMemories(memories, 'auto-st')).toEqual([memories[1]])
    expect(filterMemories(memories, 'appli')).toEqual([memories[2]])
    expect(filterMemories(memories, 'plicat')).toEqual([memories[2]]) // inside "application"
  })

  it('matches a partial phrase anywhere in the text', () => {
    expect(filterMemories(memories, 'main dr')).toEqual([memories[0]])
    expect(filterMemories(memories, 'hate apps')).toEqual([memories[1]])
    expect(filterMemories(memories, 'nearly')).toEqual([memories[0]])
  })

  it('collapses extra whitespace in the query and the fact', () => {
    expect(filterMemories(memories, '  main   DRIVE  ')).toEqual([memories[0]])
    expect(
      filterMemories([{ id: 'x', text: 'Prefers  the   window on the left', createdAt: 1 }], 'the window')
    ).toEqual([expect.objectContaining({ id: 'x' })])
  })

  it('requires every word to match the SAME memory, and reports no match as empty', () => {
    expect(filterMemories(memories, 'main drive')).toEqual([memories[0]])
    expect(filterMemories(memories, 'drive dark')).toEqual([])
    expect(filterMemories(memories, 'zzz')).toEqual([])
  })
})

describe('MemorySection — see, search, and manage every stored memory', () => {
  it('lists each memory with when it was learned, how it got there, and per-item controls', () => {
    const html = renderToStaticMarkup(React.createElement(MemorySection, props()))
    const items = html.match(/data-testid="memory-item"/g) ?? []
    expect(items).toHaveLength(3)

    const learned = html.match(/data-testid="memory-learned-at"[^>]*>([^<]+)</g) ?? []
    expect(learned.join('|')).toContain(`Learned on ${learnedOn(MANUAL_AT)}`)
    expect(learned.join('|')).toContain(`Learned from your activity on ${learnedOn(LEARNED_AT)}`)
    // An entry written before we tracked its origin still shows its date.
    expect(learned.join('|')).toContain(`Learned on ${learnedOn(RECENT_AT)}`)

    // Every fact is individually editable and deletable, and none is hidden.
    expect(html.match(/data-testid="memory-edit"/g) ?? []).toHaveLength(3)
    expect(html.match(/data-testid="memory-forget"/g) ?? []).toHaveLength(3)
    for (const m of memories) {
      expect(html).toContain(m.text)
      expect(html).toContain(`data-memory-id="${m.id}"`)
    }
    expect(html).toContain('data-testid="memory-forget-all"')
    // The user is told what is actually sent where.
    expect(html).toContain('sent to Sentinel&#x27;s model as context')
    expect(html).not.toContain('role="alert"')
  })

  it('renders only partial-search matches, with a count of what was filtered out', () => {
    const html = renderToStaticMarkup(
      React.createElement(MemorySection, props({ initialQuery: 'auto-st' }))
    )
    expect(html).toContain('I hate apps that auto-start')
    expect(html).not.toContain('My main drive is D')
    expect(html).not.toContain('Prefers dark mode')
    expect(html).toContain('data-testid="memory-match-count"')
    expect(html).toMatch(/>1 of 3</)
    // The search box itself keeps the query that produced the list.
    expect(html).toContain('value="auto-st"')
  })

  it('offers a way out when nothing matches, and an empty state when nothing is stored', () => {
    const none = renderToStaticMarkup(React.createElement(MemorySection, props({ initialQuery: 'zzz' })))
    expect(none).toContain('No memories match')
    expect(none).toContain('data-testid="memory-clear-search"')
    expect(none).not.toContain('data-testid="memory-item"')

    const empty = renderToStaticMarkup(
      React.createElement(MemorySection, props({ memories: [], canForgetAll: false }))
    )
    expect(empty).toContain('data-testid="memory-empty"')
    expect(empty).toContain('Nothing yet')
    expect(empty).not.toContain('data-testid="memory-search"')
    expect(empty).not.toContain('data-testid="memory-forget-all"')
  })

  it('opens a fact for editing with its text, ready to save or cancel', async () => {
    const onEdit = vi.fn().mockResolvedValue(false)
    const html = renderToStaticMarkup(
      React.createElement(
        MemorySection,
        props({ memories: [memories[0]], onEdit, initialEditingId: memories[0].id })
      )
    )
    expect(html).toContain('data-testid="memory-edit-input"')
    expect(html).toContain('aria-label="Edit memory: My main drive is D and it is nearly full"')
    // Ready to save (the draft starts from the fact's own text), or bail out.
    expect(html).toContain('data-testid="memory-edit-save"')
    expect(html).toContain('data-testid="memory-edit-cancel"')
    expect(html).not.toContain('disabled=""')
    expect(onEdit).not.toHaveBeenCalled()
  })
})