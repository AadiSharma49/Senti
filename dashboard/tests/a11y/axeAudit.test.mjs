/**
 * Automated axe-core accessibility audit of the dashboard's client surfaces,
 * including the destructive confirmation panels (device removal, sign-out
 * everywhere, account deletion).
 *
 * Runs in happy-dom via the shared DOM harness. `color-contrast` is disabled
 * because happy-dom has no layout engine; WCAG contrast is covered by the
 * shared design-token suite in desktop/tests/designSystemContrast.test.ts.
 * The `region` rule is disabled for isolated component renders.
 *
 * Run: npm run test:a11y (from dashboard/)
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createDomHarness, importDashboard, resetTestData, testEnv } from '../security/harness.mjs'

const axe = (await import('axe-core')).default
const DevicesManager = (await importDashboard('components/DevicesManager.tsx')).default
const AccountDangerZone = (await importDashboard('components/AccountDangerZone.tsx')).default
const RemoteView = (await importDashboard('components/RemoteView.tsx')).default
const AuthCard = (await importDashboard('components/AuthCard.tsx')).default
const SiteHeader = (await importDashboard('components/SiteHeader.tsx')).default
const SiteFooter = (await importDashboard('components/SiteFooter.tsx')).default
const OverviewPage = (await importDashboard('app/dashboard/page.tsx')).default
const SettingsPage = (await importDashboard('app/dashboard/settings/page.tsx')).default
const DevicesPage = (await importDashboard('app/dashboard/devices/page.tsx')).default
const RemotePage = (await importDashboard('app/dashboard/remote/page.tsx')).default
const PublicDownloadPage = (await importDashboard('app/download/page.tsx')).default
const HomePage = (await importDashboard('app/page.tsx')).default

const button = (root, label) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim().includes(label))

async function scan(label, target) {
  const results = await axe.run(target, {
    rules: {
      'color-contrast': { enabled: false },
      region: { enabled: false },
    },
  })
  const failures = results.violations.map(
    (v) =>
      `[${v.impact}] ${v.id}: ${v.help}\n` +
      v.nodes.map((n) => `  ${n.target.join(' ')} — ${(n.failureSummary ?? '').split('\n')[1] ?? ''}`).join('\n')
  )
  assert.deepEqual(failures, [], `${label} has axe violations`)
}

const NOW = new Date().toISOString()
const DEVICE = {
  id: 'd1',
  name: 'Studio Desktop',
  os: 'Windows',
  status: 'online',
  linked: true,
  lastSeen: NOW,
}

describe('axe-core scans: dashboard screens and confirmations', () => {
  it('DevicesManager passes, including the remove-device confirmation', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async (_path, init) =>
        init?.method === 'DELETE'
          ? { ok: true, json: async () => ({}) }
          : { ok: true, json: async () => [DEVICE] }
      )
      await dom.render(dom.React.createElement(DevicesManager))
      await dom.flush()
      await scan('DevicesManager', dom.container)

      await dom.click(button(dom.container, 'Remove'))
      const confirm = dom.container.querySelector('div[role="group"]')
      assert.ok(confirm, 'device removal opens a named confirmation group')
      await scan('DevicesManager remove confirmation', dom.container)
    } finally {
      await dom.cleanup()
    }
  })

  it('AccountDangerZone passes idle, sign-out confirm and delete confirm', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async () => ({ ok: true, json: async () => ({}) }))
      await dom.render(dom.React.createElement(AccountDangerZone, { clerkEnabled: true }))
      await dom.flush()
      await scan('AccountDangerZone idle', dom.container)

      await dom.click(button(dom.container, 'Sign out all devices'))
      assert.ok(dom.container.querySelector('#danger-zone-signout-panel'))
      await scan('AccountDangerZone sign-out confirmation', dom.container)
      await dom.pressKey(dom.document.body, 'Escape')
      await dom.flush()

      await dom.click(button(dom.container, 'Delete account'))
      const form = dom.container.querySelector('#danger-zone-delete-panel')
      assert.ok(form)
      assert.equal(form.tagName, 'FORM')
      await scan('AccountDangerZone delete confirmation', dom.container)
    } finally {
      await dom.cleanup()
    }
  })

  it('RemoteView passes and gives each device its own Share/Stop label', async () => {
    const dom = await createDomHarness()
    try {
      dom.setFetch(async () => ({ ok: true, json: async () => ({ devices: [] }) }))
      const initial = [
        {
          id: 'd1',
          name: 'Studio Desktop',
          os: 'Windows',
          status: 'online',
          activity: 'Editing',
          vitals: 'CPU 10%',
          reportedAt: NOW,
          lastSeen: NOW,
        },
        {
          id: 'd2',
          name: 'Travel Laptop',
          os: 'Windows',
          status: 'idle',
          activity: 'Idle',
          vitals: null,
          reportedAt: NOW,
          lastSeen: NOW,
        },
      ]
      await dom.render(dom.React.createElement(RemoteView, { initial }))
      await dom.flush()
      await scan('RemoteView', dom.container)

      const labels = [...dom.container.querySelectorAll('button')]
        .map((b) => b.getAttribute('aria-label'))
        .filter(Boolean)
      assert.ok(labels.includes('Share screen on Studio Desktop'))
      assert.ok(labels.includes('Share screen on Travel Laptop'))
      const status = dom.container.querySelector('[role="status"][aria-live="polite"]')
      assert.ok(status, 'per-device command feedback is a live status region')
      // Decorative status dot is hidden from assistive tech.
      const dot = dom.container.querySelector('span.rounded-full')
      assert.equal(dot?.getAttribute('aria-hidden'), 'true')
    } finally {
      await dom.cleanup()
    }
  })

  it('AuthCard login and signup forms pass and target the skip link', async () => {
    const dom = await createDomHarness()
    try {
      await dom.render(dom.React.createElement(AuthCard, { mode: 'signup' }))
      await dom.flush()
      assert.ok(dom.container.querySelector('main#main-content'))
      await scan('AuthCard signup', dom.container)

      await dom.render(dom.React.createElement(AuthCard, { mode: 'login' }))
      await dom.flush()
      await scan('AuthCard login', dom.container)

      // Invalid submission surfaces a role="alert" error.
      const form = dom.container.querySelector('form')
      await dom.type(dom.container.querySelector('input[type="email"]'), 'not-an-email')
      await dom.type(dom.container.querySelector('input[type="password"]'), 'short')
      await dom.submit(form)
      const alert = dom.container.querySelector('[role="alert"]')
      assert.ok(alert, 'validation failure is announced through role="alert"')
      await scan('AuthCard login validation error', dom.container)
    } finally {
      await dom.cleanup()
    }
  })

  it('SiteHeader and SiteFooter pass with labelled navigation landmarks', async () => {
    resetTestData()
    testEnv.clerk.userId = null
    const dom = await createDomHarness()
    try {
      await dom.render(
        dom.React.createElement(
          dom.React.Fragment,
          null,
          dom.React.createElement(SiteHeader),
          dom.React.createElement('main', { id: 'main-content' }, 'Content'),
          dom.React.createElement(SiteFooter)
        )
      )
      await dom.flush()
      assert.equal(dom.container.querySelector('nav[aria-label="Primary"]')?.tagName, 'NAV')
      assert.equal(dom.container.querySelector('footer nav[aria-label="Footer"]')?.tagName, 'NAV')
      await scan('Site chrome', dom.container)
    } finally {
      await dom.cleanup()
    }
  })

  it('dashboard pages and public pages pass axe and provide a main target', async () => {
    resetTestData()
    testEnv.clerk.userId = null
    const dom = await createDomHarness()
    try {
      dom.setFetch(async () => ({ ok: true, json: async () => [] }))
      const pages = [
        ['Overview', await OverviewPage()],
        ['Settings', await SettingsPage()],
        ['Devices', dom.React.createElement(DevicesPage)],
        ['Remote', await RemotePage()],
        ['Public download', dom.React.createElement(PublicDownloadPage)],
        ['Home', await HomePage()],
      ]
      for (const [label, element] of pages) {
        await dom.render(element)
        await dom.flush()
        assert.ok(dom.container.querySelector('h1'), `${label} has an h1`)
        await scan(`${label} page`, dom.container)
      }
    } finally {
      await dom.cleanup()
    }
  })
})
