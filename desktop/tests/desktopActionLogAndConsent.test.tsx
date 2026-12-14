import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import WakeHud from '../src/components/assistant/WakeHud'
import DesktopActionLog from '../src/components/common/DesktopActionLog'
import { runAction, runLocalAppAction } from '../src/services/actions'
import { setActionConfirmer, useActionConfirmStore } from '../src/state/actionConfirmStore'
import { ACTION_LOG_LIMIT, useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useWakeStore } from '../src/state/wakeStore'

function createSentiMocks() {
  return {
    hudShow: vi.fn().mockResolvedValue(true),
    hudHide: vi.fn().mockResolvedValue(true),
    setHudInteractive: vi.fn().mockResolvedValue(true),
    openApp: vi.fn().mockResolvedValue({ ok: true, label: 'Chrome', focused: false }),
    focusWindow: vi.fn().mockResolvedValue({ ok: true, label: 'main.ts - Visual Studio Code' }),
    closeApp: vi.fn().mockResolvedValue({ ok: true, label: 'Spotify' }),
    openFolder: vi.fn().mockResolvedValue({ ok: true, label: 'Downloads' }),
    openFile: vi.fn().mockResolvedValue({ ok: true, label: 'Resume.pdf', count: 1 }),
    revealInExplorer: vi.fn().mockResolvedValue({ ok: true, label: 'budget-2026.xlsx' }),
    lockWorkstation: vi.fn().mockResolvedValue(true),
  }
}

/**
 * React's server renderer (`renderToStaticMarkup`) reads Zustand's server
 * snapshot (`getInitialState`), whereas Electron's client DOM renderer reads
 * `getState()`. Sync the initial snapshot object to current client state for
 * static HTML assertions and restore it afterwards.
 */
function renderClientMarkup(element: React.ReactElement): string {
  const stores = [useActionConfirmStore, useActionLogStore, useWakeStore, useSettingsStore]
  const saved = stores.map((store) => {
    const init = store.getInitialState() as unknown as Record<string, unknown>
    const backup = { ...init }
    const current = store.getState() as unknown as Record<string, unknown>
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

describe('desktop safe-action allowlist, confirmation consent, and visible action log', () => {
  let senti: ReturnType<typeof createSentiMocks>

  beforeEach(() => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v)
      },
      removeItem: (k: string) => {
        storage.delete(k)
      },
    })
    senti = createSentiMocks()
    vi.stubGlobal('window', {
      senti,
      setTimeout,
      clearTimeout,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    setActionConfirmer(null)
    useActionConfirmStore.getState().resetConfirmations()
    useActionLogStore.getState().clearLog()
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      confirmActions: false,
      showWork: true,
    })
  })

  afterEach(() => {
    setActionConfirmer(null)
    useActionConfirmStore.getState().resetConfirmations()
    useActionLogStore.getState().clearLog()
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      confirmActions: false,
    })
    vi.unstubAllGlobals()
  })

  it('rejects every action outside the explicit allowlist and records each rejected attempt in the log', async () => {
    const disallowed = [
      { name: 'run_shell', args: { cmd: 'whoami' } },
      { name: 'exec_command', args: { command: 'powershell -enc ...' } },
      { name: 'delete_file', args: { path: 'Documents/Resume.pdf' } },
      { name: 'toString', args: {} },
      { name: '', args: {} },
    ]

    for (const bad of disallowed) {
      const reply = await runAction(bad, 'voice')
      expect(reply).toMatch(/not allowed/i)
    }

    expect(senti.openApp).not.toHaveBeenCalled()
    expect(senti.openFile).not.toHaveBeenCalled()
    expect(senti.openFolder).not.toHaveBeenCalled()
    expect(senti.focusWindow).not.toHaveBeenCalled()
    expect(senti.revealInExplorer).not.toHaveBeenCalled()

    const entries = useActionLogStore.getState().entries
    expect(entries).toHaveLength(5)
    for (const entry of entries) {
      expect(entry.status).toBe('rejected')
      expect(entry.reason).toBe('not-allowlisted')
    }
    expect(entries.map((e) => e.action)).toEqual([
      '(unknown)',
      'toString',
      'delete_file',
      'exec_command',
      'run_shell',
    ])
    expect(entries[1].label).toBe('Blocked action (toString)')
  })

  it('executes allowlisted app, window focus, folder, file, and reveal operations non-silently and logs them', async () => {
    expect(await runAction({ name: 'open_app', args: { name: 'chrome' } }, 'voice')).toBe('Opening Chrome.')
    expect(senti.openApp).toHaveBeenCalledWith('chrome')

    expect(await runAction({ name: 'focus_window', args: { name: 'VS Code' } }, 'voice')).toBe(
      'Switched to main.ts - Visual Studio Code.'
    )
    expect(senti.focusWindow).toHaveBeenCalledWith('VS Code')

    expect(await runAction({ name: 'open_folder', args: { name: 'downloads' } }, 'voice')).toBe(
      'Opening Downloads.'
    )
    expect(senti.openFolder).toHaveBeenCalledWith('downloads')

    expect(await runAction({ name: 'open_file', args: { query: 'resume' } }, 'voice')).toBe(
      'Opening Resume.pdf.'
    )
    expect(senti.openFile).toHaveBeenCalledWith('resume')

    expect(
      await runAction(
        { name: 'reveal_in_explorer', args: { root: 'downloads', path: 'budget-2026.xlsx' } },
        'remote'
      )
    ).toBe('Showing budget-2026.xlsx in File Explorer.')
    expect(senti.revealInExplorer).toHaveBeenCalledWith({
      root: 'downloads',
      path: 'budget-2026.xlsx',
    })

    // Non-silent guarantee: HUD was surfaced for every state-changing action.
    expect(senti.hudShow).toHaveBeenCalledTimes(5)

    const entries = useActionLogStore.getState().entries
    expect(entries).toHaveLength(5)
    expect(entries.every((e) => e.status === 'executed')).toBe(true)
    expect(entries[0]).toMatchObject({
      action: 'reveal_in_explorer',
      target: 'budget-2026.xlsx',
      source: 'remote',
      status: 'executed',
    })
  })

  it('blocks and logs path-traversal, unlisted-root, blocked-executable, and blocked-app attempts', async () => {
    senti.openApp.mockResolvedValueOnce({ ok: false, error: 'denied' })
    expect(await runAction({ name: 'open_app', args: { name: 'powershell' } })).toMatch(/not allowed/i)

    senti.openFolder.mockResolvedValueOnce({ ok: false, error: 'path-traversal' })
    expect(
      await runAction({ name: 'open_folder', args: { root: 'documents', path: '../../Windows' } })
    ).toMatch(/not allowed/i)

    senti.openFile.mockResolvedValueOnce({ ok: false, error: 'path-traversal' })
    expect(await runAction({ name: 'open_file', args: { query: '../secret.txt' } })).toMatch(
      /not allowed/i
    )

    senti.openFile.mockResolvedValueOnce({ ok: false, error: 'blocked-type' })
    expect(
      await runAction({ name: 'open_file', args: { root: 'downloads', path: 'payload.exe' } })
    ).toMatch(/not allowed/i)

    senti.revealInExplorer.mockResolvedValueOnce({ ok: false, error: 'denied-root' })
    expect(
      await runAction({ name: 'reveal_in_explorer', args: { root: 'appdata', path: 'secret' } })
    ).toMatch(/not allowed/i)

    const entries = useActionLogStore.getState().entries
    expect(entries).toHaveLength(5)
    expect(entries.map((e) => [e.action, e.status, e.reason])).toEqual([
      ['reveal_in_explorer', 'rejected', 'denied-root'],
      ['open_file', 'rejected', 'blocked-type'],
      ['open_file', 'rejected', 'path-traversal'],
      ['open_folder', 'rejected', 'path-traversal'],
      ['open_app', 'rejected', 'blocked-target'],
    ])
  })

  it('enforces permission switches and logs permission-denied rejections without touching the OS', async () => {
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS, openApps: false, files: false },
    })

    expect(await runAction({ name: 'open_app', args: { name: 'chrome' } })).toMatch(
      /not allowed to open apps/i
    )
    expect(await runAction({ name: 'focus_window', args: { name: 'VS Code' } })).toMatch(
      /not allowed to switch or focus windows/i
    )
    expect(await runAction({ name: 'open_file', args: { query: 'resume' } })).toMatch(
      /not allowed to open your files and folders/i
    )
    expect(await runAction({ name: 'reveal_in_explorer', args: { query: 'resume' } })).toMatch(
      /not allowed to open your files and folders/i
    )

    expect(senti.openApp).not.toHaveBeenCalled()
    expect(senti.focusWindow).not.toHaveBeenCalled()
    expect(senti.openFile).not.toHaveBeenCalled()
    expect(senti.revealInExplorer).not.toHaveBeenCalled()

    const entries = useActionLogStore.getState().entries
    expect(entries).toHaveLength(4)
    expect(entries.every((e) => e.status === 'rejected' && e.reason === 'permission-denied')).toBe(
      true
    )
  })

  it('gates actions behind interactive confirmation when confirmActions is enabled and logs both denials and approvals', async () => {
    useSettingsStore.setState({ confirmActions: true })

    // 1. Start an action and verify it blocks on user confirmation before calling the OS bridge
    const deniedPromise = runAction({ name: 'open_app', args: { name: 'chrome' } }, 'remote')
    const pending1 = useActionConfirmStore.getState().pending
    expect(pending1).toMatchObject({
      action: 'open_app',
      target: 'chrome',
      source: 'remote',
    })
    expect(senti.setHudInteractive).toHaveBeenCalledWith(true)
    expect(senti.openApp).not.toHaveBeenCalled()

    // Render the confirmation modal while pending
    const modalHtml = renderClientMarkup(React.createElement(ActionConfirmationModal))
    expect(modalHtml).toContain('Confirm desktop action')
    expect(modalHtml).toContain('Open application')
    expect(modalHtml).toContain('chrome')
    expect(modalHtml).toContain('Deny')
    expect(modalHtml).toContain('Allow')

    // Deny the request — OS bridge must NOT run, and log must record user-cancelled
    useActionConfirmStore.getState().denyCurrent(useActionConfirmStore.getState().pending!.id)
    const deniedOutcome = await deniedPromise
    expect(deniedOutcome).toBe('Cancelled — I did not run that action.')
    expect(senti.openApp).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'open_app',
      status: 'rejected',
      reason: 'user-cancelled',
    })

    // 2. Start another action and approve it — OS bridge runs and log records executed
    const approvedPromise = runLocalAppAction({ name: 'open_app', args: { name: 'chrome' } }, 'voice')
    expect(useActionConfirmStore.getState().pending?.action).toBe('open_app')
    useActionConfirmStore.getState().approveCurrent(useActionConfirmStore.getState().pending!.id)
    const approvedOutcome = await approvedPromise
    expect(approvedOutcome).toEqual({ text: 'Opening Chrome.', unknown: false })
    expect(senti.openApp).toHaveBeenCalledWith('chrome')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({
      action: 'open_app',
      target: 'Chrome',
      status: 'executed',
    })
  })

  it('renders executed and blocked attempts visibly in DesktopActionLog and WakeHud', async () => {
    await runAction({ name: 'focus_window', args: { name: 'VS Code' } }, 'voice')
    senti.openFile.mockResolvedValueOnce({ ok: false, error: 'path-traversal' })
    await runAction({ name: 'open_file', args: { query: '../../etc/passwd' } }) // voice still gets the native path refusal
    await runAction({ name: 'run_shell', args: { cmd: 'calc' } }, 'remote')

    const logHtml = renderClientMarkup(React.createElement(DesktopActionLog))
    expect(logHtml).toContain('Recent desktop actions')
    expect(logHtml).toContain('Focus window')
    expect(logHtml).toContain('main.ts - Visual Studio Code')
    expect(logHtml).toContain('Executed')
    expect(logHtml).toContain('Blocked')
    expect(logHtml).toContain('Path blocked')
    expect(logHtml).toContain('Not allowlisted')
    expect(logHtml).toContain('run_shell')

    useWakeStore.setState({ state: 'speaking', detail: 'Switched to Visual Studio Code.' })
    const hudHtml = renderClientMarkup(React.createElement(WakeHud))
    expect(hudHtml).toContain('hud-recent-actions')
    expect(hudHtml).toContain('Focus window')
    expect(hudHtml).toContain('Blocked action (run_shell)')
  })

  it('caps the action log at ACTION_LOG_LIMIT and supports clearing', async () => {
    for (let i = 0; i < ACTION_LOG_LIMIT + 6; i++) {
      await runAction({ name: 'lock_workstation', args: {} }, 'voice')
    }
    expect(useActionLogStore.getState().entries).toHaveLength(ACTION_LOG_LIMIT)

    useActionLogStore.getState().clearLog()
    expect(useActionLogStore.getState().entries).toHaveLength(0)
  })
})
