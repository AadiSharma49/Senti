// @vitest-environment jsdom
/**
 * Automated accessibility audit of Senti's desktop screens and confirmations.
 *
 * Every screen is rendered in jsdom and scanned with axe-core; the `color-contrast`
 * rule is disabled here because jsdom has no layout engine and WCAG contrast is
 * already verified against the shared design tokens in
 * `designSystemContrast.test.ts`. The `region` rule is disabled for isolated
 * component renders (the real app supplies the page landmarks).
 *
 * Alongside the scans, the confirmation surfaces are exercised with the
 * keyboard: focus moves into the prompt, Tab stays trapped, Escape cancels,
 * and focus returns to the button that opened it.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axe from 'axe-core'

const peersMock = vi.hoisted(() => ({
  listPeers: vi.fn(),
  commandPeer: vi.fn(),
  peerScreen: vi.fn(),
}))
vi.mock('../src/services/peers', () => ({
  listPeers: peersMock.listPeers,
  commandPeer: peersMock.commandPeer,
  peerScreen: peersMock.peerScreen,
}))

import SettingsPanel from '../src/components/common/SettingsPanel'
import SetupWizard from '../src/components/onboarding/SetupWizard'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import UpdateSection from '../src/components/common/UpdateSection'
import MemorySection from '../src/components/common/MemorySection'
import DocumentReaderPanel from '../src/components/common/DocumentReaderPanel'
import WakeHud from '../src/components/assistant/WakeHud'
import UpdateReadyBanner from '../src/components/assistant/UpdateReadyBanner'
import BackupSection from '../src/components/common/BackupSection'
import SettingsTransferSection from '../src/components/common/SettingsTransferSection'
import QuickCommandsSection from '../src/components/common/QuickCommandsSection'
import QuickCommandPalette from '../src/components/assistant/QuickCommandPalette'
import NotificationCenter from '../src/components/assistant/NotificationCenter'
import NotificationCenterPanel from '../src/components/common/NotificationCenterPanel'
import { NO_FOCUS } from '../../shared/focusTypes'
import { createInitialUpdateSnapshot } from '../../shared/updateTypes'
import { useSettingsStore } from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useUpdateStore } from '../src/state/updateStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useWakeStore } from '../src/state/wakeStore'
import { useDeviceStore } from '../src/state/deviceStore'
import { useOnboardingStore } from '../src/state/onboardingStore'
import { useQuickCommandStore } from '../src/state/quickCommandStore'
import { useNotificationStore } from '../src/state/notificationStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const render = async (el: React.ReactElement) => {
  await act(async () => {
    root.render(el)
  })
  await flush()
}

const click = async (el: Element | null) => {
  expect(el, 'expected element to click').not.toBeNull()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

const press = async (key: string, init: KeyboardEventInit = {}) => {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    )
  })
  await flush()
}

const scan = async (label: string, target: Element = container) => {
  const results = await axe.run(target, {
    rules: {
      'color-contrast': { enabled: false },
      region: { enabled: false },
    },
  })
  const failures = results.violations.map(
    (v) =>
      `[${v.impact}] ${v.id}: ${v.help}\n` +
      v.nodes.map((n) => `  ${n.target.join(' ')} — ${n.failureSummary?.split('\n')[1] ?? ''}`).join('\n')
  )
  expect(failures, `${label} has axe violations`).toEqual([])
}

const NOW = new Date().toISOString()
const PEERS = [
  {
    id: 'self',
    name: 'Workstation',
    os: 'Windows',
    self: true,
    status: 'online',
    activity: 'Idle',
    vitals: null,
    reportedAt: NOW,
    lastSeen: NOW,
  },
  {
    id: 'laptop',
    name: 'Studio Laptop',
    os: 'Windows',
    self: false,
    status: 'online',
    activity: 'Editing in VS Code',
    vitals: 'CPU 12% · RAM 41%',
    reportedAt: NOW,
    lastSeen: NOW,
  },
]

beforeEach(() => {
  peersMock.listPeers.mockResolvedValue(PEERS)
  peersMock.commandPeer.mockResolvedValue(true)
  peersMock.peerScreen.mockResolvedValue({ frame: null, sharing: false })
  useSettingsStore.setState({
    setupCompleted: true,
    permissionsReviewed: true,
    focusMode: NO_FOCUS,
    quietHours: { ...useSettingsStore.getState().quietHours, enabled: false },
    permissions: { ...useSettingsStore.getState().permissions, proactive: true },
  })
  useUiStore.setState({ settingsOpen: false })
  useWakeStore.setState({ state: 'listening', detail: '', hidden: false, talking: false })
  useActionLogStore.setState({ entries: [] })
  useActionConfirmStore.setState({ pending: null })
  useUpdateStore.setState({ snapshot: createInitialUpdateSnapshot('0.2.0') })
  useNotificationStore.getState().reset()
  useDeviceStore.setState({ linked: false })
  useOnboardingStore.setState({
    progress: {
      version: 1,
      step: 'permissions',
      consented: {},
      skipped: [],
      completed: false,
    },
  })

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  useActionConfirmStore.getState().resetConfirmations()
  vi.clearAllMocks()
})

describe('axe-core scans: main desktop screens', () => {
  it('Control Center passes, including an open remote-command confirmation', async () => {
    useUiStore.setState({ settingsOpen: true })
    useDeviceStore.setState({ linked: true })
    await render(<SettingsPanel />)

    await scan('Control Center')

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Lock on Studio Laptop"]'
    )
    expect(trigger, 'My devices renders a per-device labelled action').not.toBeNull()
    trigger!.focus()
    await click(trigger)

    const confirm = document.querySelector('[role="group"][aria-label="Confirm Lock on Studio Laptop"]')
    expect(confirm).not.toBeNull()
    expect(trigger!.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    await scan('Control Center remote-command confirmation')
  })

  it('Setup Wizard (permissions and review steps) passes with heading structure', async () => {
    await render(<SetupWizard initialStep="permissions" />)
    await scan('Setup Wizard permissions')
    expect(container.querySelector('h1')?.textContent).toContain('Welcome to Sentinel')
    expect(container.querySelector('h2')?.textContent).toBeTruthy()
    expect(
      container.querySelector('[aria-current="step"]')?.textContent?.trim().length
    ).toBeGreaterThan(0)

    await render(<SetupWizard initialStep="review" />)
    await scan('Setup Wizard review')

    await render(<SetupWizard initialStep="features" />)
    await scan('Setup Wizard features')
  })

  it('Update settings pass while checking, ready and failed, with live status', async () => {
    useUpdateStore.setState({
      snapshot: { ...createInitialUpdateSnapshot('0.2.0'), status: 'checking' },
    })
    await render(<UpdateSection />)
    const badge = container.querySelector('[data-testid="update-status-indicator"]')
    expect(badge?.getAttribute('role')).toBe('status')
    expect(badge?.getAttribute('aria-live')).toBe('polite')
    await scan('UpdateSection checking')

    useUpdateStore.setState({
      snapshot: {
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'ready',
        availableVersion: '0.3.0',
        stagedVersion: '0.3.0',
        stagedReady: true,
      },
    })
    await render(<UpdateSection />)
    await scan('UpdateSection ready')

    useUpdateStore.setState({
      snapshot: {
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'error',
        error: { code: 'network-error', message: 'Could not reach the update feed.', occurredAt: Date.now() },
      },
    })
    await render(<UpdateSection />)
    await scan('UpdateSection error')
  })

  it('Memory audit passes idle and while editing', async () => {
    const memories = [
      { id: 'm1', text: 'I use Windows', createdAt: 1, source: 'taught' as const },
    ]
    await render(
      <MemorySection
        memories={memories}
        onForget={() => {}}
        onForgetAll={() => {}}
        onEdit={() => true}
        canForgetAll
      />
    )
    await scan('MemorySection idle')

    await click(container.querySelector('[data-testid="memory-edit"]'))
    expect(document.activeElement).toBe(container.querySelector('[data-testid="memory-edit-input"]'))
    await scan('MemorySection editing')

    // Escape closes the editor and returns focus to the Edit button instead of <body>.
    const textarea = container.querySelector('[data-testid="memory-edit-input"]')!
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    await flush()
    const editButton = container.querySelector('[data-testid="memory-edit"]')
    expect(container.querySelector('[data-testid="memory-edit-input"]')).toBeNull()
    expect(document.activeElement).toBe(editButton)

    // Cancel also restores focus.
    await click(editButton)
    await click(container.querySelector('[data-testid="memory-edit-cancel"]'))
    expect(container.querySelector('[data-testid="memory-edit-input"]')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('[data-testid="memory-edit"]'))

    // A successful save restores focus too.
    await click(container.querySelector('[data-testid="memory-edit"]'))
    await click(container.querySelector('[data-testid="memory-edit-save"]'))
    expect(container.querySelector('[data-testid="memory-edit-input"]')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('[data-testid="memory-edit"]'))
  })

  it('Document reader passes idle and history states', async () => {
    await render(<DocumentReaderPanel />)
    expect(container.querySelector('[data-testid="document-live-status"]')?.getAttribute('role')).toBe('status')
    await scan('DocumentReaderPanel')
  })

  it('The orb passes idle and active states', async () => {
    await render(<WakeHud />)
    await scan('WakeHud idle')

    useWakeStore.setState({ state: 'working', detail: 'Summarizing report.pdf' })
    useActionLogStore.setState({
      entries: [
        {
          id: 'a1',
          ts: 1,
          action: 'open_app',
          label: 'Open application',
          target: 'Notepad',
          source: 'voice',
          status: 'executed',
          outcome: 'Opening Notepad.',
        },
      ],
    })
    await render(<WakeHud />)
    const actions = container.querySelector('[data-testid="hud-recent-actions"]')
    expect(actions?.getAttribute('role')).toBe('list')
    await scan('WakeHud active')
  })

  it('Update-ready prompt and backup section pass', async () => {
    useUpdateStore.setState({
      snapshot: {
        ...createInitialUpdateSnapshot('0.2.0'),
        status: 'ready',
        availableVersion: '0.3.0',
        stagedVersion: '0.3.0',
        stagedReady: true,
        promptVisible: true,
      },
    })
    await render(<UpdateReadyBanner />)
    expect(container.querySelector('[data-testid="update-ready-banner"]')?.getAttribute('role')).toBe('dialog')
    expect(document.activeElement?.textContent?.trim()).toBe('Later')
    await scan('UpdateReadyBanner')

    await render(<BackupSection />)
    await scan('BackupSection')
  })

  it('Unified Notification Center passes axe across HUD trigger, expanded dialog, snoozed drawer, and suppressed section', async () => {
    const store = useNotificationStore.getState()
    const now = Date.now()
    store.upsert({
      sourceKey: 'reminder:a11y:1',
      type: 'reminder',
      title: 'Reminder',
      body: 'Take a 5 minute stretch.',
      createdAt: now,
      meta: { reminderKind: 'reminder', reminderId: 'a11y' },
    })
    store.upsert({
      sourceKey: 'update:0.3.0',
      type: 'update',
      title: 'Sentinel v0.3.0 is ready to install',
      body: 'Downloaded and verified.',
      createdAt: now + 1,
      meta: { stage: 'ready', updateVersion: '0.3.0', updateReady: true },
    })
    store.upsert({
      sourceKey: 'proactive:brief-1',
      type: 'daily-briefing',
      title: 'Daily briefing',
      body: '1 reminder due today.',
      createdAt: now + 2,
      meta: { subtitle: 'Scheduled daily briefing (09:00).' },
    })
    store.upsert({
      sourceKey: 'proactive:nudge-1',
      type: 'proactive-nudge',
      title: 'Proactive nudge',
      body: 'Want help with that error?',
      createdAt: now + 3,
    })

    await render(<NotificationCenter />)
    await scan('NotificationCenter HUD trigger')

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="notification-center-trigger"]')!
    await click(trigger)
    expect(container.querySelector('[data-testid="notification-center-panel"]')?.getAttribute('role')).toBe('dialog')
    expect(document.activeElement).toBe(container.querySelector('[data-testid="notification-center-close"]'))
    await scan('NotificationCenter HUD expanded dialog')

    await click(container.querySelector('[data-testid="notification-snooze"]'))
    await click(container.querySelector('[data-testid="notification-snoozed-toggle"]'))
    await scan('NotificationCenter HUD with snoozed drawer')

    await press('Escape')
    expect(container.querySelector('[data-testid="notification-center-panel"]')).toBeNull()

    await act(async () => {
      useSettingsStore.setState({ focusMode: { reason: 'call', app: 'zoom', since: Date.now() } })
    })
    await render(<NotificationCenterPanel variant="section" />)
    await scan('NotificationCenterPanel suppressed section')
  })

  it('backup restore confirmation passes axe and focuses the safe Cancel choice', async () => {
    const bridge = {
      backupInspect: vi.fn(async () => ({
        ok: true,
        token: 'tok-1',
        fileName: 'sentinel-backup.json',
        exportedAt: Date.UTC(2026, 11, 1, 9, 30),
        plan: {
          add: { memories: 1, reminders: 0, conversations: 0 },
          present: { memories: 0, reminders: 0, conversations: 0 },
          notAdded: { memories: 0, reminders: 0, conversations: 0 },
          pastReminders: 0,
          settings: [
            { key: 'showWork', label: 'Show me the work', from: 'on', to: 'off', grants: true },
          ],
          unchangedSettings: 20,
        },
        summary: 'This will add 1 memory and overwrite 1 setting.',
        settings: {},
      })),
      backupCancel: vi.fn(async () => true),
    }
    const previous = window.senti
    ;(window as unknown as { senti: unknown }).senti = bridge
    try {
      await render(<BackupSection />)
      await click(container.querySelector('[data-testid="backup-import"]'))
      const preview = container.querySelector('[data-testid="backup-preview"]')
      expect(preview).not.toBeNull()
      expect(document.activeElement).toBe(container.querySelector('[data-testid="backup-cancel"]'))
      await scan('BackupSection restore confirmation')
    } finally {
      ;(window as unknown as { senti: unknown }).senti = previous
    }
  })

  it('settings export warning and import preview pass axe, with the warnings announced and Cancel focused', async () => {
    const plan = (secrets: unknown[]) => ({
      settings: [
        { key: 'voice.language', section: 'voice', label: 'Reply language', from: 'follows the system', to: 'hi-IN', grants: false },
        { key: 'quiet.quietHours.enabled', section: 'quiet', label: 'Quiet hours', from: 'off', to: 'on', grants: false },
        { key: 'features.permissions.typeText', section: 'features', label: 'Type text into other windows', from: 'off', to: 'on', grants: true },
      ],
      macros: [
        { name: 'Morning setup', action: 'add', steps: ['Open Chrome', 'lock workstation'], leftOut: 1, detail: 'New, with 2 steps. It will ask before its first run.' },
        { name: 'Wind down', action: 'unchanged', steps: [], leftOut: 0, detail: 'Already on this PC with the same steps.' },
      ],
      secrets,
      unchangedSettings: 18,
      summary: 'This will change 3 settings and add 1 macro. Nothing will be deleted.',
    })
    const bridge = {
      settingsImportInspect: vi.fn(async () => ({
        ok: true,
        token: 'tok-1',
        fileName: 'sentinel-settings-with-credentials-2026-12-01.json',
        exportedAt: Date.UTC(2026, 11, 1, 9, 30),
        appVersion: '0.9.0',
        formatVersion: 2,
        compatibility: 'newer',
        versionNote: 'Written by a newer version of Sentinel (format 2). 1 item this version does not understand is left out and listed below; everything else is used.',
        skipped: [{ path: 'voice.voiceId', label: '“voice.voiceId”', reason: 'is not a setting this version of Sentinel knows' }],
        notInFile: 2,
        secretLabels: ['Device link', 'TURN relay'],
        plan: plan([]),
        planWithSecrets: plan([
          { key: 'deviceLink', label: 'Device link', action: 'set', detail: 'Signs this PC in to your Sentinel account.' },
          { key: 'turn', label: 'TURN relay', action: 'same', detail: 'This PC already uses this relay.' },
        ]),
        apply: { settings: {} },
      })),
      settingsImportCancel: vi.fn(async () => true),
    }
    const previous = window.senti
    ;(window as unknown as { senti: unknown }).senti = bridge
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    try {
      await render(<SettingsTransferSection />)
      await scan('SettingsTransferSection')

      // Opting in to credentials: the warning is announced, and tied to the checkbox that caused it.
      await click(q('transfer-include-secrets'))
      const warning = q('transfer-secrets-warning')
      expect(warning?.getAttribute('role')).toBe('alert')
      expect(q('transfer-include-secrets')?.getAttribute('aria-describedby')).toBe(warning?.id)
      await scan('SettingsTransferSection export warning')
      await click(q('transfer-include-secrets'))

      await click(q('transfer-import'))
      expect(q('transfer-preview')?.getAttribute('role')).toBe('group')
      expect(q('transfer-import')?.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(q('transfer-cancel'))
      await scan('SettingsTransferSection import preview')

      await click(q('transfer-apply-secrets'))
      const importWarning = q('transfer-apply-secrets-warning')
      expect(importWarning?.getAttribute('role')).toBe('alert')
      expect(q('transfer-apply-secrets')?.getAttribute('aria-describedby')).toBe(importWarning?.id)
      await scan('SettingsTransferSection import preview with credentials')

      // Cancel hands the focus back to the button that opened the preview.
      await click(q('transfer-cancel'))
      expect(q('transfer-preview')).toBeNull()
      expect(document.activeElement).toBe(q('transfer-import'))
    } finally {
      ;(window as unknown as { senti: unknown }).senti = previous
    }
  })

  it('the quick-command palette and its Settings card pass axe, with focus in the search box', async () => {
    const q = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
    const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)]
    await render(<QuickCommandsSection />)
    await scan('QuickCommandsSection')

    await render(<QuickCommandPalette />)
    expect(q('quick-command-palette')).toBeNull()

    await act(async () => {
      useQuickCommandStore.getState().setOpen(true)
    })
    await flush()

    // It announces itself as a dialog, names its list, and puts the focus where typing goes.
    expect(q('quick-command-palette')?.getAttribute('role')).toBe('dialog')
    expect(document.activeElement).toBe(q('quick-command-input'))
    expect(q('quick-command-input')?.getAttribute('aria-activedescendant')).toBe(all('quick-command-option')[0].id)
    await scan('QuickCommandPalette')

    await act(async () => {
      useQuickCommandStore.getState().setOpen(false)
      useQuickCommandStore.getState().showNotice('Microphone muted. Sentinel is no longer listening.')
    })
    await flush()
    expect(q('quick-command-notice')?.querySelector('[role="status"]')).not.toBeNull()
    await scan('QuickCommandPalette notice')
  })
})

describe('destructive / confirmation dialogs', () => {
  it('desktop action confirmation passes axe and is an alertdialog', async () => {
    useActionConfirmStore.setState({
      pending: {
        id: 'p1',
        action: 'open_app',
        label: 'Open application',
        target: 'Notepad',
        summary: 'Open application "Notepad"',
        source: 'voice',
        permissionKey: 'openApps',
      } as never,
    })
    await render(<ActionConfirmationModal />)
    const dialog = document.querySelector('[data-testid="action-confirmation-modal"]')
    expect(dialog?.getAttribute('role')).toBe('alertdialog')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    await scan('ActionConfirmationModal')
  })

  it('Escape cancels a peer-command confirmation and returns focus before closing the panel', async () => {
    useUiStore.setState({ settingsOpen: true })
    useDeviceStore.setState({ linked: true })
    await render(<SettingsPanel />)

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Restart on Studio Laptop"]'
    )!
    trigger.focus()
    await click(trigger)
    expect(document.querySelector('[role="group"][aria-label="Confirm Restart on Studio Laptop"]')).not.toBeNull()
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')

    await press('Escape')
    // The panel stays open; only the confirmation is cancelled.
    expect(container.querySelector('[role="dialog"][aria-labelledby="sentinel-control-center-title"]')).not.toBeNull()
    expect(document.querySelector('[role="group"][aria-label="Confirm Restart on Studio Laptop"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(peersMock.commandPeer).not.toHaveBeenCalled()
  })

  it('remote-control window is a modal dialog, traps Tab, closes on Escape and returns focus', async () => {
    useUiStore.setState({ settingsOpen: true })
    useDeviceStore.setState({ linked: true })
    await render(<SettingsPanel />)

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Take control of Studio Laptop"]'
    )!
    trigger.focus()
    await click(trigger)
    await flush()

    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Remote control — Studio Laptop"]'
    )
    expect(dialog).not.toBeNull()
    expect(dialog!.getAttribute('aria-modal')).toBe('true')
    await scan('RemoteControlWindow dialog', dialog!)

    // startSession has no Electron bridge in jsdom, so it lands on the safe
    // error pane with focus on Close. Tab stays inside the dialog.
    const close = [...dialog!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Close')
    ) as HTMLButtonElement
    expect(document.activeElement).toBe(close)
    await press('Tab')
    expect(dialog!.contains(document.activeElement)).toBe(true)
    await press('Tab', { shiftKey: true })
    expect(dialog!.contains(document.activeElement)).toBe(true)

    await press('Escape')
    expect(document.querySelector('[role="dialog"][aria-label="Remote control — Studio Laptop"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
