import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PING_PATH } from '../../../../shared/connectivityTypes'
import {
  connectivityMode,
  describeConnectivity,
  fullyOnline,
  noteBrain,
  noteNetwork,
  probe,
  recheckConnectivity,
  resetConnectivityForTests,
  serverReachable,
  startConnectivity,
  stillOffline,
  unavailableLine,
  unavailableNotice,
  useConnectivityStore,
} from '../connectivity'

/**
 * The connectivity monitor: what counts as evidence, when the user is told,
 * and — the part that matters most — that it comes back on its own.
 */

const REACHED = { ok: true, status: 200, data: { ok: true }, net: 'reached' }
const UNREACHABLE = { ok: false, status: 0, data: { error: "Can't reach the Sentinel server." }, net: 'unreachable' }
const TIMED_OUT = { ok: false, status: 0, data: { error: 'Too slow.' }, net: 'timeout' }

const ping = vi.fn()
const listeners = new Map<string, () => void>()
let browser: { onLine: boolean }

const state = () => useConnectivityStore.getState()
const flush = () => vi.advanceTimersByTimeAsync(0)
const fire = (event: 'online' | 'offline') => listeners.get(event)?.()

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 7, 15, 42, 0))
  ping.mockReset().mockResolvedValue(REACHED)
  listeners.clear()
  browser = { onLine: true }
  vi.stubGlobal('navigator', browser)
  vi.stubGlobal('window', {
    senti: { api: ping },
    addEventListener: (event: string, fn: () => void) => listeners.set(event, fn),
    removeEventListener: (event: string) => listeners.delete(event),
  })
  resetConnectivityForTests()
})

afterEach(() => {
  resetConnectivityForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('while the app is running', () => {
  beforeEach(async () => {
    startConnectivity()
    await flush()
    ping.mockClear()
  })

  it('finds out where it stands at startup, with a request that carries no token', async () => {
    resetConnectivityForTests()
    ping.mockResolvedValue(UNREACHABLE)
    startConnectivity()
    await flush()

    expect(ping).toHaveBeenCalledTimes(1)
    expect(ping.mock.calls[0][0]).toMatchObject({ path: PING_PATH, method: 'GET', auth: false })
    expect(state()).toMatchObject({ mode: 'offline', cause: 'unreachable' })
  })

  it('does not call one failed request an outage: it looks again first', async () => {
    noteNetwork('unreachable')
    // Not yet — the second look is still out.
    expect(connectivityMode()).toBe('online')
    await flush()

    expect(ping).toHaveBeenCalledTimes(1)
    expect(connectivityMode()).toBe('online')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('goes offline when the second look fails too, and says why', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    expect(state()).toMatchObject({ mode: 'offline', cause: 'unreachable' })
    expect(fullyOnline()).toBe(false)

    resetConnectivityForTests()
    startConnectivity()
    await flush()
    ping.mockResolvedValue(TIMED_OUT)
    noteNetwork('timeout')
    await flush()
    expect(state()).toMatchObject({ mode: 'offline', cause: 'timeout' })
  })

  it('treats any HTTP answer as reachable — an older server has no ping route', async () => {
    ping.mockResolvedValue({ ok: false, status: 404, data: null, net: 'reached' })
    noteNetwork('timeout')
    await flush()
    expect(connectivityMode()).toBe('online')
  })

  it('keeps looking while offline, less and less often, and never stops', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    expect(connectivityMode()).toBe('offline')
    ping.mockClear()

    for (const wait of [3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(ping).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(ping).toHaveBeenCalledTimes(1)
      ping.mockClear()
    }
    expect(connectivityMode()).toBe('offline')
  })

  it('comes back on its own when the server answers again — no restart, nothing to click', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    await vi.advanceTimersByTimeAsync(3_000 + 6_000)
    expect(connectivityMode()).toBe('offline')

    ping.mockResolvedValue(REACHED) // the connection returns; nobody tells Sentinel
    await vi.advanceTimersByTimeAsync(12_000)

    expect(state()).toMatchObject({ mode: 'online', cause: null })
    // …and the looking stops with it.
    ping.mockClear()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(ping).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('comes back at once when an ordinary call gets through, without waiting for the next look', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    expect(connectivityMode()).toBe('offline')

    noteNetwork('reached') // e.g. the status heartbeat
    expect(connectivityMode()).toBe('online')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('starts each outage looking quickly again', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    await vi.advanceTimersByTimeAsync(3_000 + 6_000 + 12_000)
    noteNetwork('reached')

    noteNetwork('unreachable')
    await flush()
    ping.mockClear()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ping).toHaveBeenCalledTimes(1)
  })

  it('believes the OS when it says the network is gone, and checks when it says it is back', async () => {
    browser.onLine = false
    fire('offline')
    expect(state()).toMatchObject({ mode: 'offline', cause: 'no-network' })
    expect(ping).not.toHaveBeenCalled()
    // With no adapter there is nothing to ask: no waiting on a look that cannot succeed.
    expect(await stillOffline()).toBe(true)
    expect(await serverReachable()).toBe(false)
    expect(ping).not.toHaveBeenCalled()

    browser.onLine = true
    fire('online')
    await flush()
    expect(ping).toHaveBeenCalledTimes(1)
    expect(connectivityMode()).toBe('online')
  })

  it('does not trust "the adapter is back" by itself: the server still has to answer', async () => {
    browser.onLine = false
    fire('offline')
    browser.onLine = true
    ping.mockResolvedValue(UNREACHABLE) // Wi-Fi with no internet behind it
    fire('online')
    await flush()

    expect(state()).toMatchObject({ mode: 'offline', cause: 'unreachable' })
    ping.mockResolvedValue(REACHED)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(connectivityMode()).toBe('online')
  })

  it('gives up on a look that never comes back, rather than waiting on it', async () => {
    ping.mockReturnValue(new Promise(() => {}))
    const looking = probe(1_000)
    let answer: boolean | undefined
    void looking.then((reachable) => { answer = reachable })

    await vi.advanceTimersByTimeAsync(2_499)
    expect(answer).toBeUndefined()
    expect(state().checking).toBe(true)
    await vi.advanceTimersByTimeAsync(1)

    expect(answer).toBe(false)
    expect(state()).toMatchObject({ mode: 'offline', cause: 'timeout', checking: false })
  })

  it('asks once when several things want to know at the same moment', async () => {
    let answer: (value: unknown) => void = () => {}
    ping.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const all = Promise.all([probe(), probe(), recheckConnectivity(), serverReachable()])
    answer(REACHED)

    expect(await all).toEqual([true, true, true, true])
    expect(ping).toHaveBeenCalledTimes(1)
  })

  it('learns nothing from a bridge that throws — that is not the network', async () => {
    ping.mockRejectedValue(new Error('IPC unavailable'))
    expect(await probe()).toBe(true)
    expect(connectivityMode()).toBe('online')
  })

  it('takes one quick look before refusing a question on stale news', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    expect(await stillOffline()).toBe(true)

    ping.mockResolvedValue(REACHED)
    expect(await stillOffline()).toBe(false)
    expect(connectivityMode()).toBe('online')
  })

  it('follows the browser alone when there is no bridge to ask (a browser preview)', async () => {
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => listeners.set(event, fn),
      removeEventListener: (event: string) => listeners.delete(event),
    })
    resetConnectivityForTests()
    startConnectivity()

    browser.onLine = false
    fire('offline')
    expect(state()).toMatchObject({ mode: 'offline', cause: 'no-network' })
    browser.onLine = true
    fire('online')
    await flush()
    expect(connectivityMode()).toBe('online')
  })

  it('stops watching when asked', async () => {
    ping.mockResolvedValue(UNREACHABLE)
    noteNetwork('unreachable')
    await flush()
    resetConnectivityForTests()
    ping.mockClear()

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(ping).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })
})

describe('evidence', () => {
  it('ignores a request that was never sent: unlinked or paused says nothing about the network', () => {
    noteNetwork('none')
    expect(connectivityMode()).toBe('online')

    noteNetwork('unreachable')
    expect(connectivityMode()).toBe('offline')
    noteNetwork('none')
    expect(connectivityMode()).toBe('offline')
  })

  it('schedules nothing until it has been started', () => {
    noteNetwork('unreachable')
    expect(state()).toMatchObject({ mode: 'offline', cause: 'unreachable' })
    expect(ping).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('names "no network" when the OS agrees there is none', () => {
    browser.onLine = false
    noteNetwork('timeout')
    expect(state()).toMatchObject({ mode: 'offline', cause: 'no-network' })
  })

  it('records when the current state began', () => {
    const before = state().since
    vi.advanceTimersByTime(5_000)
    noteNetwork('unreachable')
    expect(state().since).toBe(before + 5_000)
  })
})

describe('the model behind the server', () => {
  it('is "limited", not "offline", when the server answers and the model does not', () => {
    noteBrain(false)
    expect(state()).toMatchObject({ mode: 'degraded', cause: 'service' })
    noteBrain(false, 'timeout')
    expect(state()).toMatchObject({ mode: 'degraded', cause: 'timeout' })
  })

  it('recovers the moment a real answer arrives', () => {
    noteBrain(false)
    noteBrain(true)
    expect(state()).toMatchObject({ mode: 'online', cause: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers on its own after a minute, so the next question is allowed to find out', async () => {
    noteBrain(false)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(connectivityMode()).toBe('degraded')
    await vi.advanceTimersByTimeAsync(1)
    expect(connectivityMode()).toBe('online')
  })

  it('reports the bigger problem first, then the smaller one', () => {
    noteBrain(false)
    noteNetwork('unreachable')
    expect(state()).toMatchObject({ mode: 'offline', cause: 'unreachable' })
    noteNetwork('reached')
    expect(state()).toMatchObject({ mode: 'degraded', cause: 'service' })
  })
})

describe('what Sentinel says', () => {
  const STILL_WORKS = 'The time, reminders, timers and things on this PC still work.'

  it('says it is offline, in a sentence, and what still works', () => {
    browser.onLine = false
    noteNetwork('unreachable')
    expect(unavailableNotice()).toEqual({
      cause: 'no-network',
      text: `I'm offline right now, so I can't answer that. ${STILL_WORKS}`,
    })
  })

  it('says it cannot reach its servers when there is a network but no server on it', () => {
    noteNetwork('unreachable')
    expect(unavailableLine()).toBe(`I can't reach my servers right now, so I can't answer that. ${STILL_WORKS}`)
    resetConnectivityForTests()
    noteNetwork('timeout')
    expect(unavailableNotice()).toMatchObject({ cause: 'timeout', text: expect.stringMatching(/^I can't reach my servers/) })
  })

  it('says its brain is not responding when only the model is out', () => {
    noteBrain(false)
    expect(unavailableNotice()).toEqual({
      cause: 'service',
      text: `My brain isn't responding right now, so I can't answer that. ${STILL_WORKS}`,
    })
  })

  it('never reads out an error, a status code or a stack', () => {
    for (const setUp of [() => noteNetwork('unreachable'), () => noteNetwork('timeout'), () => noteBrain(false)]) {
      resetConnectivityForTests()
      setUp()
      for (const line of [unavailableLine(), unavailableLine()]) {
        expect(line).not.toMatch(/error|fetch|ECONN|ENOTFOUND|status|\d{3}|undefined|null|at \w+ \(/i)
        expect(line.length).toBeLessThan(140)
      }
    }
  })

  it('says the long version once per outage, then a short reminder', () => {
    browser.onLine = false
    noteNetwork('unreachable')
    expect(unavailableLine()).toMatch(/^I'm offline right now/)
    expect(unavailableLine()).toBe("I'm still offline, so I can't answer that one.")
    expect(unavailableLine()).toBe("I'm still offline, so I can't answer that one.")

    // Long enough later, it is worth saying properly again.
    vi.advanceTimersByTime(5 * 60_000)
    expect(unavailableLine()).toMatch(/^I'm offline right now/)
  })

  it('starts over after coming back online', () => {
    noteNetwork('unreachable')
    expect(unavailableLine()).toMatch(/^I can't reach my servers right now/)
    expect(unavailableLine()).toBe("I still can't reach my servers, so I can't answer that one.")
    noteNetwork('reached')

    noteNetwork('unreachable')
    expect(unavailableLine()).toMatch(/^I can't reach my servers right now/)
  })

  it('says the full line again when the kind of outage changes', () => {
    noteNetwork('unreachable')
    unavailableLine()
    noteNetwork('reached')
    noteBrain(false)
    expect(unavailableLine()).toMatch(/^My brain isn't responding right now/)
    expect(unavailableLine()).toBe("My brain still isn't responding. Give it a minute.")
  })
})

describe('what Sentinel shows', () => {
  it('has one word and one sentence for each state', () => {
    expect(describeConnectivity('online', null)).toEqual({ label: 'Online', detail: 'Connected to the Sentinel server.' })
    expect(describeConnectivity('degraded', 'service').label).toBe('Limited')
    expect(describeConnectivity('offline', 'no-network')).toMatchObject({
      label: 'Offline', detail: expect.stringMatching(/^No internet connection\. Local commands still work/),
    })
    expect(describeConnectivity('offline', 'unreachable').detail).toMatch(/^Can't reach the Sentinel server\. /)
    expect(describeConnectivity('offline', 'timeout').detail).toMatch(/reconnects on its own/)
  })
})
