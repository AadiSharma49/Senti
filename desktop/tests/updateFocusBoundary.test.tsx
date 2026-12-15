// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { NO_FOCUS } from '../../shared/focusTypes'
import { createInitialUpdateSnapshot } from '../../shared/updateTypes'
import UpdateReadyBanner from '../src/components/assistant/UpdateReadyBanner'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'
import { useUpdateStore } from '../src/state/updateStore'
import { useWakeStore } from '../src/state/wakeStore'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('holds the update banner pending focus and follows both quiet-hours boundaries without deferring', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 0, 15, 9, 59, 55))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const bridge = { setHudInteractive: vi.fn(), hudHide: vi.fn(), updateDefer: vi.fn() }
  vi.stubGlobal('senti', bridge)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const banner = () => container.querySelector('[data-testid="update-ready-banner"]')
  const { focusMode, permissions, quietHours } = useSettingsStore.getState()
  const { state, talking, hidden } = useWakeStore.getState()
  const { settingsOpen } = useUiStore.getState()
  const { pending } = useActionConfirmStore.getState()
  const { snapshot, setSnapshot } = useUpdateStore.getState()
  try {
    useSettingsStore.setState({
      focusMode: { ...NO_FOCUS, pending: true },
      permissions: { ...permissions, proactive: true },
      quietHours: { enabled: true, start: '10:00', end: '10:01' },
    })
    useWakeStore.setState({ state: 'listening', talking: false, hidden: false })
    useUiStore.setState({ settingsOpen: false })
    useActionConfirmStore.setState({ pending: null })
    setSnapshot({
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'ready', availableVersion: '0.3.0', stagedReady: true, stagedVersion: '0.3.0', promptVisible: true,
    })
    act(() => root.render(<UpdateReadyBanner />))
    expect(banner()).toBeNull()
    expect(bridge.setHudInteractive).not.toHaveBeenCalled()

    act(() => useSettingsStore.getState().setFocusMode(NO_FOCUS))
    expect(banner()?.textContent).toContain('Update ready')
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(true, true)

    // Only the clock changes from here; no store push or manual rerender.
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(banner()).toBeNull()
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)
    expect(bridge.hudHide).toHaveBeenCalledOnce()

    act(() => { vi.advanceTimersByTime(60_000) })
    expect(banner()?.textContent).toContain('Update ready')
    expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(true, true)
    expect(useUpdateStore.getState().snapshot.promptVisible).toBe(true)
  } finally {
    act(() => root.unmount())
    container.remove()
    useSettingsStore.setState({ focusMode, permissions, quietHours })
    useWakeStore.setState({ state, talking, hidden })
    useUiStore.setState({ settingsOpen })
    useActionConfirmStore.setState({ pending })
    setSnapshot(snapshot)
  }
  expect(bridge.setHudInteractive).toHaveBeenLastCalledWith(false)
  expect(bridge.hudHide).toHaveBeenCalledTimes(2)
  // Flush jsdom's selectionchange and the next animation frame from button focus
  // without advancing far enough to hide a leaked one-minute timeout.
  vi.advanceTimersByTime(25)
  expect(vi.getTimerCount()).toBe(0)
  expect(bridge.updateDefer).not.toHaveBeenCalled()
})
