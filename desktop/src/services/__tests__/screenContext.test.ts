import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_QUIET_HOURS } from '../../../../shared/proactiveTypes'
import { NO_FOCUS } from '../../../../shared/focusTypes'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'
import { useScreenContextStore } from '../../state/screenContextStore'
import { backoffDelay, startScreenContext, stopScreenContext, WATCH_INTERVAL_MS } from '../screenContext'

const apiMock = vi.hoisted(() => vi.fn())
const contextStillMock = vi.hoisted(() => vi.fn())
const setContextCaptureMock = vi.hoisted(() => vi.fn())

vi.mock('../api', () => ({ api: apiMock }))
vi.mock('../screenShare', () => ({
  contextStill: contextStillMock,
  setContextCapture: setContextCaptureMock,
}))

describe('screenContext — opt-in background screen watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, quietHours: DEFAULT_QUIET_HOURS, focusMode: NO_FOCUS })
    useScreenContextStore.getState().reset()
    contextStillMock.mockResolvedValue('data:image/jpeg;base64,' + 'A'.repeat(500))
    apiMock.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        context: {
          summary: 'Editing TypeScript in VS Code',
          apps: ['VS Code'],
          activity: 'coding',
          label: 'Coding in VS Code',
        },
      },
    })
  })

  afterEach(() => {
    stopScreenContext()
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, quietHours: DEFAULT_QUIET_HOURS, focusMode: NO_FOCUS })
    useScreenContextStore.getState().reset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('defaults watchScreen to false and does not capture or poll until opted in', async () => {
    expect(DEFAULT_PERMISSIONS.watchScreen).toBe(false)
    expect(DEFAULT_PERMISSIONS.seeScreen).toBe(true)

    startScreenContext()
    expect(setContextCaptureMock).toHaveBeenCalledWith(null)
    expect(useScreenContextStore.getState().watching).toBe(false)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(contextStillMock).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('starts watching when watchScreen is toggled on, parses { context }, and clears on toggle off', async () => {
    startScreenContext()
    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })

    expect(setContextCaptureMock).toHaveBeenLastCalledWith(expect.any(Function))
    expect(useScreenContextStore.getState().watching).toBe(true)

    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(contextStillMock).toHaveBeenCalledTimes(1)
    expect(apiMock).toHaveBeenCalledTimes(1)
    expect(useScreenContextStore.getState().current).toMatchObject({
      summary: 'Editing TypeScript in VS Code',
      apps: ['VS Code'],
      activity: 'coding',
      label: 'Coding in VS Code',
    })

    // Turning watchScreen off immediately disables capture and wipes cached screen context.
    useSettingsStore.getState().setPermissions({ watchScreen: false })
    expect(setContextCaptureMock).toHaveBeenLastCalledWith(null)
    expect(useScreenContextStore.getState().watching).toBe(false)
    expect(useScreenContextStore.getState().current).toBeNull()

    await vi.advanceTimersByTimeAsync(15_000)
    expect(contextStillMock).toHaveBeenCalledTimes(1)
  })

  it.each(['proactive', 'watchScreen', 'seeScreen'] as const)(
    'revokes a pending still when %s is turned off and immediately back on', async key => {
      const { setPermissions } = useSettingsStore.getState()
      setPermissions({ watchScreen: true, proactive: false })
      startScreenContext()
      await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
      expect(contextStillMock).not.toHaveBeenCalled()
      expect(useScreenContextStore.getState().watching).toBe(false)

      setPermissions({ proactive: true })
      let finish!: (image: string) => void
      contextStillMock.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
      await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
      expect(contextStillMock).toHaveBeenCalledOnce()
      setPermissions({ [key]: false })
      setPermissions({ [key]: true })
      finish('stale')
      await vi.advanceTimersByTimeAsync(0)
      expect(apiMock).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
      expect(contextStillMock).toHaveBeenCalledTimes(2)
      expect(apiMock).toHaveBeenCalledOnce()
      expect(apiMock).toHaveBeenCalledWith('/api/device/vision', expect.objectContaining({ proactive: true }))
    },
  )

  it('drops a pending response even when the renderer slept through the whole quiet interval', async () => {
    vi.setSystemTime(new Date(2026, 0, 15, 21, 59, 55))
    const { setPermissions, setQuietHours } = useSettingsStore.getState()
    setPermissions({ watchScreen: true })
    setQuietHours({ enabled: true })
    let finish!: (value: unknown) => void
    apiMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    startScreenContext()
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(apiMock).toHaveBeenCalledOnce()

    vi.setSystemTime(new Date(2026, 0, 16, 7, 1))
    finish({ ok: true, data: { summary: 'Before sleep' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(useScreenContextStore.getState().history).toEqual([])
    expect(setContextCaptureMock).toHaveBeenLastCalledWith(null)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(useScreenContextStore.getState().current?.summary).toBe('Editing TypeScript in VS Code')
  })

  it('stops capturing for focus mode — a call, a presentation, a full-screen app — and resumes when it ends', async () => {
    const setFocus = (reason: 'call' | 'presentation' | 'fullscreen' | null) =>
      useSettingsStore.setState({ focusMode: { reason, app: reason ? 'zoom' : null, since: reason ? 1 : 0 } })
    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
    startScreenContext()
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(useScreenContextStore.getState().current?.summary).toBe('Editing TypeScript in VS Code')

    for (const reason of ['call', 'presentation', 'fullscreen'] as const) {
      setFocus(reason)
      expect(setContextCaptureMock).toHaveBeenLastCalledWith(null)
      expect(useScreenContextStore.getState().watching).toBe(false)
      expect(useScreenContextStore.getState().current).toBeNull()
    }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(contextStillMock).toHaveBeenCalledTimes(1)
    expect(apiMock).toHaveBeenCalledTimes(1)

    // With the call over, watching starts again from a clean slate.
    setFocus(null)
    expect(useScreenContextStore.getState().watching).toBe(true)
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(contextStillMock).toHaveBeenCalledTimes(2)
    expect(useScreenContextStore.getState().current?.summary).toBe('Editing TypeScript in VS Code')
  })

  it('forgets recorded observations without stopping the watcher or restoring deleted summaries', async () => {
    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
    startScreenContext()
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(useScreenContextStore.getState().history.map((entry) => entry.summary)).toEqual(['Editing TypeScript in VS Code'])

    useScreenContextStore.getState().clearHistory()
    expect(useScreenContextStore.getState()).toMatchObject({ history: [], current: null, justUpdated: false, watching: true })
    expect(useSettingsStore.getState().permissions.watchScreen).toBe(true)

    // A new observation can arrive, but the previous one must stay gone.
    contextStillMock.mockResolvedValue('data:image/jpeg;base64,' + 'B'.repeat(500))
    apiMock.mockResolvedValueOnce({ ok: true, status: 200, data: { context: { summary: 'Reading documentation' } } })
    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    const { current, history } = useScreenContextStore.getState()
    expect(current?.summary).toBe('Reading documentation')
    expect(history).toEqual([current])
  })

  it('never double-arms timers across repeated start calls or stop/restart mid-request', async () => {
    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })

    let resolveInFlight!: (v: unknown) => void
    apiMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve
        })
    )

    startScreenContext()
    startScreenContext()
    startScreenContext()

    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(apiMock).toHaveBeenCalledTimes(1)

    // Stop and restart while the first generation's API request is still pending.
    stopScreenContext()
    contextStillMock.mockResolvedValue('data:image/jpeg;base64,' + 'B'.repeat(500))
    startScreenContext()

    // Completing the stale request must not push stale data or arm a second timer.
    resolveInFlight({
      ok: true,
      status: 200,
      data: { context: { summary: 'Stale frame', apps: [], activity: 'idle', label: 'Stale' } },
    })
    await Promise.resolve()
    expect(useScreenContextStore.getState().current).toBeNull()

    await vi.advanceTimersByTimeAsync(WATCH_INTERVAL_MS)
    expect(apiMock).toHaveBeenCalledTimes(2)
    expect(useScreenContextStore.getState().current?.summary).toBe('Editing TypeScript in VS Code')
  })

  it('backs off exponentially on transient errors without poisoning change detection, then recovers', async () => {
    expect(backoffDelay(0)).toBe(3000)
    expect(backoffDelay(1)).toBe(6000)
    expect(backoffDelay(2)).toBe(12000)
    expect(backoffDelay(5)).toBe(60000)

    useSettingsStore.getState().setPermissions({ watchScreen: true, seeScreen: true })
    apiMock
      .mockResolvedValueOnce({ ok: false, status: 503, data: { error: 'Vision busy' } })
      .mockRejectedValueOnce(new Error('network down'))

    startScreenContext()

    // 1st attempt at 3s fails with 503 -> backs off 6s (not 3s), and static screen still retries!
    await vi.advanceTimersByTimeAsync(3000)
    expect(apiMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(apiMock).toHaveBeenCalledTimes(1)

    // At +6s (t=9s), 2nd attempt rejects -> backs off 12s.
    await vi.advanceTimersByTimeAsync(3000)
    expect(apiMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(11_900)
    expect(apiMock).toHaveBeenCalledTimes(2)

    // At +12s (t=21s), 3rd attempt succeeds on the same frame and resets cadence to 3s.
    await vi.advanceTimersByTimeAsync(100)
    expect(apiMock).toHaveBeenCalledTimes(3)
    expect(useScreenContextStore.getState().current?.summary).toBe('Editing TypeScript in VS Code')
  })
})
