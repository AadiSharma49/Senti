// @vitest-environment jsdom
/**
 * The Control Center mounts with search and the history sections, in a real
 * DOM — the one place all of the new pieces are wired together.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import SettingsPanel from '../src/components/common/SettingsPanel'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  useSettingsStore.setState({ setupCompleted: true, conversationHistory: true })
  useConversationLogStore.setState({
    turns: [{ id: 't1', conversationId: 'c1', role: 'user', text: 'Where is the aurora draft', at: 1 }],
    error: '',
  })
  useActionLogStore.setState({
    entries: [{ id: 'a1', ts: 2, action: 'open_app', label: 'Open application', target: 'Aurora', source: 'voice', status: 'executed', outcome: 'Opening Aurora.' }],
  })
  Element.prototype.scrollIntoView = function () {}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useUiStore.setState({ settingsOpen: true })
  await act(async () => {
    root.render(<SettingsPanel />)
  })
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  useUiStore.setState({ settingsOpen: false })
})

const search = async (value: string) => {
  const input = container.querySelector<HTMLInputElement>('[data-testid="unified-search-input"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 170))
  })
}

it('shows search above the conversation history, privacy log and memories', () => {
  // jsdom has no layout; compare document order instead.
  const positions = ['unified-search', 'conversation-history', 'privacy-log', 'memory-section'].map(
    (id) => Array.from(container.querySelectorAll('[data-testid]')).indexOf(container.querySelector(`[data-testid="${id}"]`)!)
  )
  expect(positions).toEqual([...positions].sort((a, b) => a - b))

  expect(container.querySelector('[data-testid="conversation-turn"]')?.textContent).toContain('Where is the aurora draft')
  expect(container.querySelector('[data-testid="privacy-log-entry"]')?.textContent).toContain('Opening Aurora.')
  expect(container.querySelector('[data-testid="memory-section"]')).not.toBeNull()
})

it('searches what those sections show and jumps to the conversation turn inside the panel', async () => {
  await search('aurora')
  const hit = container.querySelector<HTMLButtonElement>('[data-search-hit][data-kind="conversation"]')
  expect(hit).not.toBeNull()

  await act(async () => {
    hit!.click()
  })
  const turn = container.querySelector<HTMLElement>('[data-search-target="conversation:t1"]')!
  expect(turn.getAttribute('data-highlighted')).toBe('true')
  expect(document.activeElement).toBe(turn)
  expect(container.querySelector('[data-testid="unified-search-results"]')).toBeNull()
})
