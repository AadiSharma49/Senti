// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_FOCUS } from '../../shared/focusTypes'
import { createInitialUpdateSnapshot } from '../../shared/updateTypes'
import NotificationCenter from '../src/components/assistant/NotificationCenter'
import NotificationCenterPanel from '../src/components/common/NotificationCenterPanel'
import { startNotificationCenter, stopNotificationCenter } from '../src/services/notificationCenter'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useNotificationStore } from '../src/state/notificationStore'
import { useProactiveLogStore } from '../src/state/proactiveLogStore'
import { useQuickCommandStore } from '../src/state/quickCommandStore'
import { DEFAULT_DAILY_BRIEFING, DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'
import { useUpdateStore } from '../src/state/updateStore'
import { useWakeStore } from '../src/state/wakeStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Unified Notification Center — HUD & Control Center UI', () => {
  let container: HTMLDivElement
  let root: Root

  const bridge = {
    setHudInteractive: vi.fn(),
    hudHide: vi.fn(),
    updateApply: vi.fn(async () => ({ ok: true })),
    updateDefer: vi.fn(async (durationMs?: number) => {
      const cur = useUpdateStore.getState().snapshot
      const version = cur.stagedVersion ?? cur.availableVersion
      return {
        ...cur,
        promptVisible: false,
        deferredVersion: version,
        deferredUntil: Date.now() + (durationMs ?? 24 * 60 * 60_000),
      }
    }),
  }

  function seedAllFourTypes(): void {
    const store = useNotificationStore.getState()
    const base = Date.now()
    store.upsert({
      sourceKey: 'reminder:r1:100',
      type: 'reminder',
      title: 'Reminder',
      body: 'Stretch and drink water.',
      createdAt: base,
      meta: { reminderId: 'r1', reminderKind: 'reminder' },
    })
    store.upsert({
      sourceKey: 'update:0.3.0',
      type: 'update',
      title: 'Sentinel v0.3.0 is ready to install',
      body: 'Downloaded and verified (v0.2.0 → v0.3.0).',
      createdAt: base + 100,
      meta: { stage: 'ready', updateVersion: '0.3.0', updateReady: true, subtitle: 'v0.2.0 → v0.3.0' },
    })
    store.upsert({
      sourceKey: 'proactive:b1',
      type: 'daily-briefing',
      title: 'Daily briefing',
      body: '2 reminders pending today, next is standup at 10:30 AM.',
      createdAt: base + 200,
      meta: { subtitle: 'Scheduled daily briefing (09:00).' },
    })
    store.upsert({
      sourceKey: 'proactive:n1',
      type: 'proactive-nudge',
      title: 'Proactive nudge',
      body: 'Want me to search for that TypeScript compiler error?',
      createdAt: base + 300,
      meta: { subtitle: 'Time spent in or returning to the same window suggested you might be stuck.' },
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 15, 9, 59, 55))
    vi.clearAllMocks()

    Object.assign(window, { senti: bridge })
    useSettingsStore.setState({
      setupCompleted: true,
      permissionsReviewed: true,
      permissions: { ...DEFAULT_PERMISSIONS, proactive: true },
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
      dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
      focusMode: NO_FOCUS,
    })
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: false })
    useUiStore.setState({ settingsOpen: false })
    useActionConfirmStore.setState({ pending: null })
    useQuickCommandStore.setState({ open: false })
    useUpdateStore.getState().setSnapshot({
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'ready',
      availableVersion: '0.3.0',
      stagedVersion: '0.3.0',
      stagedReady: true,
      promptVisible: true,
    })
    useProactiveLogStore.setState({ entries: [] })
    useNotificationStore.getState().reset()

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    stopNotificationCenter()
    act(() => {
      root.unmount()
    })
    container.remove()
    useNotificationStore.getState().reset()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('holds the HUD notification center across pending focus, quiet-hours boundaries, and focus-mode transitions for all 4 types', () => {
    useSettingsStore.setState({
      focusMode: { ...NO_FOCUS, pending: true },
      quietHours: { enabled: true, start: '10:00', end: '10:01' },
    })
    seedAllFourTypes()

    act(() => {
      root.render(<NotificationCenter />)
    })

    // Pending initial focus check suppresses the HUD surface completely.
    expect(container.querySelector('[data-testid="notification-center-hud"]')).toBeNull()
    expect(bridge.setHudInteractive).not.toHaveBeenCalled()

    // Focus probe settles clear at 09:59:55 -> HUD pill surfaces with all 4 unread notifications.
    act(() => {
      useSettingsStore.getState().setFocusMode(NO_FOCUS)
    })
    expect(container.querySelector('[data-testid="notification-center-trigger"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="notification-unread-badge"]')?.textContent).toBe(
      '4 unread',
    )
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(true)

    // Clock advances 5s to 10:00:00 (quiet hours start) -> hides automatically via minute tick.
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(container.querySelector('[data-testid="notification-center-hud"]')).toBeNull()
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)
    expect(bridge.hudHide).toHaveBeenCalledTimes(1)

    // Clock advances 60s to 10:01:00 (quiet hours end) -> resurfaces automatically.
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(container.querySelector('[data-testid="notification-unread-badge"]')?.textContent).toBe(
      '4 unread',
    )
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(true)

    // Video call starts -> immediately suppresses HUD again.
    act(() => {
      useSettingsStore.getState().setFocusMode({ reason: 'call', app: 'zoom', since: Date.now() })
    })
    expect(container.querySelector('[data-testid="notification-center-hud"]')).toBeNull()
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)

    // Unmount leaves zero leaked timers.
    act(() => {
      root.unmount()
    })
    vi.advanceTimersByTime(25)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expands the HUD panel, marks read/unread, snoozes & unsnoozes individually, dismisses individually, applies updates, and closes on Escape', async () => {
    startNotificationCenter()
    seedAllFourTypes()

    act(() => {
      root.render(<NotificationCenter />)
    })

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="notification-center-trigger"]',
    )!
    expect(trigger).not.toBeNull()

    // Expand the panel.
    act(() => {
      trigger.click()
    })
    const panel = container.querySelector('[data-testid="notification-center-panel"]')
    expect(panel).not.toBeNull()
    expect(panel?.getAttribute('role')).toBe('dialog')

    let cards = container.querySelectorAll('[data-testid="notification-item"]')
    expect(cards).toHaveLength(4)

    // Toggle read on the newest item (proactive nudge).
    const firstToggle = cards[0].querySelector<HTMLButtonElement>(
      '[data-testid="notification-toggle-read"]',
    )!
    expect(firstToggle.textContent).toBe('Mark read')
    act(() => {
      firstToggle.click()
    })
    expect(container.querySelector('[data-testid="notification-status-badge"]')?.textContent).toContain(
      '3 unread',
    )
    expect(
      container
        .querySelectorAll('[data-testid="notification-item"]')[0]
        .getAttribute('data-read'),
    ).toBe('true')

    // Filter to Unread only -> shows 3 cards; switch back to All -> shows 4 cards.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="notification-filter-unread"]')!.click()
    })
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(3)

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="notification-filter-all"]')!.click()
    })
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(4)

    // Snooze the daily briefing for 15 minutes -> moves into the Snoozed drawer.
    const briefingCard = container.querySelector<HTMLElement>(
      '[data-testid="notification-item"][data-notification-type="daily-briefing"]',
    )!
    act(() => {
      briefingCard.querySelector<HTMLButtonElement>('[data-testid="notification-snooze"]')!.click()
    })
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(3)
    const snoozedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="notification-snoozed-toggle"]',
    )!
    expect(snoozedToggle.textContent).toContain('Snoozed (1)')

    // Expand Snoozed drawer and click Unsnooze -> returns immediately to the active list as unread.
    act(() => {
      snoozedToggle.click()
    })
    expect(container.querySelectorAll('[data-testid="notification-snoozed-item"]')).toHaveLength(1)
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="notification-unsnooze"]')!.click()
    })
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(4)

    // Click "Restart & update" on the staged update notification -> passes exact stagedVersion.
    const updateCard = container.querySelector<HTMLElement>(
      '[data-testid="notification-item"][data-notification-type="update"]',
    )!
    await act(async () => {
      updateCard.querySelector<HTMLButtonElement>('[data-testid="notification-apply-update"]')!.click()
    })
    expect(bridge.updateApply).toHaveBeenCalledWith('0.3.0')

    // Individually dismiss the reminder notification -> only 3 remain.
    const reminderCard = container.querySelector<HTMLElement>(
      '[data-testid="notification-item"][data-notification-type="reminder"]',
    )!
    act(() => {
      reminderCard.querySelector<HTMLButtonElement>('[data-testid="notification-dismiss"]')!.click()
    })
    cards = container.querySelectorAll('[data-testid="notification-item"]')
    expect(cards).toHaveLength(3)
    expect(
      Array.from(cards).map((el) => el.getAttribute('data-notification-type')),
    ).not.toContain('reminder')

    // Escape closes the expanded HUD panel back to the trigger pill.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('[data-testid="notification-center-panel"]')).toBeNull()
    expect(container.querySelector('[data-testid="notification-center-trigger"]')).not.toBeNull()
  })

  it('shows the suppression callout and held count in Control Center section during quiet hours or focus mode', () => {
    seedAllFourTypes()
    useSettingsStore.setState({
      focusMode: { reason: 'deep-work', app: 'code', since: Date.now() },
    })

    act(() => {
      root.render(<NotificationCenterPanel variant="section" />)
    })

    expect(container.querySelector('[data-testid="notification-suppression-banner"]')?.textContent).toContain(
      'Deep work (code)',
    )
    expect(container.querySelector('[data-testid="notification-held-summary"]')?.textContent).toContain(
      '4 notifications are held',
    )
    // No active cards are rendered while suppressed.
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(0)

    // Clearing focus mode immediately reveals all 4 notifications in the Control Center section.
    act(() => {
      useSettingsStore.getState().setFocusMode(NO_FOCUS)
    })
    expect(container.querySelector('[data-testid="notification-suppression-banner"]')).toBeNull()
    expect(container.querySelectorAll('[data-testid="notification-item"]')).toHaveLength(4)
  })

  it('replaces scattered toasts in App.tsx and suppresses native toasts when mainWindow is live', () => {
    const appSrc = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8')
    expect(appSrc).toContain('<NotificationCenter />')
    expect(appSrc).toContain('startNotificationCenter()')
    expect(appSrc).not.toContain('<UpdateReadyBanner />')

    const mainSrc = fs.readFileSync(path.join(__dirname, '../electron/main.ts'), 'utf8')
    const proactiveBlock = mainSrc.slice(
      mainSrc.indexOf('function showProactiveToast'),
      mainSrc.indexOf("ipcMain.on('senti:notify-proactive'"),
    )
    const reminderBlock = mainSrc.slice(
      mainSrc.indexOf('function showReminderToast'),
      mainSrc.indexOf('function announceReminder'),
    )
    expect(proactiveBlock).toContain('if (mainWindow && !mainWindow.isDestroyed()) return true')
    expect(reminderBlock).toContain('if (mainWindow && !mainWindow.isDestroyed()) return')
  })
})
