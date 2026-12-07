import os, { type CpuInfo } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sampleStartupResources } from '../startupResources'

const ramBoundary = 1.5 * 1024 ** 3
const cpu = (idle: number, user: number): CpuInfo => ({
  model: 'test', speed: 1000, times: { idle, user, sys: 0, irq: 0, nice: 0 },
})
const snapshot = (cores: number, idle = 0, user = 0) => Array.from({ length: cores }, () => cpu(idle, user))

async function sample(before: CpuInfo[], after: CpuInfo[]) {
  const cpus = vi.spyOn(os, 'cpus').mockReturnValueOnce(before).mockReturnValue(after)
  const result = sampleStartupResources()
  await vi.runAllTimersAsync()
  expect(cpus.mock.calls.length).toBeLessThanOrEqual(2)
  return result
}

describe('startup resource mode', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(os, 'freemem').mockReturnValue(ramBoundary)
  })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it.each([[1, true], [2, true], [3, false]] as const)('logical CPU count %i → %s', async (count, low) => {
    expect(await sample(snapshot(count), snapshot(count, 100))).toBe(low)
  })

  it.each([[ramBoundary - 1, true], [ramBoundary, false], [ramBoundary + 1, false]] as const)(
    '%i free bytes → %s', async (bytes, low) => {
      vi.mocked(os.freemem).mockReturnValue(bytes)
      expect(await sample(snapshot(4), snapshot(4, 100))).toBe(low)
    },
  )

  it.each([[99, true], [100, false], [101, false]] as const)(
    '%i idle ticks per core out of 400 on four cores → %s', async (idle, low) => {
      // Large historical idle counters must not mask a busy sample window.
      expect(await sample(snapshot(4, 100_000), snapshot(4, 100_000 + idle, 400 - idle))).toBe(low)
    },
  )

  it.each([
    [[], []], // Unknown CPU count, not a zero-core machine.
    [snapshot(4), snapshot(3)], // Topology changed during the sample.
    [snapshot(4), snapshot(4)], // No CPU time elapsed.
    [snapshot(4, 1), snapshot(4, 0, 100)], // Counter reset.
    [snapshot(4), snapshot(4, NaN, 100)],
    [snapshot(4), snapshot(4, 0, Number.MAX_VALUE)],
  ])('defaults to normal for an unusable CPU window', async (before, after) => {
    expect(await sample(before, after)).toBe(false)
  })

  it.each([-1, NaN, Infinity])('ignores an invalid free memory reading (%s)', async (bytes) => {
    vi.mocked(os.freemem).mockReturnValue(bytes)
    expect(await sample(snapshot(4), snapshot(4, 100))).toBe(false)
  })

  it('still checks CPU count when the memory reading fails', async () => {
    vi.mocked(os.freemem).mockImplementation(() => { throw new Error('unavailable') })
    expect(await sample(snapshot(2), [])).toBe(true)
  })

  it('defaults to normal when no usable metrics are available', async () => {
    vi.mocked(os.freemem).mockReturnValue(NaN)
    vi.spyOn(os, 'cpus').mockImplementation(() => { throw new Error('unavailable') })
    expect(await sampleStartupResources()).toBe(false)
  })
})
