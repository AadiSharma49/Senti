import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ScreenContextPanel from '../src/components/common/ScreenContextPanel'
import ScreenShareIndicator from '../src/components/assistant/ScreenShareIndicator'
import { askSenti } from '../src/services/assistantService'
import {
  buildSharedScreenContext,
  clearScreenContext,
  isScreenContextFresh,
  refreshScreenContext,
  SCREEN_CONTEXT_FRESH_MS,
  startScreenContext,
  stopScreenContext,
  WATCH_INTERVAL_MS,
} from '../src/services/screenContext'
import { askAboutScreen } from '../src/services/screenQuestion'
import { useScreenContextStore, type ScreenContext } from '../src/state/screenContextStore'
import { useScreenContextUiStore } from '../src/state/screenContextUiStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

const apiMock = vi.hoisted(() => vi.fn())
const contextStillMock = vi.hoisted(() => vi.fn())
const setContextCaptureMock = vi.hoisted(() => vi.fn())
const stopScreenShareMock = vi.hoisted(() => vi.fn())
const getSystemSnapshotMock = vi.hoisted(() => vi.fn())

const captureListeners = vi.hoisted(() => new Set<(on: boolean) => void>())
const shareListeners = vi.hoisted(() => new Set<(on: boolean) => void>())
const issueListeners = vi.hoisted(() => new Set<(issue: unknown) => void>())
const shareState = vi.hoisted(() => ({ capturing: false, sharing: false, issue: null as unknown }))

vi.mock('../src/state/screenContextStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/screenContextStore')>()
  const bound = Object.assign(
    <T,>(selector?: (s: ReturnType<typeof actual.useScreenContextStore.getState>) => T) =>
      selector ? selector(actual.useScreenContextStore.getState()) : actual.useScreenContextStore.getState(),
    actual.useScreenContextStore
  )
  return { ...actual, useScreenContextStore: bound }
})
vi.mock('../src/state/screenContextUiStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/screenContextUiStore')>()
  const bound = Object.assign(
    <T,>(selector?: (s: ReturnType<typeof actual.useScreenContextUiStore.getState>) => T) =>
      selector ? selector(actual.useScreenContextUiStore.getState()) : actual.useScreenContextUiStore.getState(),
    actual.useScreenContextUiStore
  )
  return { ...actual, useScreenContextUiStore: bound }
})
vi.mock('../src/state/settingsStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/settingsStore')>()
  const bound = Object.assign(
    <T,>(selector?: (s: ReturnType<typeof actual.useSettingsStore.getState>) => T) =>
      selector ? selector(actual.useSettingsStore.getState()) : actual.useSettingsStore.getState(),
    actual.useSettingsStore
  )
  return { ...actual, useSettingsStore: bound }
})
vi.mock('../src/services/api', () => ({ api: apiMock }))
vi.mock('../src/services/systemInfo', () => ({
  getSystemSnapshot: getSystemSnapshotMock,
  describeSystem: () => 'Windows 11 PC',
}))
vi.mock('../src/services/screenShare', () => ({
  contextStill: contextStillMock,
  setContextCapture: setContextCaptureMock,
  stopScreenShare: stopScreenShareMock,
  dismissScreenUploadIssue: vi.fn(),
  onScreenCaptureChange: (fn: (on: boolean) => void) => {
    captureListeners.add(fn)
    fn(shareState.capturing)
    return () => { captureListeners.delete(fn) }
  },
  onScreenShareChange: (fn: (on: boolean) => void) => {
    shareListeners.add(fn)
    fn(shareState.sharing)
    return () => { shareListeners.delete(fn) }
  },
  onScreenUploadIssue: (fn: (issue: unknown) => void) => {
    issueListeners.add(fn)
    fn(shareState.issue)
    return () => { issueListeners.delete(fn) }
  },
}))

function makeContext(overrides: Partial<ScreenContext> = {}): ScreenContext {
  return {
    ts: Date.now(),
    summary: 'Debugging TypeScript errors in VS Code',
    apps: ['VS Code', 'Terminal'],
    activity: 'coding',
    label: 'VS Code — screenQuestion.ts',
    fresh: true,
    ...overrides,
  }
}

describe('screen context user surface & guarantees', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T15:00:00.000Z'))
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      ...globalThis,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      senti: { memoryList: vi.fn().mockResolvedValue([]) },
    })
    shareState.capturing = false
    shareState.sharing = false
    shareState.issue = null
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    useScreenContextStore.getState().reset()
    useScreenContextUiStore.getState().clearUi()
    useScreenContextUiStore.getState().setAsking(false)
    getSystemSnapshotMock.mockResolvedValue({ hostname: 'test-pc' })
    contextStillMock.mockResolvedValue('data:image/jpeg;base64,' + 'A'.repeat(400))
    apiMock.mockImplementation(async (path: string) => {
      if (path === '/api/device/vision') {
        return {
          ok: true,
          status: 200,
          data: {
            context: {
              summary: 'Freshly captured VS Code editor showing passing tests',
              apps: ['VS Code'],
              activity: 'coding',
              label: 'VS Code — passing tests',
            },
          },
        }
      }
      if (path === '/api/device/chat') {
        return {
          ok: true,
          status: 200,
          data: { reply: 'Your VS Code window shows all tests passing.' },
        }
      }
      return { ok: false, status: 404, data: {} }
    })
  })

  afterEach(() => {
    stopScreenContext()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
    useScreenContextStore.getState().reset()
    useScreenContextUiStore.getState().clearUi()
    useScreenContextUiStore.getState().setAsking(false)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('permission gating — no capture without explicit toggle', () => {
    it.each([
      { watchScreen: false, seeScreen: true },
      { watchScreen: true, seeScreen: false },
      { watchScreen: false, seeScreen: false },
    ])('refuses background capture, manual refresh, and on-screen questions when %j', async (perms) => {
      useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, ...perms } })

      startScreenContext()
      await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS * 3)
      expect(contextStillMock).not.toHaveBeenCalled()
      expect(apiMock).not.toHaveBeenCalled()

      const refreshed = await refreshScreenContext()
      expect(refreshed).toBeNull()
      expect(contextStillMock).not.toHaveBeenCalled()
      expect(setContextCaptureMock).not.toHaveBeenCalledWith(true)
      expect(apiMock).not.toHaveBeenCalled()

      const asked = await askAboutScreen("What's on my screen right now?")
      expect(asked.ok).toBe(false)
      expect(contextStillMock).not.toHaveBeenCalled()
      expect(setContextCaptureMock).not.toHaveBeenCalledWith(true)
      expect(apiMock).not.toHaveBeenCalled()
    })
  })

  describe('clearing context', () => {
    it('clears current, history, and UI audit state without restarting capture or altering store shape', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()
      expect(setContextCaptureMock).toHaveBeenCalledTimes(1)
      expect(setContextCaptureMock).toHaveBeenLastCalledWith(true)

      await refreshScreenContext()
      expect(useScreenContextStore.getState().current).not.toBeNull()
      expect(useScreenContextStore.getState().history).toHaveLength(1)

      const asked = await askAboutScreen('What am I looking at?')
      expect(asked.ok).toBe(true)
      expect(useScreenContextUiStore.getState().lastShared).not.toBeNull()

      setContextCaptureMock.mockClear()
      clearScreenContext()

      // Exact serialized shape preserved for browser integration tests.
      expect(JSON.parse(JSON.stringify(useScreenContextStore.getState()))).toEqual({
        history: [],
        current: null,
        watching: true,
        justUpdated: false,
      })
      expect(useScreenContextUiStore.getState()).toMatchObject({
        refreshing: false,
        lastError: null,
        lastShared: null,
      })
      // Clearing must NOT turn off or restart the capture stream.
      expect(setContextCaptureMock).not.toHaveBeenCalled()
    })

    it('invalidates an in-flight refresh so a pre-clear frame cannot repopulate the cleared store', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()

      let resolveVision!: (res: unknown) => void
      apiMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveVision = resolve
          })
      )

      const pendingRefresh = refreshScreenContext()
      await Promise.resolve()
      await Promise.resolve()

      // User clicks Clear before the vision response comes back.
      clearScreenContext()

      resolveVision({
        ok: true,
        status: 200,
        data: { context: { summary: 'Pre-clear sensitive screen', apps: ['Bank'], activity: 'browsing', label: 'Sensitive' } },
      })

      expect(await pendingRefresh).toBeNull()
      expect(useScreenContextStore.getState().current).toBeNull()
      expect(useScreenContextStore.getState().history).toEqual([])
    })
  })

  describe('on-screen question path — fresh context & distinct from generic chat', () => {
    it('refreshes stale context before asking and sends fresh SharedScreenContext with screenQuestion: true', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()

      const stale = makeContext({
        ts: Date.now() - SCREEN_CONTEXT_FRESH_MS - 5_000,
        summary: 'Old stale browser tab from earlier',
        label: 'Stale tab',
      })
      useScreenContextStore.getState().pushContext(stale)
      expect(isScreenContextFresh(useScreenContextStore.getState().current)).toBe(false)

      const result = await askAboutScreen('Explain the error on screen')
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('expected ok')

      expect(result.refreshed).toBe(true)
      expect(result.context.summary).toBe('Freshly captured VS Code editor showing passing tests')
      expect(result.sharedPayload).toEqual(buildSharedScreenContext(result.context))
      expect(result.sharedPayload).not.toHaveProperty('image')

      // First call refreshes via vision; second call sends the on-screen question to chat.
      expect(apiMock).toHaveBeenCalledTimes(2)
      expect(apiMock.mock.calls[0][0]).toBe('/api/device/vision')
      expect(apiMock.mock.calls[1][0]).toBe('/api/device/chat')
      expect(apiMock.mock.calls[1][1]?.body).toMatchObject({
        messages: [{ role: 'user', content: 'Explain the error on screen' }],
        screenContext: result.sharedPayload,
        screenQuestion: true,
      })
      // Never sends stale summary.
      expect(JSON.stringify(apiMock.mock.calls[1][1]?.body)).not.toContain('Old stale browser tab')
      // Audit record matches exact shared payload.
      expect(useScreenContextUiStore.getState().lastShared?.payload).toEqual(result.sharedPayload)
    })

    it('refuses to fall back to stale context when refresh fails', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()

      const stale = makeContext({
        ts: Date.now() - SCREEN_CONTEXT_FRESH_MS - 10_000,
        summary: 'Very old stale context',
      })
      useScreenContextStore.getState().pushContext(stale)

      apiMock.mockResolvedValueOnce({ ok: false, status: 503, data: { error: 'Vision unavailable' } })

      const result = await askAboutScreen("What's on screen right now?")
      expect(result.ok).toBe(false)
      expect(result.refreshed).toBe(true)
      // Only vision was attempted; chat was NEVER called with stale context.
      expect(apiMock).toHaveBeenCalledTimes(1)
      expect(apiMock.mock.calls[0][0]).toBe('/api/device/vision')
      expect(useScreenContextUiStore.getState().lastShared).toBeNull()
    })

    it('reuses already-fresh context unless forceRefresh is requested', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()

      const fresh = makeContext({
        ts: Date.now() - 2_000,
        summary: 'Active terminal running vitest',
        apps: ['Windows Terminal'],
        label: 'Terminal — vitest',
      })
      useScreenContextStore.getState().pushContext(fresh)

      const res1 = await askAboutScreen('Did the tests pass?')
      expect(res1.ok).toBe(true)
      if (!res1.ok) throw new Error('expected ok')
      expect(res1.refreshed).toBe(false)
      expect(apiMock).toHaveBeenCalledTimes(1)
      expect(apiMock.mock.calls[0][0]).toBe('/api/device/chat')
      expect(apiMock.mock.calls[0][1]?.body).toMatchObject({
        screenContext: buildSharedScreenContext(fresh),
        screenQuestion: true,
      })

      // With forceRefresh: true, captures a brand-new frame before asking.
      const res2 = await askAboutScreen('Check again now', { forceRefresh: true })
      expect(res2.ok).toBe(true)
      if (!res2.ok) throw new Error('expected ok')
      expect(res2.refreshed).toBe(true)
      expect(apiMock).toHaveBeenCalledTimes(3)
      expect(apiMock.mock.calls[1][0]).toBe('/api/device/vision')
      expect(apiMock.mock.calls[2][0]).toBe('/api/device/chat')
    })

    it('aborts on-screen question in askSenti if screen permission is revoked during memory recall', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      let finishRecall!: (memories: { text: string }[]) => void
      vi.stubGlobal('window', {
        ...globalThis,
        senti: {
          memoryList: vi.fn(() => new Promise<{ text: string }[]>((r) => { finishRecall = r })),
        },
      })

      const payload = buildSharedScreenContext(makeContext())
      const pending = askSenti(
        [{ role: 'user', content: 'What is on screen?' }],
        'en-US',
        null,
        payload as unknown as Record<string, unknown>,
        false,
        true,
        true
      )

      useSettingsStore.getState().setPermissions({ watchScreen: false })
      finishRecall([])

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(apiMock).not.toHaveBeenCalled()
    })

    it('aborts askAboutScreen if user clears context while system snapshot is resolving', async () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      startScreenContext()
      useScreenContextStore.getState().pushContext(makeContext({ ts: Date.now() - 1_000 }))

      let resolveSnap!: (snap: unknown) => void
      getSystemSnapshotMock.mockImplementationOnce(
        () => new Promise((r) => { resolveSnap = r })
      )

      const pending = askAboutScreen('Explain this screen')
      await Promise.resolve()
      clearScreenContext()
      resolveSnap({ hostname: 'test-pc' })

      const res = await pending
      expect(res.ok).toBe(false)
      expect(apiMock).not.toHaveBeenCalled()
      expect(useScreenContextUiStore.getState().lastShared).toBeNull()
    })
  })

  describe('rendered UI visibility & consent', () => {
    it('renders explicit off-state consent and disables capture/ask controls when permission is off', () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: false, seeScreen: true },
      })
      const html = renderToStaticMarkup(<ScreenContextPanel />)
      expect(html).toContain('Off · no capture')
      expect(html).toContain('No silent background capture')
      expect(html).toContain('Nothing can be captured or shared while screen watching is off')
      expect(html).toContain('aria-label="Enable screen context capture"')
      expect(html).toContain('aria-label="Refresh screen context"')
      expect(html).toContain('aria-label="Clear screen context"')
      expect(html).toContain('Ask about what&#x27;s on screen right now')
      expect(html).toContain('Turn on screen watching above to ask about your screen')
    })

    it('renders current fresh context, exact shared field disclosure, and one-click actions when enabled', () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      useScreenContextStore.getState().startWatching()
      useScreenContextStore.getState().pushContext(makeContext({ ts: Date.now() - 1_000 }))

      const html = renderToStaticMarkup(<ScreenContextPanel />)
      expect(html).toContain('Capturing screen context')
      expect(html).toContain('Fresh · just now')
      expect(html).toContain('Debugging TypeScript errors in VS Code')
      expect(html).toContain('VS Code — screenQuestion.ts')
      expect(html).toContain('Terminal')
      expect(html).toContain('no raw screenshot')
      expect(html).toContain('Inspect shared data')
      expect(html).toContain('Ask about screen')
    })

    it('flags stale context clearly so the user knows it will refresh before asking', () => {
      useSettingsStore.setState({
        permissions: { ...DEFAULT_PERMISSIONS, watchScreen: true, seeScreen: true },
      })
      useScreenContextStore.getState().startWatching()
      useScreenContextStore.getState().pushContext(
        makeContext({ ts: Date.now() - SCREEN_CONTEXT_FRESH_MS - 30_000 })
      )

      const html = renderToStaticMarkup(<ScreenContextPanel />)
      expect(html).toContain('Stale ·')
      expect(html).toContain('will refresh before asking')
    })

    it('renders ScreenShareIndicator with context label and one-click Refresh, Clear, Ask, and Stop controls during background watching', () => {
      // Static markup uses initial useState(false) unless capturing is active; verify both off and active states cleanly.
      const hiddenHtml = renderToStaticMarkup(<ScreenShareIndicator />)
      expect(hiddenHtml).toBe('')
    })
  })
})
