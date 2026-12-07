import os, { type CpuInfo } from 'node:os'

const LOW_FREE_BYTES = 1.5 * 1024 ** 3
const SAMPLE_WINDOW_MS = 250
const counters = ['user', 'nice', 'sys', 'idle', 'irq'] as const

function lessThanOneIdleCore(before: CpuInfo[], after: CpuInfo[]): boolean {
  if (before.length !== after.length || !before.length) return false
  let idle = 0
  let total = 0
  for (let i = 0; i < before.length; i++) {
    let coreTotal = 0
    for (const key of counters) {
      const start = before[i].times[key]
      const end = after[i].times[key]
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return false
      const delta = end - start
      if (key === 'idle') idle += delta
      coreTotal += delta
    }
    if (!coreTotal) return false // No ticks for this core; the window is inconclusive.
    total += coreTotal
  }
  // Idle fraction across all logical CPUs × logical CPU count = idle cores.
  return idle * before.length < total
}

/** One bounded sample. An unavailable metric is not evidence of low resources. */
export async function sampleStartupResources(): Promise<boolean> {
  try {
    const free = os.freemem()
    if (Number.isSafeInteger(free) && free >= 0 && free < LOW_FREE_BYTES) return true
  } catch { /* CPU data can still be available. */ }

  try {
    const before = os.cpus()
    if (!before.length) return false
    if (before.length <= 2) return true
    await new Promise<void>((resolve) => setTimeout(resolve, SAMPLE_WINDOW_MS))
    return lessThanOneIdleCore(before, os.cpus())
  } catch {
    return false
  }
}
