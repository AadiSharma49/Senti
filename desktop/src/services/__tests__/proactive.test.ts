import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'
import { startProactive, stopProactive } from '../proactive'

const m = vi.hoisted(() => ({
  ask: vi.fn(), say: vi.fn(), snapshot: vi.fn(), reflect: vi.fn(), engage: vi.fn(),
}))
vi.mock('../assistantService', () => ({ askSenti: m.ask }))
vi.mock('../systemInfo', () => ({ getSystemSnapshot: m.snapshot, describeSystem: vi.fn() }))
vi.mock('../greetingService', async importOriginal => ({
  ...await importOriginal<typeof import('../greetingService')>(), deviceLang: () => 'en-US', say: m.say,
}))
vi.mock('../reflection', () => ({ reflect: m.reflect }))
vi.mock('../../state/wakeStore', async () => {
  const { create } = await import('zustand')
  return { useWakeStore: create(() => ({ state: 'listening', talking: false, detail: '', engage: m.engage })) }
})

const bridge = { activeWindow: vi.fn(), activityRecord: vi.fn(), hudShowProactive: vi.fn(), hudHide: vi.fn() }
const reply = { text: 'Want a hand?', audio: null, action: null }
const settings = useSettingsStore.getState
const entries = () => useProactiveLogStore.getState().entries
const local = (hour: number, minute: number, second = 0) => new Date(2026, 0, 15, hour, minute, second)
const TICK = 30_000
const WARMUP = 3 * 60_000

function stallReply() {
  let finish!: (value: typeof reply) => void
  m.ask.mockReturnValueOnce(new Promise<typeof reply>(resolve => { finish = resolve }))
  return async () => {
    finish(reply)
    await vi.advanceTimersByTimeAsync(0)
  }
}

async function startHelpOffer() {
  // Dwell on one window through a conversation so the next remark offers help
  // and would engage the listener if it weren't cancelled.
  useWakeStore.setState({ talking: true })
  startProactive()
  await vi.advanceTimersByTimeAsync(WARMUP + 36 * 60_000)
  expect(m.ask).not.toHaveBeenCalled()
  useWakeStore.setState({ talking: false })
  await vi.advanceTimersByTimeAsync(TICK)
  expect(m.ask).toHaveBeenCalledOnce()
}

function expectNoRemark() {
  expect(bridge.hudShowProactive).not.toHaveBeenCalled()
  expect(useWakeStore.setState).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'speaking' }))
  expect(m.say).not.toHaveBeenCalled()
  expect(m.engage).not.toHaveBeenCalled()
  expect(entries()).toEqual([])
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(local(10, 0))
  vi.clearAllMocks()
  vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: () => null })
  vi.stubGlobal('window', { senti: bridge, setInterval, clearInterval, setTimeout, clearTimeout })
  useProactiveLogStore.setState({ entries: [] })
  settings().setPermissions({ proactive: true })
  settings().setQuietHours({ enabled: false, start: '22:00', end: '07:00' })
  bridge.activeWindow.mockResolvedValue({ title: 'Practice puzzle', process: 'game' })
  bridge.hudShowProactive.mockReturnValue(true)
  m.ask.mockResolvedValue(reply)
  m.say.mockResolvedValue(undefined)
  m.snapshot.mockResolvedValue(null)
  m.reflect.mockResolvedValue([])
  useWakeStore.setState({ state: 'listening', talking: false, detail: '' })
  vi.spyOn(useWakeStore, 'setState')
})
afterEach(() => {
  stopProactive()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('proactive remarks', () => {
  it.each([
    { name: 'overnight', boot: local(23, 56), start: '23:59', end: '00:01' },
    { name: 'daytime', boot: local(11, 57), start: '12:00', end: '12:02' },
  ])('does no work during $name quiet hours and resumes at the exact end', async ({ boot, start, end }) => {
    vi.setSystemTime(boot)
    settings().setQuietHours({ enabled: true, start, end })
    startProactive()
    // The warmup ends at quiet start. Exercise that tick and each quiet tick after it.
    await vi.advanceTimersByTimeAsync(WARMUP + 4 * TICK - 1)
    expect(bridge.activeWindow).not.toHaveBeenCalled()
    expect(bridge.activityRecord).not.toHaveBeenCalled()
    expect(m.reflect).not.toHaveBeenCalled()
    expect(m.snapshot).not.toHaveBeenCalled()
    expect(m.ask).not.toHaveBeenCalled()
    expectNoRemark()

    await vi.advanceTimersByTimeAsync(1)
    expect(m.ask).toHaveBeenCalledOnce()
    expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
    expect(m.say).toHaveBeenCalledOnce()
    expect(entries()).toHaveLength(1)
  })

  it('does not publish the text or attempt speech when native HUD delivery is denied', async () => {
    bridge.hudShowProactive.mockReturnValue(false)
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
    expect(useWakeStore.getState().detail).toBe('')
    expect(m.say).not.toHaveBeenCalled()
    expect(entries()).toEqual([])
  })

  it('suppresses the HUD, speech and followup for a pending offer during long manual playback', async () => {
    const actual = await vi.importActual<typeof import('../greetingService')>('../greetingService')
    let end!: () => void
    vi.stubGlobal('Audio', class {
      onended!: () => void
      play() { end = this.onended; return Promise.resolve() }
    })
    const finish = stallReply()
    await startHelpOffer()
    const reply = actual.say({ text: 'Manual reply', audio: 'data:audio/mock' }, 'en-US')
    await vi.advanceTimersByTimeAsync(60_000)
    await reply
    await finish()
    expectNoRemark()
    end()
    await vi.advanceTimersByTimeAsync(TICK)
    expect(m.engage).toHaveBeenCalledOnce()
  })

  it('drops a reply that arrives at quiet start, even before the next tick', async () => {
    vi.setSystemTime(local(21, 56, 59))
    settings().setQuietHours({ enabled: true })
    const finish = stallReply()
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.ask).toHaveBeenCalledOnce() // 21:59:59
    await vi.advanceTimersByTimeAsync(1000)
    await finish()
    expectNoRemark()
  })

  it('drops a pending reply on resume after sleeping through the entire quiet interval', async () => {
    settings().setQuietHours({ enabled: true, start: '10:05', end: '11:00' })
    const finish = stallReply()
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.ask).toHaveBeenCalledOnce() // 10:03, before quiet hours

    // Jump the wall clock without running observation or quiet-boundary timers.
    vi.setSystemTime(local(11, 1))
    await finish()
    expectNoRemark()
  })

  it('does not revive a pending reply when an all-day quiet-hours edit is reverted', async () => {
    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    const finish = stallReply()
    startProactive()
    await vi.advanceTimersByTimeAsync(WARMUP)
    expect(m.ask).toHaveBeenCalledOnce() // 10:03, outside the overnight schedule
    settings().setQuietHours({ end: '22:00' }) // equal endpoints: quiet all day
    settings().setQuietHours({ end: '07:00' }) // allowed again, without an intervening tick
    await finish()
    expectNoRemark()
  })

  it('aborts an active help offer at quiet start and restores the previous wake state', async () => {
    vi.setSystemTime(local(21, 20, 29))
    settings().setQuietHours({ enabled: true, start: '22:00', end: '07:00' })
    const previous = { state: 'listening', detail: 'Waiting for a wake word' } as const
    useWakeStore.setState(previous)
    let finishSpeech!: () => void
    m.say.mockReturnValueOnce(new Promise<void>(resolve => { finishSpeech = resolve }))
    await startHelpOffer() // speaking at 21:59:59; next observation isn't until 22:00:29
    expect(m.say).toHaveBeenCalledOnce()
    const signal: AbortSignal = m.say.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    expect(useWakeStore.getState()).toMatchObject({ state: 'speaking', detail: reply.text })

    await vi.advanceTimersByTimeAsync(1000)
    expect(signal.aborted).toBe(true)
    expect(bridge.hudHide).toHaveBeenCalledOnce()
    expect(useWakeStore.getState()).toMatchObject(previous)
    finishSpeech()
    await vi.advanceTimersByTimeAsync(0)
    expect(m.engage).not.toHaveBeenCalled()
    expect(useWakeStore.getState()).toMatchObject(previous)
  })

  it.each(['disable', 'disable then re-enable', 'remain enabled'] as const)(
    'handles a pending invitation to engage: %s', async mode => {
      const finish = stallReply()
      await startHelpOffer()
      expectNoRemark()

      if (mode !== 'remain enabled') settings().setPermissions({ proactive: false })
      if (mode === 'disable then re-enable') settings().setPermissions({ proactive: true })
      await finish()
      if (mode !== 'remain enabled') {
        expectNoRemark()
        return
      }
      expect(bridge.hudShowProactive).toHaveBeenCalledOnce()
      expect(m.say).toHaveBeenCalledOnce()
      expect(m.engage).toHaveBeenCalledOnce()
      expect(entries()).toEqual([expect.objectContaining({ text: reply.text, reason: expect.stringMatching(/stuck|help|long|focus|dwell/i) })])
    },
  )
})
