import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAction, runLocalAppAction, runRemoteAction } from '../src/services/actions'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

const store = useActionConfirmStore.getState
const permit = () => store().approveCurrent(store().pending!.id)
const latest = () => useActionLogStore.getState().entries[0]
const bridge = {
  openApp: vi.fn(), openFile: vi.fn(), screenshotGrab: vi.fn(),
  memoryAdd: vi.fn(), api: vi.fn(), setHudInteractive: vi.fn(),
}

beforeEach(() => {
  vi.resetAllMocks()
  useActionLogStore.setState({ entries: [] })
  useSettingsStore.setState({ confirmActions: true, permissions: { ...DEFAULT_PERMISSIONS } })
  vi.stubGlobal('window', { senti: bridge })
})
afterEach(() => {
  store().resetConfirmations()
  vi.unstubAllGlobals()
})

it('does not let an approval or denial for a settled request decide the next queued action', async () => {
  bridge.openApp.mockResolvedValue({ ok: true, label: 'Calculator' })
  const first = runLocalAppAction({ name: 'open_app', args: { name: 'calculator' } })
  const second = runAction({ name: 'open_file', args: { query: 'report' } })
  const firstId = store().pending!.id
  expect(store().queueLength).toBe(2)

  store().approveCurrent(firstId)
  await first
  const secondId = store().pending!.id
  expect(secondId).not.toBe(firstId)
  store().approveCurrent(firstId)
  store().denyCurrent(firstId)
  expect(store().pending?.id).toBe(secondId)
  expect(bridge.openApp).toHaveBeenCalledOnce()
  expect(bridge.openFile).not.toHaveBeenCalled()

  store().denyCurrent(secondId)
  expect(await second).toMatch(/^Cancelled/)
  expect(bridge.openFile).not.toHaveBeenCalled()
  expect(latest()).toMatchObject({ action: 'open_file', status: 'rejected', reason: 'user-cancelled' })
})

it('rechecks the permission after approval on both fast-path and model/remote actions', async () => {
  const app = runLocalAppAction({ name: 'open_app', args: { name: 'calculator' } })
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, openApps: false } })
  permit()
  expect(await app).toMatchObject({ unknown: false, text: expect.stringMatching(/not allowed/) })
  expect(bridge.openApp).not.toHaveBeenCalled()

  const file = runRemoteAction({ name: 'open_file', args: { query: 'report' } })
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, files: false } })
  permit()
  expect(await file).toMatchObject({ status: 'rejected' })
  expect(bridge.openFile).not.toHaveBeenCalled()
  expect(latest()).toMatchObject({ source: 'remote', status: 'rejected', reason: 'permission-denied' })
})

it('shows the actual file argument in the prompt when the request supplies multiple fields', async () => {
  bridge.openFile.mockResolvedValue({ ok: true, label: 'report.pdf' })
  const args = { root: 'documents', name: 'archive.pdf', query: 'report.pdf' }
  const open = runAction({ name: 'open_file', args })
  expect(store().pending?.target).toBe('documents/report.pdf')
  args.query = 'other.pdf'
  permit()
  await open
  expect(bridge.openFile).toHaveBeenCalledWith({ ...args, query: 'report.pdf' })
})

it('gates private memory writes and logs the result without the fact', async () => {
  const fact = 'private information to save'
  bridge.memoryAdd.mockResolvedValue({ id: 'memory-1' })
  const save = runAction({ name: 'remember', args: { fact } })
  expect(bridge.memoryAdd).not.toHaveBeenCalled()
  expect(store().pending?.target).toBe(fact)
  permit()
  await save
  expect(bridge.memoryAdd).toHaveBeenCalledWith(fact)
  expect(latest()).toMatchObject({ action: 'remember', status: 'executed', target: '' })
  expect(JSON.stringify(latest())).not.toContain(fact)
})

it.each([false, true])('does not upload a frame revoked while capture was pending (re-enabled: %s)', async (reenable) => {
  useSettingsStore.setState({ confirmActions: false })
  let frame!: (data: string) => void
  bridge.screenshotGrab.mockReturnValue(new Promise(resolve => { frame = resolve }))
  const result = runAction({ name: 'look_at_screen', args: { question: 'private question' } })
  await vi.waitFor(() => expect(bridge.screenshotGrab).toHaveBeenCalledOnce())
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: false } })
  if (reenable) useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: true } })
  frame('mock frame')
  await result
  expect(bridge.api).not.toHaveBeenCalled()
  expect(latest()).toMatchObject({ status: 'rejected', reason: 'permission-denied', target: 'Screen' })
  expect(JSON.stringify(latest())).not.toContain('private question')
})

it('does not upload a frame captured after its voice turn was stopped', async () => {
  useSettingsStore.setState({ confirmActions: false })
  const controller = new AbortController()
  let frame!: (data: string) => void
  bridge.screenshotGrab.mockReturnValue(new Promise(resolve => { frame = resolve }))
  const result = runAction({ name: 'look_at_screen', args: {} }, 'voice', controller.signal)
  await vi.waitFor(() => expect(bridge.screenshotGrab).toHaveBeenCalledOnce())
  controller.abort()
  frame('mock frame')
  await result
  expect(bridge.api).not.toHaveBeenCalled()
  expect(latest()).toMatchObject({ status: 'rejected', reason: 'user-cancelled' })
})

it('does not record a failed vision analysis as executed, even on an HTTP success', async () => {
  bridge.screenshotGrab.mockResolvedValue('mock frame')
  bridge.api.mockResolvedValue({ ok: true, status: 200, data: { degraded: true, reply: 'Vision unavailable' } })
  const result = runAction({ name: 'look_at_screen', args: { question: 'private question' } })
  permit()
  await result
  expect(latest()).toMatchObject({ action: 'look_at_screen', status: 'failed', target: 'Screen' })
  expect(JSON.stringify(latest())).not.toContain('private question')
})

it('requires target-side approval for a remote share start even with optional confirmations off', async () => {
  useSettingsStore.setState({ confirmActions: false })
  const share = runRemoteAction({ name: 'screen_share', args: { on: true } })
  expect(store().pending).toMatchObject({ action: 'screen_share', target: 'start', source: 'remote' })
  store().denyCurrent(store().pending!.id)
  expect(await share).toMatchObject({ status: 'rejected' })
  expect(bridge.api).not.toHaveBeenCalled()
})

it('refuses voice-only or service-owned operations received as remote commands', async () => {
  for (const name of ['look_at_screen', 'take_screenshot', 'remote_file_read', 'remember', 'use_clipboard', 'use_editor_context']) {
    expect(await runRemoteAction({ name, args: {} })).toMatchObject({ status: 'rejected' })
    expect(latest()).toMatchObject({ action: name, reason: 'remote-restricted' })
  }
  expect(store().pending).toBeNull()
  expect(bridge.screenshotGrab).not.toHaveBeenCalled()
})

it('never lets the editor read be dispatched as a model or remote action', async () => {
  // The editor read is owned by the voice service, not by anything the model
  // or another device can ask for — raw code must not be reachable that way.
  useSettingsStore.setState({ confirmActions: false })
  expect(await runAction({ name: 'use_editor_context', args: {} }, 'voice')).toMatch(/not allowed/i)
  expect(latest()).toMatchObject({ action: 'use_editor_context', status: 'rejected', reason: 'remote-restricted' })
  expect(store().pending).toBeNull()
})
