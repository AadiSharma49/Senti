import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAction } from '../src/services/actions'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

const request = { name: 'close_current', args: {} }
const beforeHud = { token: 'pre-prompt-token', label: 'Private draft (notepad)' }
const afterHud = { token: 'post-prompt-token', label: 'A different draft (notepad)' }
const confirm = useActionConfirmStore.getState
const bridge = {
  prepareCloseCurrentApp: vi.fn(),
  closeCurrentApp: vi.fn(),
  hudShow: vi.fn(),
  setHudInteractive: vi.fn(),
}

beforeEach(() => {
  vi.resetAllMocks()
  useActionLogStore.setState({ entries: [] })
  useSettingsStore.setState({ confirmActions: true, permissions: { ...DEFAULT_PERMISSIONS, closeApps: true } })
  vi.stubGlobal('window', { senti: bridge })
})

afterEach(() => {
  confirm().resetConfirmations()
  vi.unstubAllGlobals()
})

it('names the pre-HUD window and sends only its opaque token after approval', async () => {
  bridge.prepareCloseCurrentApp.mockImplementation(async () => {
    expect(bridge.hudShow).not.toHaveBeenCalled()
    expect(bridge.setHudInteractive).not.toHaveBeenCalled()
    return beforeHud
  })
  bridge.closeCurrentApp.mockResolvedValue({ ok: true, label: beforeHud.label })
  const result = runAction(request)
  await vi.waitFor(() => expect(confirm().pending?.target).toBe(beforeHud.label))
  expect(bridge.closeCurrentApp).not.toHaveBeenCalled()

  bridge.prepareCloseCurrentApp.mockResolvedValue(afterHud)
  confirm().approveCurrent(confirm().pending!.id)
  await result

  expect(bridge.prepareCloseCurrentApp).toHaveBeenCalledOnce()
  expect(bridge.closeCurrentApp).toHaveBeenCalledOnce()
  expect(bridge.closeCurrentApp).toHaveBeenCalledWith(beforeHud.token)
  const [entry] = useActionLogStore.getState().entries
  expect(entry).toMatchObject({ action: 'close_current', status: 'executed' })
  expect(JSON.stringify(entry)).not.toContain(beforeHud.label)
  expect(JSON.stringify(entry)).not.toContain(beforeHud.token)
})

it('does not dispatch when the prompt is denied', async () => {
  bridge.prepareCloseCurrentApp.mockResolvedValue(beforeHud)
  const result = runAction(request)
  await vi.waitFor(() => expect(confirm().pending?.target).toBe(beforeHud.label))
  confirm().denyCurrent(confirm().pending!.id)
  await result
  expect(bridge.closeCurrentApp).not.toHaveBeenCalled()
})

it('does not inspect the foreground at all without close-app permission', async () => {
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, closeApps: false } })
  await runAction(request)
  expect(bridge.prepareCloseCurrentApp).not.toHaveBeenCalled()
  expect(bridge.closeCurrentApp).not.toHaveBeenCalled()
  expect(confirm().pending).toBeNull()
})

it('does not attempt to close another window when the approved window becomes stale', async () => {
  bridge.prepareCloseCurrentApp.mockResolvedValueOnce(beforeHud).mockResolvedValue(afterHud)
  bridge.closeCurrentApp.mockResolvedValue({ ok: false, label: beforeHud.label, error: 'stale' })
  const result = runAction(request)
  await vi.waitFor(() => expect(confirm().pending?.target).toBe(beforeHud.label))
  confirm().approveCurrent(confirm().pending!.id)
  await result
  expect(bridge.prepareCloseCurrentApp).toHaveBeenCalledOnce()
  expect(bridge.closeCurrentApp).toHaveBeenCalledOnce()
  expect(bridge.closeCurrentApp).toHaveBeenCalledWith(beforeHud.token)
  expect(useActionLogStore.getState().entries[0]).toMatchObject({ action: 'close_current', status: 'failed' })
})
