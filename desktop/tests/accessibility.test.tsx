// @vitest-environment jsdom
/**
 * Accessibility behaviour that only shows up in a real DOM: keyboard-only
 * completion of a whole confirm-and-run action flow, the focus trap and
 * focus return around the confirmation dialog, and live regions that are
 * already mounted before their text changes (so screen readers announce
 * dynamically appearing content instead of it landing silently).
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import StatusMessage from '../src/components/common/StatusMessage'
import { runAction } from '../src/services/actions'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useSettingsStore } from '../src/state/settingsStore'

// React 18 wants this set before any act() call in a non-browser environment.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MODAL = '[data-testid="action-confirmation-modal"]'

let container: HTMLDivElement
let root: Root
let opener: HTMLButtonElement

/** Drain microtasks inside act() until the confirmation prompt is on screen. */
const flushUntil = async (predicate: () => boolean) => {
  for (let i = 0; i < 40 && !predicate(); i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

const dialog = () => document.querySelector<HTMLElement>(MODAL)
const denyButton = () => document.querySelector<HTMLButtonElement>('[data-testid="action-confirm-deny"]')
const allowButton = () => document.querySelector<HTMLButtonElement>('[data-testid="action-confirm-allow"]')

const press = (key: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))

beforeEach(() => {
  localStorage.clear()
  useActionLogStore.setState({ entries: [] })
  useSettingsStore.setState({
    confirmActions: true,
    permissions: { ...useSettingsStore.getState().permissions, openApps: true },
  })
  useActionConfirmStore.getState().resetConfirmations()

  // The renderer-side input gate normally lives in the Electron bridge; a
  // keyboard approval must still work when the bridge answers immediately.
  ;(window as unknown as { senti: Record<string, unknown> }).senti = {
    hudShow: async () => {},
    hudHide: async () => {},
    setHudInteractive: () => {},
    beginActionConfirmationInput: async () => true,
    isActionConfirmationInputHeld: () => true,
    endActionConfirmationInput: async () => {},
    openApp: async (name: string) => ({ ok: true, label: name, focused: false }),
  }
  if (typeof window.crypto.randomUUID !== 'function') {
    window.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(Date.now()).padStart(12, '0')}`
  }

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  opener = document.createElement('button')
  opener.textContent = 'Ask Sentinel'
  document.body.appendChild(opener)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  opener.remove()
  useActionConfirmStore.getState().resetConfirmations()
})

describe('keyboard-only action flow', () => {
  it('runs a confirmed desktop action end to end using only Tab and Enter', async () => {
    await act(async () => {
      root.render(<ActionConfirmationModal />)
    })
    opener.focus()

    let outcome: Promise<string | null> | undefined
    await act(async () => {
      outcome = runAction({ name: 'open_app', args: { name: 'Notepad' } }, 'voice')
    })
    await flushUntil(() => dialog() !== null)

    // The prompt announces itself: modal alertdialog with a real name.
    const prompt = dialog()!
    expect(prompt.getAttribute('role')).toBe('alertdialog')
    expect(prompt.getAttribute('aria-modal')).toBe('true')
    const title = document.getElementById('senti-action-confirm-title')
    expect(title?.textContent).toBe('Open application')
    expect(prompt.getAttribute('aria-labelledby')).toBe('senti-action-confirm-title')
    // The description carries the specifics of what is about to run.
    expect(document.getElementById('senti-action-confirm-desc')?.textContent).toBe(
      'Open application "Notepad"'
    )

    // Focus lands on the safe choice, never on the approval.
    expect(document.activeElement).toBe(denyButton())

    // Tab cycles inside the dialog instead of escaping into the app behind.
    press('Tab')
    expect(document.activeElement).toBe(allowButton())
    press('Tab')
    expect(document.activeElement).toBe(denyButton())
    press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(allowButton())

    await flushUntil(() => allowButton()?.disabled === false)

    // Enter on the focused button. jsdom has no default keyboard activation
    // for buttons, so the keydown is dispatched and the activation follows.
    const allow = allowButton()!
    allow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await act(async () => {
      allow.click()
    })

    let text: string | null = null
    await act(async () => {
      text = await outcome!
    })

    // The action really ran, and the run is in the audit log.
    expect(text).toBe('Opening Notepad.')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'open_app',
      status: 'executed',
      source: 'voice',
    })

    // Dialog gone, and focus went back to the control that opened it.
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('cancels with Escape, without running the action, and returns focus', async () => {
    await act(async () => {
      root.render(<ActionConfirmationModal />)
    })
    opener.focus()

    let outcome: Promise<string | null> | undefined
    await act(async () => {
      outcome = runAction({ name: 'open_app', args: { name: 'Notepad' } }, 'voice')
    })
    await flushUntil(() => dialog() !== null)
    expect(document.activeElement).toBe(denyButton())

    press('Escape')

    let text: string | null = null
    await act(async () => {
      text = await outcome!
    })

    expect(text).toBe('Cancelled — I did not run that action.')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'open_app',
      status: 'rejected',
      reason: 'user-cancelled',
    })
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})

describe('dynamic content is announced', () => {
  it('keeps one persistent role="status" region and only changes its text', async () => {
    const view = (message: string) => <StatusMessage message={message} testId="demo-status" />
    await act(async () => {
      root.render(view(''))
    })

    const region = container.querySelector<HTMLElement>('[data-testid="demo-status"]')
    expect(region).not.toBeNull()
    expect(region!.getAttribute('role')).toBe('status')
    expect(region!.getAttribute('aria-live')).toBe('polite')
    // Empty while idle: the region exists before there is anything to say,
    // which is what makes the later change audible.
    expect(region!.textContent).toBe('')

    await act(async () => {
      root.render(view('Paired.'))
    })

    const after = container.querySelector<HTMLElement>('[data-testid="demo-status"]')
    expect(after).toBe(region)
    expect(after!.textContent).toBe('Paired.')

    // And it is the same node a second time, not a re-created one.
    await act(async () => {
      root.render(view('Paired twice.'))
    })
    expect(container.querySelector('[data-testid="demo-status"]')).toBe(region)
  })

  it('exposes the confirmation prompt as a named alertdialog the moment it appears', async () => {
    await act(async () => {
      root.render(<ActionConfirmationModal />)
    })
    expect(dialog()).toBeNull()

    await act(async () => {
      void runAction({ name: 'open_app', args: { name: 'Notepad' } }, 'voice')
    })
    await flushUntil(() => dialog() !== null)

    const prompt = dialog()!
    expect(prompt.getAttribute('role')).toBe('alertdialog')
    expect(prompt.getAttribute('aria-labelledby')).toBe('senti-action-confirm-title')
    expect(document.getElementById('senti-action-confirm-title')?.textContent).toBe(
      'Open application'
    )
    expect(document.getElementById('senti-action-confirm-desc')?.textContent).toBe(
      'Open application "Notepad"'
    )
    // The status line inside it is a polite live region too.
    expect(prompt.querySelector('[role="status"]')).not.toBeNull()

    useActionConfirmStore.getState().resetConfirmations()
  })
})
