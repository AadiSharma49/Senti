import { afterEach, expect, it, vi } from 'vitest'
import { systemContextForRequest } from '../systemInfo'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'
import { useSettingsStore } from '../../state/settingsStore'

const confirmation = useActionConfirmStore.getState

afterEach(() => {
  confirmation().resetConfirmations()
  useSettingsStore.setState({ confirmActions: false })
  vi.unstubAllGlobals()
})

it('does not read system details in ordinary chat, and only sends scoped vitals after diagnostics consent', async () => {
  const systemInfo = vi.fn().mockResolvedValue({
    os: 'Windows', cpu: 'Test CPU', cores: 4, ramUsedPct: 60, topProcesses: [{ name: 'test', memMB: 10 }],
    activeWindow: { title: 'private window', process: 'editor' }, habits: 'private journal',
  })
  const activeWindow = vi.fn()
  const activitySummary = vi.fn()
  vi.stubGlobal('window', { senti: { systemInfo, activeWindow, activitySummary } })
  useSettingsStore.setState({ confirmActions: true })
  useActionLogStore.setState({ entries: [] })

  expect(await systemContextForRequest('tell me a joke')).toEqual({})
  expect(systemInfo).not.toHaveBeenCalled()
  const denied = systemContextForRequest('why is my PC slow?')
  expect(confirmation().pending?.action).toBe('read_system_context')
  confirmation().denyCurrent(confirmation().pending!.id)
  expect(await denied).toMatchObject({ denied: expect.stringMatching(/^Cancelled/) })
  expect(systemInfo).not.toHaveBeenCalled()

  const accepted = systemContextForRequest('why is this PC so slow?')
  confirmation().approveCurrent(confirmation().pending!.id)
  const { system } = await accepted
  expect(systemInfo).toHaveBeenCalledOnce()
  expect(system).toContain('Top memory: test')
  expect(system).not.toMatch(/private window|private journal/)
  expect(activeWindow).not.toHaveBeenCalled()
  expect(activitySummary).not.toHaveBeenCalled()
  expect(useActionLogStore.getState().entries[0]).toMatchObject({ action: 'read_system_context', status: 'executed' })
})
