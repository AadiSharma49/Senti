/**
 * Accessibility behaviour of the dashboard's dynamic surfaces — the things a
 * screen-reader or keyboard user only sees if the component gets it right:
 *
 *   1. content that appears after a click (pairing token, copy feedback,
 *      validation errors) is announced rather than dropped in silently,
 *   2. the destructive confirmations can be opened, operated, and cancelled
 *      from the keyboard, with focus landing somewhere sensible each time.
 *
 * Run: npm run test:a11y (from dashboard/)
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createDomHarness, importDashboard } from '../security/harness.mjs'

const DevicesManager = (await importDashboard('components/DevicesManager.tsx')).default
const AccountDangerZone = (await importDashboard('components/AccountDangerZone.tsx')).default

const button = (root, label) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim().includes(label))

const statusRegions = (root) => [...root.querySelectorAll('[role="status"]')]

describe('dynamically appearing content is announced', () => {
  it('puts the one-time pairing token and the copy confirmation in a status region', async () => {
    const dom = await createDomHarness()
    try {
      Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {} },
      })
      dom.setFetch(async (_path, init) =>
        init?.method === 'POST'
          ? { ok: true, json: async () => ({ token: 'tok_abc123' }) }
          : { ok: true, json: async () => [] }
      )

      await dom.render(dom.React.createElement(DevicesManager))
      await dom.flush()

      // The announcement region exists (empty) before anything happens.
      const region = () => statusRegions(dom.container).find((el) => el.classList.contains('sr-only'))
      const persistent = region()
      assert.ok(persistent, 'a persistent status region must be mounted up front')
      assert.equal(persistent.getAttribute('aria-live'), 'polite')
      assert.equal(persistent.textContent, '')

      await dom.click(button(dom.container, 'Link a device'))
      await dom.flush()

      // Same node, new text: the token's arrival is announced, not silent.
      assert.equal(region(), persistent, 'the status region must persist, not be re-created')
      assert.match(persistent.textContent, /Pairing token created/)
      // The secret itself stays in the document as real text to copy.
      assert.ok(
        [...dom.container.querySelectorAll('code')].some((el) => el.textContent === 'tok_abc123')
      )

      await dom.click(button(dom.container, 'Copy'))
      await dom.flush()

      assert.equal(region(), persistent)
      assert.match(persistent.textContent, /Token copied to clipboard\./)
      assert.equal(persistent.getAttribute('role'), 'status')
    } finally {
      await dom.cleanup()
    }
  })

  it('announces account-deletion failures through role="alert"', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'Account deletion is disabled on this server.' }),
      }))

      await dom.render(dom.React.createElement(AccountDangerZone, { clerkEnabled: true }))
      await dom.flush()

      await dom.click(button(dom.container, 'Delete account'))
      const form = dom.container.querySelector('#danger-zone-delete-panel')
      assert.ok(form)

      const input = dom.container.querySelector(
        'input[aria-label="Type DELETE to confirm account deletion"]'
      )
      await dom.type(input, 'DELETE')
      await dom.submit(form)
      await dom.flush()

      const alert = dom.container.querySelector('[role="alert"]')
      assert.ok(alert, 'a failed deletion must land in an alert region')
      assert.match(alert.textContent, /disabled on this server/)
    } finally {
      await dom.cleanup()
    }
  })
})

describe('keyboard operation of the confirmations', () => {
  it('opens the delete confirmation, escapes it, and returns focus to its trigger', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async () => ({ ok: true, json: async () => ({}) }))
      await dom.render(dom.React.createElement(AccountDangerZone, { clerkEnabled: true }))
      await dom.flush()

      const openBtn = button(dom.container, 'Delete account')
      assert.equal(openBtn.getAttribute('aria-expanded'), 'false')
      assert.equal(openBtn.getAttribute('aria-controls'), 'danger-zone-delete-panel')

      await dom.click(openBtn)

      // Disclosure state flips, focus moves into the panel (onto Cancel),
      // and the panel names itself.
      assert.equal(openBtn.getAttribute('aria-expanded'), 'true')
      const panel = dom.container.querySelector('#danger-zone-delete-panel')
      assert.ok(panel)
      // A named <form> already exposes the role="form" landmark; an explicit
      // role="group" is not allowed on <form> (axe: aria-allowed-role).
      assert.equal(panel.tagName, 'FORM')
      assert.equal(panel.getAttribute('aria-label'), 'Confirm account deletion')
      assert.equal(
        dom.document.activeElement?.textContent?.trim(),
        'Cancel',
        'focus must move into the confirmation when it opens'
      )

      // Escape closes it from anywhere and hands focus back.
      await dom.pressKey(panel, 'Escape')
      assert.equal(dom.container.querySelector('#danger-zone-delete-panel'), null)
      assert.equal(
        dom.document.activeElement,
        openBtn,
        'focus must return to the button that opened the confirmation'
      )

      // Tab away from the trigger and Escape still closes the reopened panel:
      // the listener is not tied to focus being inside it.
      await dom.click(openBtn)
      assert.ok(dom.container.querySelector('#danger-zone-delete-panel'))
      await dom.pressKey(dom.document.body, 'Escape')
      assert.equal(
        dom.container.querySelector('#danger-zone-delete-panel'),
        null,
        'Escape must work regardless of where focus currently is'
      )
      assert.equal(dom.document.activeElement, openBtn)
    } finally {
      await dom.cleanup()
    }
  })

  it('moves focus to "Link a device" after a removal, instead of dropping it on <body>', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async (_path, init) => {
        if (init?.method === 'DELETE') return { ok: true, json: async () => ({}) }
        if (init?.method === 'POST') return { ok: true, json: async () => ({ token: 'tok_new' }) }
        return {
          ok: true,
          json: async () => [
            {
              id: 'dev_1',
              name: 'Studio Desktop',
              os: 'Windows',
              status: 'online',
              linked: true,
              lastSeen: new Date().toISOString(),
            },
          ],
        }
      })

      await dom.render(dom.React.createElement(DevicesManager))
      await dom.flush()

      await dom.click(button(dom.container, 'Remove'))
      const confirm = dom.container.querySelector('div[role="group"]')
      assert.ok(confirm)
      await dom.click(button(confirm, 'Remove device'))
      await dom.flush()

      assert.equal(
        dom.document.activeElement?.textContent?.trim(),
        'Link a device',
        'focus must land on the next useful control after the row disappears'
      )
    } finally {
      await dom.cleanup()
    }
  })
})
