import fs from 'fs'
import os from 'os'
import path from 'path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitialUpdateSnapshot, type UpdateSnapshot } from '../../shared/updateTypes'
import { AutoUpdater } from '../electron/autoUpdater'
import UpdateReadyBanner from '../src/components/assistant/UpdateReadyBanner'
import UpdateSection from '../src/components/common/UpdateSection'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { useUiStore } from '../src/state/uiStore'
import { useUpdateStore } from '../src/state/updateStore'
import { useWakeStore } from '../src/state/wakeStore'

/**
 * Sync Zustand's SSR snapshot (`getInitialState`) to client `getState()` for
 * `renderToStaticMarkup` assertions, restoring cleanly afterwards.
 */
function renderClientMarkup(element: React.ReactElement): string {
  const stores = [useUpdateStore, useWakeStore, useActionConfirmStore, useUiStore, useSettingsStore]
  const saved = stores.map((store) => {
    const init = store.getInitialState() as unknown as Record<string, unknown>
    const backup = { ...init }
    const current = store.getState() as unknown as Record<string, unknown>
    if (init === current) return { init, backup }
    for (const key of Object.keys(init)) delete init[key]
    Object.assign(init, current)
    return { init, backup }
  })
  try {
    return renderToStaticMarkup(element)
  } finally {
    for (const { init, backup } of saved) {
      for (const key of Object.keys(init)) delete init[key]
      Object.assign(init, backup)
    }
  }
}

describe('Settings update indicator & non-interrupting restart prompt', () => {
  let stateListeners: ((snap: UpdateSnapshot) => void)[]
  let sentiMocks: {
    updateGetState: ReturnType<typeof vi.fn>
    updateCheck: ReturnType<typeof vi.fn>
    updateApply: ReturnType<typeof vi.fn>
    updateDefer: ReturnType<typeof vi.fn>
    onUpdateState: ReturnType<typeof vi.fn>
    setHudInteractive: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    stateListeners = []
    const base = createInitialUpdateSnapshot('0.2.0')
    sentiMocks = {
      updateGetState: vi.fn().mockResolvedValue(base),
      updateCheck: vi.fn().mockResolvedValue({ ...base, status: 'up-to-date', lastCheckedAt: Date.now() }),
      updateApply: vi.fn().mockResolvedValue({ ok: true }),
      updateDefer: vi.fn().mockImplementation(async (durationMs?: number) => {
        const cur = useUpdateStore.getState().snapshot
        return {
          ...cur,
          promptVisible: false,
          deferredVersion: cur.stagedVersion ?? cur.availableVersion,
          deferredUntil: Date.now() + (durationMs ?? 86_400_000),
        }
      }),
      onUpdateState: vi.fn((cb: (snap: UpdateSnapshot) => void) => {
        stateListeners.push(cb)
        return () => {
          stateListeners = stateListeners.filter((l) => l !== cb)
        }
      }),
      setHudInteractive: vi.fn().mockResolvedValue(true),
    }

    vi.stubGlobal('window', {
      senti: sentiMocks,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    useUpdateStore.getState().reset()
    useWakeStore.setState({ state: 'listening', detail: '' })
    useUiStore.setState({ settingsOpen: false })
    useActionConfirmStore.getState().resetConfirmations()
    const { permissions, quietHours } = useSettingsStore.getState()
    useSettingsStore.setState({
      permissions: { ...permissions, proactive: true },
      quietHours: { ...quietHours, enabled: false },
    })
    return () => useSettingsStore.setState({ permissions, quietHours })
  })

  afterEach(() => {
    useUpdateStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('renders clear Checking for updates / Up to date / Downloading / Update ready / Error indicators in Settings', () => {
    const base = createInitialUpdateSnapshot('0.2.0')

    // 1. Checking for updates
    useUpdateStore.getState().setSnapshot({ ...base, status: 'checking' })
    const checkingHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(checkingHtml).toContain('Checking for updates')
    expect(checkingHtml).toContain('v0.2.0')

    // 2. Up to date
    useUpdateStore.getState().setSnapshot({
      ...base,
      status: 'up-to-date',
      lastCheckedAt: Date.now(),
    })
    const upToDateHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(upToDateHtml).toContain('Up to date')
    expect(upToDateHtml).toContain('Check for updates')

    // 3. Downloading in background
    useUpdateStore.getState().setSnapshot({
      ...base,
      status: 'downloading',
      availableVersion: '0.3.0',
      progress: { bytesReceived: 5 * 1024 * 1024, totalBytes: 10 * 1024 * 1024, percent: 50 },
    })
    const downloadingHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(downloadingHtml).toContain('Downloading update')
    expect(downloadingHtml).toContain('v0.3.0')
    expect(downloadingHtml).toContain('50%')

    // 4. Update ready
    useUpdateStore.getState().setSnapshot({
      ...base,
      status: 'ready',
      availableVersion: '0.3.0',
      stagedReady: true,
      stagedVersion: '0.3.0',
      promptVisible: true,
      releaseNotes: 'Performance and security improvements.',
    })
    const readyHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(readyHtml).toContain('Update ready')
    expect(readyHtml).toContain('Sentinel v0.3.0 is ready to install')
    expect(readyHtml).toContain('Restart &amp; update')
    expect(readyHtml).toContain('Later')
    expect(readyHtml).toContain('Performance and security improvements.')
    // The restart is described as unattended: no installer steps to click through.
    expect(readyHtml).toContain('reopens Sentinel by itself')

    // 5. Explicit error states (offline, corrupted download, checksum mismatch, signature rejected)
    const errorCases = [
      { code: 'offline' as const, badge: 'Offline', msg: 'No internet connection' },
      { code: 'download-corrupted' as const, badge: 'Corrupted download', msg: 'interrupted or corrupted' },
      { code: 'integrity-failed' as const, badge: 'Checksum mismatch', msg: 'checksum verification failed' },
      { code: 'signature-failed' as const, badge: 'Signature rejected', msg: 'signature verification failed' },
    ]
    for (const c of errorCases) {
      useUpdateStore.getState().setSnapshot({
        ...base,
        status: 'error',
        error: { code: c.code, message: c.msg, occurredAt: Date.now() },
      })
      const errHtml = renderClientMarkup(React.createElement(UpdateSection))
      expect(errHtml).toContain(c.badge)
      expect(errHtml).toContain(c.msg)
      expect(errHtml).toContain('Retry check')
    }
  })

  it('announces an actual missing manifest in Settings and clears the alert on a successful retry', async () => {
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-update-ui-test-'))
    try {
      const feedUrl = 'https://updates.example.com/latest.json?token=private-feed-token'
      const manifest = JSON.stringify({ version: '0.2.0', url: 'setup.exe', sha256: 'a'.repeat(64) })
      let finishRetry!: (response: Response) => void
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('Not found', { status: 404 }))
        .mockReturnValueOnce(new Promise((resolve) => { finishRetry = resolve }))
      const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, feedUrl, fetchImpl })
      sentiMocks.updateCheck.mockImplementation(() => updater.checkForUpdates())

      const failed = await useUpdateStore.getState().checkForUpdates()
      expect(failed.error?.code).toBe('update-feed-unavailable')
      const errorHtml = renderClientMarkup(React.createElement(UpdateSection))
      expect(errorHtml).toMatch(/role="alert"[^>]*>.*Update feed unavailable.*Update metadata is missing.*custom update feed/)
      expect(errorHtml).toMatch(/<button(?![^>]*\sdisabled=")[^>]*>Retry check<\/button>/)
      expect(errorHtml).not.toContain('private-feed-token')
      expect(errorHtml).not.toContain('Up to date')

      const retry = useUpdateStore.getState().checkForUpdates()
      const checkingHtml = renderClientMarkup(React.createElement(UpdateSection))
      expect(checkingHtml).toContain('Checking for updates')
      expect(checkingHtml).toMatch(/<button[^>]*\sdisabled=""[^>]*>Checking…<\/button>/)
      expect(checkingHtml).not.toContain('role="alert"')
      finishRetry(new Response(manifest))
      expect(await retry).toMatchObject({ status: 'up-to-date', error: null })
      const recoveredHtml = renderClientMarkup(React.createElement(UpdateSection))
      expect(recoveredHtml).toContain('Up to date')
      expect(recoveredHtml).toContain('Check for updates')
      expect(recoveredHtml).not.toContain('role="alert"')
      expect(sentiMocks.updateCheck).toHaveBeenCalledTimes(2)
    } finally {
      fs.rmSync(storageDir, { recursive: true, force: true })
    }
  })

  it('shows UpdateReadyBanner only when ready & idle, and hides it after user defers without re-prompting', async () => {
    const off = useUpdateStore.getState().init()
    const readySnap: UpdateSnapshot = {
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'ready',
      availableVersion: '0.3.0',
      stagedReady: true,
      stagedVersion: '0.3.0',
      promptVisible: true,
    }
    stateListeners.forEach((cb) => cb(readySnap))

    // Hidden while Sentinel is mid-voice turn, in a conversation, or hidden (never interrupts mid-task)
    useWakeStore.setState({ state: 'working', detail: 'Working…', talking: false, hidden: false })
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')
    useWakeStore.setState({ state: 'listening', detail: '', talking: true, hidden: false })
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: true })
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')

    // Visible once Sentinel is idle and not hidden
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: false })
    const bannerHtml = renderClientMarkup(React.createElement(UpdateReadyBanner))
    expect(bannerHtml).toContain('Update ready')
    expect(bannerHtml).toContain('Sentinel v0.3.0 is ready to install')
    expect(bannerHtml).toContain('Restart &amp; update')
    expect(bannerHtml).toContain('Later')

    // User defers the update
    const afterDefer = await useUpdateStore.getState().deferUpdate()
    expect(sentiMocks.updateDefer).toHaveBeenCalledTimes(1)
    expect(afterDefer.promptVisible).toBe(false)
    expect(afterDefer.deferredVersion).toBe('0.3.0')

    // Banner stays hidden after deferral, while Settings still shows "Update ready" + deferred notice
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')
    const settingsHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(settingsHtml).toContain('Update ready')
    expect(settingsHtml).toContain('Prompt deferred until')
    expect(settingsHtml).toContain('Restart &amp; update')

    off()
  })

  it('keeps UpdateReadyBanner hidden from focus through quiet hours or opt-out without deferring', () => {
    const { focusMode, quietHours, permissions } = useSettingsStore.getState()
    const { talking, hidden } = useWakeStore.getState()
    useUpdateStore.getState().setSnapshot({
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'ready',
      availableVersion: '0.3.0',
      stagedReady: true,
      stagedVersion: '0.3.0',
      promptVisible: true,
    })
    try {
      useWakeStore.setState({ talking: false, hidden: false })
      for (const [reason, policy] of [
        ['deep-work', { quietHours: { enabled: true, start: '00:00', end: '00:00' } }],
        ['call', { permissions: { ...permissions, proactive: false } }],
      ] as const) {
        useSettingsStore.setState({ focusMode: { ...focusMode, reason } })
        expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')
        useSettingsStore.setState({ focusMode: { ...focusMode, reason: null }, ...policy })
        expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')
        expect(renderClientMarkup(React.createElement(UpdateSection))).toContain('Restart &amp; update')
        useSettingsStore.setState({ quietHours, permissions })
        expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toContain('Update ready')
      }
      expect(sentiMocks.updateDefer).not.toHaveBeenCalled()
    } finally {
      useSettingsStore.setState({ focusMode })
      useWakeStore.setState({ talking, hidden })
    }
  })

  it('labels every restart control with the staged installer, not a newer release that is still downloading', async () => {
    const mixed: UpdateSnapshot = {
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'downloading',
      availableVersion: '0.4.0',
      releaseNotes: 'Notes for 0.4.0',
      progress: { bytesReceived: 1024, totalBytes: 4096, percent: 25 },
      stagedReady: true,
      stagedVersion: '0.3.0',
      promptVisible: true,
    }
    useUpdateStore.getState().setSnapshot(mixed)
    useWakeStore.setState({ state: 'listening', detail: '', talking: false, hidden: false })

    const downloadingHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(downloadingHtml).toMatch(/Downloading <strong[^>]*>v0\.4\.0<\/strong>/)
    expect(downloadingHtml).toContain('Sentinel v0.3.0 is ready to install')
    expect(downloadingHtml).toContain('Restarting now installs v0.3.0')
    expect(downloadingHtml).toContain('Restart &amp; update')
    expect(downloadingHtml).not.toContain('Sentinel v0.4.0 is ready to install')
    // 0.4.0's notes do not describe what the restart button installs.
    expect(downloadingHtml).not.toContain('Notes for 0.4.0')
    // The HUD prompt waits for a settled state rather than naming either version mid-download.
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')

    // Clicking restart asks main for exactly the version that was on the button.
    await useUpdateStore.getState().applyUpdate('0.3.0')
    await useUpdateStore.getState().applyUpdate()
    expect(sentiMocks.updateApply.mock.calls).toEqual([['0.3.0'], ['0.3.0']])

    // Once 0.4.0 is verified and staged, every surface moves to it together.
    const ready: UpdateSnapshot = { ...mixed, status: 'ready', progress: null, stagedVersion: '0.4.0' }
    useUpdateStore.getState().setSnapshot(ready)
    const readyHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(readyHtml).toContain('Sentinel v0.4.0 is ready to install')
    expect(readyHtml).toContain('Notes for 0.4.0')
    expect(readyHtml).not.toContain('v0.3.0')
    const bannerHtml = renderClientMarkup(React.createElement(UpdateReadyBanner))
    expect(bannerHtml).toContain('Sentinel v0.4.0 is ready to install')
    expect(bannerHtml).toContain('v0.2.0 → v0.4.0')
    expect(bannerHtml).not.toContain('v0.3.0')

    // A click that raced the switch (button still showed 0.3.0) installs nothing
    // and leaves the prompt for 0.4.0 on screen instead of an error.
    sentiMocks.updateApply.mockResolvedValueOnce({
      ok: false,
      stagedVersionChanged: true,
      error: { code: 'apply-failed', message: 'A different update (v0.4.0) is now ready.', occurredAt: Date.now() },
    })
    expect(await useUpdateStore.getState().applyUpdate('0.3.0')).toMatchObject({ ok: false, stagedVersionChanged: true })
    expect(sentiMocks.updateApply).toHaveBeenLastCalledWith('0.3.0')
    expect(useUpdateStore.getState().snapshot).toEqual(ready)
  })

  it('keeps the restart button and names the version when an unattended install did not finish', () => {
    useUpdateStore.getState().setSnapshot({
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'error',
      availableVersion: '0.3.0',
      stagedReady: true,
      stagedVersion: '0.3.0',
      error: {
        code: 'apply-failed',
        message: 'The last attempt to install v0.3.0 did not finish, so Sentinel is still on v0.2.0. Choose Restart & update to try again.',
        occurredAt: Date.now(),
      },
    })
    const html = renderClientMarkup(React.createElement(UpdateSection))
    expect(html).toMatch(/role="alert"[^>]*>.*Install failed.*install v0\.3\.0 did not finish/)
    expect(html).toContain('Sentinel v0.3.0 is ready to install')
    expect(html).toContain('Restart &amp; update')
    expect(renderClientMarkup(React.createElement(UpdateReadyBanner))).toBe('')

    useUpdateStore.getState().setSnapshot({ ...useUpdateStore.getState().snapshot, status: 'applying', error: null })
    const applyingHtml = renderClientMarkup(React.createElement(UpdateSection))
    expect(applyingHtml).toContain('Restarting to update')
    expect(applyingHtml).toMatch(/Installing v0\.3\.0.*reopen by itself/)
    expect(applyingHtml).not.toContain('update-settings-apply')
  })

  it('ignores a stale initial updateGetState response that resolves after a newer update push or deferral', async () => {
    let resolveInitial!: (snap: UpdateSnapshot) => void
    sentiMocks.updateGetState.mockReturnValueOnce(
      new Promise<UpdateSnapshot>((resolve) => {
        resolveInitial = resolve
      })
    )

    const off = useUpdateStore.getState().init()
    const readySnap: UpdateSnapshot = {
      ...createInitialUpdateSnapshot('0.2.0'),
      status: 'ready',
      availableVersion: '0.3.0',
      stagedReady: true,
      stagedVersion: '0.3.0',
      promptVisible: true,
    }
    stateListeners.forEach((cb) => cb(readySnap))
    await useUpdateStore.getState().deferUpdate()

    // Stale initial snapshot resolves late with promptVisible: true — must not overwrite deferral!
    resolveInitial(readySnap)
    await Promise.resolve()
    await Promise.resolve()

    const current = useUpdateStore.getState().snapshot
    expect(current.promptVisible).toBe(false)
    expect(current.deferredVersion).toBe('0.3.0')
    off()
  })
})
