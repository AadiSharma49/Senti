// Startup-only settings for idle/background work. Active speech and remote sessions
// deliberately do not use these intervals.
export const NORMAL_PROFILE = { lowResource: false, commandPollMs: 6000, screenSampleMs: 3000 }
const LOW_PROFILE = { lowResource: true, commandPollMs: 18_000, screenSampleMs: 12_000 }
export type PerformanceProfile = typeof NORMAL_PROFILE

let startup: Promise<PerformanceProfile> | undefined

export function getPerformanceProfile(): Promise<PerformanceProfile> {
  // App, the command poller, and both ways of starting the screen watcher (App
  // and wake/restore) share one decision, even during a StrictMode remount.
  return startup ??= readProfile()
}

async function readProfile(): Promise<PerformanceProfile> {
  try {
    return (await window.senti?.lowResourceMode?.()) === true ? LOW_PROFILE : NORMAL_PROFILE
  } catch {
    // Browser preview, or an older/unavailable bridge: retain normal behavior.
    return NORMAL_PROFILE
  }
}
