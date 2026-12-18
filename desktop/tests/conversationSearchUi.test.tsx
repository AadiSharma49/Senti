// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UnifiedSearch from '../src/components/common/UnifiedSearch'
import ConversationHistory from '../src/components/common/ConversationHistory'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { useSearchNavStore } from '../src/state/searchNavStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { CONVERSATION_SEARCH_PATH } from '../src/services/conversationSearch'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}))

vi.mock('../src/services/api', () => ({ api: apiMock }))

const BASE_TIME = new Date(2026, 11, 12, 10, 30, 0, 0).getTime()

const turns = [
  {
    id: 't-updater-u',
    conversationId: 'c-1',
    role: 'user' as const,
    text: 'How does the auto-updater work?',
    at: BASE_TIME,
  },
  {
    id: 't-updater-a',
    conversationId: 'c-1',
    role: 'assistant' as const,
    text: 'Sentinel checks signed GitHub releases automatically.',
    at: BASE_TIME + 1_000,
  },
  {
    id: 't-focus-u',
    conversationId: 'c-2',
    role: 'user' as const,
    text: 'Turn on focus mode during VS Code sessions.',
    at: BASE_TIME + 60_000,
  },
  {
    id: 't-focus-a',
    conversationId: 'c-2',
    role: 'assistant' as const,
    text: 'Focus mode automatically pauses unsolicited alerts while you code.',
    at: BASE_TIME + 61_000,
  },
]

let container: HTMLDivElement
let root: Root

const typeAndSettle = async (value: string) => {
  const input = document.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 170))
  })
}

beforeEach(() => {
  apiMock.mockReset()
  localStorage.clear()
  useSettingsStore.setState({ conversationHistory: true })
  useConversationLogStore.setState({ turns, error: '' })
  useSearchNavStore.setState({ target: null })
  Element.prototype.scrollIntoView = function () {}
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

describe('UnifiedSearch — conversation privacy & rough-meaning search', () => {
  it('tells the user when conversation logging is disabled instead of silently returning nothing', async () => {
    useSettingsStore.setState({ conversationHistory: false })
    await act(async () => {
      root.render(<UnifiedSearch memories={[]} />)
    })

    await typeAndSettle('auto-updater')

    // Does not silently return conversation hits or hide the disabled state.
    expect(document.querySelector('[data-search-hit][data-kind="conversation"]')).toBeNull()
    expect(document.querySelector('[data-testid="unified-search-meaning-btn"]')).toBeNull()

    const notice = document.querySelector('[data-testid="unified-search-history-off"]')
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toMatch(/Conversation history is turned off/i)

    const status = document.querySelector('[data-testid="unified-search-status"]')
    expect(status!.textContent).toMatch(/Conversation history is turned off/i)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('keeps typing strictly local and runs capped rough-meaning search only when the user clicks the button', async () => {
    apiMock.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ids: ['t-focus-u'], usedLlm: true },
    })

    await act(async () => {
      root.render(
        <>
          <UnifiedSearch memories={[]} />
          <ConversationHistory />
        </>,
      )
    })

    await typeAndSettle('stop interruptions while coding')
    // Typing alone never touches the network.
    expect(apiMock).not.toHaveBeenCalled()

    const btn = document.querySelector<HTMLButtonElement>('[data-testid="unified-search-meaning-btn"]')
    expect(btn).not.toBeNull()

    await act(async () => {
      btn!.click()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(apiMock).toHaveBeenCalledTimes(1)
    expect(apiMock).toHaveBeenCalledWith(
      CONVERSATION_SEARCH_PATH,
      expect.objectContaining({ method: 'POST' }),
    )

    const hit = document.querySelector<HTMLButtonElement>('[data-testid="unified-search-meaning-hit"]')
    expect(hit).not.toBeNull()
    expect(hit!.textContent).toContain('focus mode')
    expect(hit!.textContent).toContain('pauses unsolicited alerts')

    // Clicking the meaning hit jumps straight to the turn in ConversationHistory.
    await act(async () => {
      hit!.click()
    })
    expect(useSearchNavStore.getState().target).toMatchObject({
      kind: 'conversation',
      id: 't-focus-u',
    })
  })
})
