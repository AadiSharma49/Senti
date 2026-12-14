// @vitest-environment jsdom
/**
 * The search box as a user drives it: typing shows grouped results from all
 * three sources, choosing one jumps to the item (which is scrolled into
 * view, highlighted and focused), and fast typing causes one search.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UnifiedSearch from '../src/components/common/UnifiedSearch'
import ConversationHistory from '../src/components/common/ConversationHistory'
import PrivacyLog from '../src/components/common/PrivacyLog'
import MemorySection from '../src/components/common/MemorySection'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useClipboardContextStore } from '../src/state/clipboardContextStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { useSearchNavStore } from '../src/state/searchNavStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { SEARCH_DEBOUNCE_MS } from '../src/services/unifiedSearch'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const memories = [
  { id: 'm-drive', text: 'My main drive is D and it is nearly full', createdAt: 1_000 },
  { id: 'm-aurora', text: 'I lead the Aurora project', createdAt: 2_000 },
]

const turns = [
  { id: 't1', conversationId: 'c1', role: 'user' as const, text: 'Open the aurora plan', at: 3_000 },
  { id: 't2', conversationId: 'c1', role: 'assistant' as const, text: 'Opening it now.', at: 3_001 },
]

const hit = (kind: string, target: string) =>
  document.querySelector<HTMLButtonElement>(`[data-search-hit][data-kind="${kind}"][data-target="${target}"]`)

const groupLabels = () =>
  [...document.querySelectorAll('[data-testid="unified-search-results"] [role="group"]')].map(
    (group) => group.getAttribute('aria-label')
  )

let container: HTMLDivElement
let root: Root
const scrolled: unknown[] = []

const type = async (value: string) => {
  const input = document.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 170))
  })
}

beforeEach(() => {
  localStorage.clear()
  useSettingsStore.setState({ conversationHistory: true })
  useConversationLogStore.setState({ turns, error: '' })
  useActionLogStore.setState({
    entries: [
      { id: 'a1', ts: 4_000, action: 'open_app', label: 'Open application', target: 'Aurora', source: 'voice', status: 'executed', outcome: 'Opening Aurora.' },
    ],
  })
  useClipboardContextStore.setState({
    history: [
      { id: 'k1', ts: 4_500, status: 'executed', reference: 'this', request: 'what does this say', outcome: 'prepared', chars: 9, truncated: false, preview: 'aurora notes' },
    ],
  })
  useSearchNavStore.setState({ target: null })
  scrolled.length = 0
  // jsdom has no layout; record scroll requests instead of performing them.
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this)
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
})

describe('unified search box', () => {
  it('does no search until typing pauses, then shows matches from every source grouped by type', async () => {
    await act(async () => {
      root.render(<UnifiedSearch memories={memories} />)
    })

    // A word typed one key at a time: nothing is searched until typing pauses.
    for (let length = 1; length <= 'Aurora'.length; length++) await type('Aurora'.slice(0, length))
    expect(document.querySelector('[data-testid="unified-search-results"]')).toBeNull()

    await settle()

    expect(groupLabels()).toEqual(['Conversations', 'Memories', 'Privacy log'])
    expect(hit('conversation', 't1')).not.toBeNull()
    expect(hit('memory', 'm-aurora')).not.toBeNull()
    // Both the action audit and the clipboard read for that word.
    expect(hit('privacy', 'action:a1')).not.toBeNull()
    expect(hit('privacy', 'clipboard:k1')).not.toBeNull()

    // The user is told how many matches there are and where.
    const status = document.querySelector('[data-testid="unified-search-status"]')!
    expect(status.getAttribute('role')).toBe('status')
    expect(status.textContent).toMatch(/4 matches: 1 in conversations, 1 in memories, 2 in privacy log entries/)
    // Matched words are marked in the preview.
    expect(hit('memory', 'm-aurora')!.querySelector('mark')?.textContent).toBe('Aurora')
  })

  it('waits for a pause in typing, then searches once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => {
        root.render(<UnifiedSearch memories={memories} />)
      })
      for (let length = 1; length <= 'aurora'.length; length++) {
        await type('aurora'.slice(0, length))
        if (length < 'aurora'.length) {
          await act(async () => {
            vi.advanceTimersByTime(30)
          })
        }
      }
      // Six keys with only short gaps: still nothing, because the pause never came.
      expect(document.querySelector('[data-testid="unified-search-results"]')).toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1)
      })
      expect(document.querySelector('[data-testid="unified-search-results"]')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      expect(hit('conversation', 't1')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('jumps to the chosen memory: scrolled into view, highlighted and focused', async () => {
    await act(async () => {
      root.render(
        <>
          <UnifiedSearch memories={memories} />
          <MemorySection
            memories={memories}
            onForget={() => {}}
            onForgetAll={() => {}}
            onEdit={() => true}
          />
        </>
      )
    })

    await type('drive')
    await settle()
    expect(hit('memory', 'm-drive')).not.toBeNull()

    await act(async () => {
      hit('memory', 'm-drive')!.click()
    })
    // The jump is published for whichever section owns the item.
    expect(useSearchNavStore.getState().target).toMatchObject({ kind: 'memory', id: 'm-drive' })

    // Let the section find the item.
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    }

    const item = document.querySelector<HTMLElement>('[data-search-target="memory:m-drive"]')!
    expect(item).not.toBeNull()
    expect(item.getAttribute('data-highlighted')).toBe('true')
    expect(scrolled).toContain(item)
    expect(document.activeElement).toBe(item)

    // The results closed, so the jumped-to item is what is on screen.
    expect(document.querySelector('[data-testid="unified-search-results"]')).toBeNull()
    expect(document.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!.value).toBe('')
  })

  it('jumps to a conversation turn and to a privacy log entry the same way', async () => {
    await act(async () => {
      root.render(
        <>
          <UnifiedSearch memories={memories} />
          <ConversationHistory />
          <PrivacyLog />
        </>
      )
    })

    await type('aurora')
    await settle()
    expect(hit('conversation', 't1')).not.toBeNull()
    expect(hit('privacy', 'action:a1')).not.toBeNull()

    await act(async () => {
      hit('conversation', 't1')!.click()
    })
    expect(document.querySelector('[data-search-target="conversation:t1"]')).not.toBeNull()

    await type('aurora')
    await settle()
    await act(async () => {
      hit('privacy', 'action:a1')!.click()
    })
    expect(useSearchNavStore.getState().target).toMatchObject({ kind: 'privacy', id: 'action:a1' })
    expect(document.querySelector('[data-search-target="privacy:action:a1"]')).not.toBeNull()
  })

  it('clears on Escape without closing the Control Center, and says when nothing matches', async () => {
    await act(async () => {
      root.render(<UnifiedSearch memories={memories} />)
    })

    await type('nothinglikethis')
    await settle()
    expect(document.querySelector('[data-testid="unified-search-status"]')!.textContent).toMatch(/No matches/)
    expect(document.querySelector('[data-testid="unified-search-results"]')).toBeNull()

    const input = document.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!
    // While the box has text it asks the panel to leave Escape to it.
    expect(input.hasAttribute('data-keep-open-on-escape')).toBe(true)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!.value).toBe('')
    // Empty box: Escape is the Control Center's again.
    expect(input.hasAttribute('data-keep-open-on-escape')).toBe(false)
  })
})
