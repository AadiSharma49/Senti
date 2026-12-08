import { randomUUID } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_QUIET_HOURS, type ProactiveLogEntry, type ProactivePolicy } from '../../../../shared/proactiveTypes'

function origin(seed: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  })
  vi.stubGlobal('crypto', { randomUUID })
  return data
}

function native() {
  const data: { policy: ProactivePolicy | null; entries: ProactiveLogEntry[] | null; policySaveFailed?: true } = { policy: null, entries: null }
  const bridge = {
    readProactiveData: vi.fn(() => structuredClone(data)),
    saveProactivePolicy: vi.fn((policy: ProactivePolicy) => { data.policy = structuredClone(policy); return true }),
    saveProactiveLog: vi.fn((entries: ProactiveLogEntry[]) => { data.entries = structuredClone(entries); return true }),
  }
  vi.stubGlobal('window', { senti: bridge })
  return { data, bridge }
}

async function boot() {
  vi.resetModules()
  const { useSettingsStore: settings } = await import('../../state/settingsStore')
  const { useProactiveLogStore: log } = await import('../../state/proactiveLogStore')
  return { settings, log }
}

afterEach(() => vi.unstubAllGlobals())

it('migrates the old opt-out, schedule and history once; another origin cannot replace them', async () => {
  const quietHours = { enabled: true, start: '08:00', end: '16:00' }
  const row = { id: 'a', at: 1, text: 'Remembered', reason: 'Learned a fact', memoryId: 'fact' }
  const first = origin({ 'senti:permissions': { proactive: false }, 'senti:quietHours': quietHours,
    'senti:proactiveLog': [{ ...row, windowTitle: 'private' }] })
  const { data, bridge } = native()
  const { log } = await boot()
  expect(data.policy).toEqual({ enabled: false, quietHours })
  expect(data.entries).toEqual([row])
  expect(first.has('senti:proactiveLog')).toBe(false)
  log.getState().record('Another remark', 'Idle')
  expect(first.has('senti:proactiveLog')).toBe(false)

  const second = origin({ 'senti:permissions': { proactive: true }, 'senti:proactiveLog': [row] })
  const next = await boot()
  expect(next.settings.getState().permissions.proactive).toBe(false)
  expect(next.settings.getState().quietHours).toEqual(quietHours)
  expect(next.log.getState().entries).toEqual(data.entries)
  expect(bridge.saveProactivePolicy).toHaveBeenCalledTimes(1)
  expect(bridge.saveProactiveLog).toHaveBeenCalledTimes(2)
  next.log.getState().forgetLoggedMemories(['fact'])
  expect(data.entries?.map(r => r.text)).toEqual(['Another remark'])
  expect(second.has('senti:proactiveLog')).toBe(false)
  expect((await boot()).log.getState().entries).toEqual(data.entries)
})

it('saves the whole policy before notification and never writes it for unrelated permissions', async () => {
  origin()
  const { data, bridge } = native()
  const { settings } = await boot()
  const observed: (ProactivePolicy | null)[] = []
  settings.subscribe(() => observed.push(data.policy))
  settings.getState().setQuietHours({ start: '20:00' })
  settings.getState().setPermissions({ proactive: false })
  const quietHours = { ...DEFAULT_QUIET_HOURS, start: '20:00' }
  expect(observed).toEqual([{ enabled: true, quietHours }, { enabled: false, quietHours }])

  // Other windows may have a different in-memory policy. A partial edit
  // must not write a stale master switch or undo their schedule changes.
  settings.getState().setPermissions({ proactive: true })
  data.policy = { enabled: false, quietHours: { ...quietHours, end: '12:00' } }
  bridge.saveProactivePolicy.mockClear()
  settings.getState().setPermissions({ files: false })
  expect(bridge.saveProactivePolicy).not.toHaveBeenCalled()
  settings.getState().setQuietHours({ enabled: true })
  expect(data.policy).toEqual({ enabled: false, quietHours: { enabled: true, start: '20:00', end: '12:00' } })
})

it('keeps the switch off and history empty on native read errors without migrating stale data', async () => {
  const storage = origin({ 'senti:permissions': { proactive: true }, 'senti:proactiveLog': [] })
  const { bridge } = native()
  bridge.readProactiveData.mockImplementation(() => { throw new Error('Read failed') })
  const { settings, log } = await boot()
  expect(settings.getState().permissions.proactive).toBe(false)
  expect(log.getState().entries).toEqual([])
  settings.getState().setPermissions({ proactive: true })
  log.getState().record('Test', 'Test')
  expect(settings.getState().permissions.proactive).toBe(false)
  expect(bridge.saveProactivePolicy).not.toHaveBeenCalled()
  expect(bridge.saveProactiveLog).not.toHaveBeenCalled()
  expect(storage.has('senti:proactiveLog')).toBe(true)
})

it('warns after a failed native opt-out until a later explicit policy save succeeds', async () => {
  origin()
  const { data, bridge } = native()
  data.policy = { enabled: true, quietHours: DEFAULT_QUIET_HOURS }
  const { settings } = await boot()
  bridge.saveProactivePolicy.mockReturnValueOnce(false)
  settings.getState().setPermissions({ proactive: false })
  expect(settings.getState().permissions.proactive).toBe(false)
  expect(settings.getState().proactivePolicySaveFailed).toBe(true)
  settings.getState().setPermissions({ files: false })
  expect(settings.getState().proactivePolicySaveFailed).toBe(true)
  expect(bridge.saveProactivePolicy).toHaveBeenCalledTimes(1)
  settings.getState().setPermissions({ proactive: false })
  expect(data.policy.enabled).toBe(false)
  expect(settings.getState().proactivePolicySaveFailed).toBe(false)
})

it('shows the persistence warning by the controls after restarting with a native block marker', async () => {
  origin({ 'senti:permissions': { proactive: true } })
  const { data, bridge } = native()
  data.policy = { enabled: false, quietHours: DEFAULT_QUIET_HOURS }
  data.policySaveFailed = true
  const { settings } = await boot()
  expect(settings.getState().permissions.proactive).toBe(false)
  expect(bridge.saveProactivePolicy).not.toHaveBeenCalled()
  const { default: Controls } = await import('../../components/common/ProactiveControls')
  const html = renderToStaticMarkup(createElement(Controls, { onMemoryUndone: vi.fn() }))
  expect(html).toContain('role="alert"')
  expect(html).toContain('off for this session')
  expect(html).toContain('may return after restart')
  expect(html).toContain('Retry saving with proactive assistance off')
})

it('retains legacy history if native migration fails', async () => {
  const row = { id: 'a', at: 1, text: 'Reminder', reason: 'Idle' }
  const storage = origin({ 'senti:proactiveLog': [row] })
  const { bridge } = native()
  bridge.saveProactiveLog.mockReturnValue(false)
  expect((await boot()).log.getState().entries).toEqual([])
  expect(storage.get('senti:proactiveLog')).toBe(JSON.stringify([row]))
})

it('does not report a browser policy as saved when localStorage refuses the edit', async () => {
  origin()
  vi.stubGlobal('window', {})
  const { settings } = await boot()
  expect(settings.getState().permissions.proactive).toBe(true)
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('Read-only storage') })
  settings.getState().setQuietHours({ enabled: true })
  expect(settings.getState().permissions.proactive).toBe(false)
  expect(settings.getState().proactivePolicySaveFailed).toBe(true)
})

it('retains the policy in browser localStorage across reloads', async () => {
  origin()
  vi.stubGlobal('window', {})
  const { settings } = await boot()
  settings.getState().setPermissions({ proactive: false })
  settings.getState().setQuietHours({ enabled: true })
  settings.getState().setPermissions({ files: false })
  const next = (await boot()).settings.getState()
  expect(next.permissions).toMatchObject({ proactive: false, files: false })
  expect(next.quietHours).toEqual({ ...DEFAULT_QUIET_HOURS, enabled: true })
})
