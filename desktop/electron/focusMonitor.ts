import { execFile } from 'child_process'
import {
  createDeepWorkTracker,
  isWorkApp,
  nextFocusState,
  NO_FOCUS,
  type DisplayBounds,
  type FocusState,
  type ForegroundWindow,
} from '../../shared/focusTypes'

/**
 * Focus-mode detection in the main process.
 *
 * Every few seconds, while Sentinel can act on its own, it checks the
 * foreground window's title, process, class and rectangle. Deep-work
 * detection also uses local system idle time in seconds.
 * Nothing is captured and nothing leaves the machine. The result is what the
 * main process gates its own automatic actions on and what Settings shows as
 * the reason proactive mode is paused.
 */

/** How often to look while nothing is in focus mode. */
export const FOCUS_POLL_MS = 5_000
/** In focus mode, look more often so it ends as soon as the meeting or game does. */
export const FOCUS_POLL_ACTIVE_MS = 2_000

const PS = `
$ErrorActionPreference='SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class SentinelFocus {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$h = [SentinelFocus]::GetForegroundWindow()
if ($h -eq [IntPtr]::Zero) { [Console]::Out.Write('null'); exit 0 }
$t = New-Object Text.StringBuilder 512
[void][SentinelFocus]::GetWindowText($h, $t, 512)
$c = New-Object Text.StringBuilder 256
[void][SentinelFocus]::GetClassName($h, $c, 256)
$p = [uint32]0
[void][SentinelFocus]::GetWindowThreadProcessId($h, [ref]$p)
$r = New-Object SentinelFocus+RECT
$hasRect = [SentinelFocus]::GetWindowRect($h, [ref]$r)
$proc = if ($p) { (Get-Process -Id $p).ProcessName } else { $null }
$rect = if ($hasRect) { @{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top } } else { $null }
[Console]::Out.Write((ConvertTo-Json @{ title = $t.ToString(); process = $proc; className = $c.ToString(); rect = $rect } -Compress))
`

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** Rebuild the probe from what crossed a process boundary; anything malformed is "no window". */
export function parseForeground(stdout: string): ForegroundWindow | null {
  try {
    const raw: unknown = JSON.parse(stdout.trim())
    if (!raw || typeof raw !== 'object') return null
    const v = raw as Record<string, unknown>
    const title = typeof v.title === 'string' ? v.title.slice(0, 200) : ''
    const process = typeof v.process === 'string' ? v.process.slice(0, 60) : ''
    const className = typeof v.className === 'string' ? v.className.slice(0, 128) : ''
    if (!title && !process && !className) return null
    const r = (v.rect ?? null) as Record<string, unknown> | null
    const rect =
      r && finite(r.x) && finite(r.y) && finite(r.width) && finite(r.height)
        ? { x: r.x, y: r.y, width: r.width, height: r.height }
        : null
    return { title, process, className, rect }
  } catch {
    return null
  }
}

/**
 * The real probe: one PowerShell call. Resolves `null` when there is no
 * foreground window; rejects when Windows could not be asked at all, so the
 * monitor keeps its last known state instead of ending focus mode by accident.
 */
export function probeForegroundWindow(
  psExe: () => string | null,
  run: typeof execFile = execFile,
  signal?: AbortSignal,
): Promise<ForegroundWindow | null> {
  const exe = psExe()
  if (!exe) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    try {
      run(exe, ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 5000, windowsHide: true, signal }, (err, stdout) => {
        if (err) return reject(err)
        resolve(parseForeground(stdout ?? ''))
      })
    } catch (err) {
      reject(err as Error)
    }
  })
}

export interface FocusMonitor {
  /** Start polling. Safe to call twice. */
  start: () => void
  stop: () => void
  /** Probe once now, regardless of the timer. */
  refresh: () => Promise<FocusState>
  /** The last decided state; never throws. */
  current: () => FocusState
}

/**
 * Poll the foreground window while `wanted()` holds, and publish each change.
 * Polling only runs while a pause could matter — with proactive assistance
 * switched off there is nothing for focus mode to suppress.
 */
export function focusMonitor(deps: {
  probe: (signal: AbortSignal) => Promise<ForegroundWindow | null>
  displays: () => readonly DisplayBounds[]
  wanted: () => boolean | 'quiet'
  idleSeconds?: () => number
  onChange?: (state: FocusState) => void
  pollMs?: number
  activePollMs?: number
}): FocusMonitor {
  const pollMs = deps.pollMs ?? FOCUS_POLL_MS
  const activePollMs = deps.activePollMs ?? FOCUS_POLL_ACTIVE_MS
  let state: FocusState = { ...NO_FOCUS, pending: true }
  let timer: ReturnType<typeof setTimeout> | null = null
  let running: symbol | null = null
  let inFlight: Promise<FocusState> | null = null
  let inFlightController: AbortController | null = null
  let inFlightGeneration = 0
  let generation = 0
  let consecutiveFailures = 0
  const tracker = createDeepWorkTracker()
  let lastSample: number | null = null
  let lastWorkApp: string | null = null

  const current = (): FocusState => state

  function publish(next: FocusState): FocusState {
    const changed = next.reason !== state.reason || next.app !== state.app || !!next.pending !== !!state.pending
    state = next
    if (changed) deps.onChange?.(state)
    return state
  }

  function resetContinuity(): void {
    tracker.reset()
    lastSample = null
    lastWorkApp = null
  }

  function skip(policy: false | 'quiet'): FocusState {
    generation++
    inFlightController?.abort()
    consecutiveFailures = 0
    if (policy === 'quiet') {
      tracker.pause()
      lastSample = null
    } else {
      resetContinuity()
    }
    if (state.reason !== null && (policy === 'quiet' || state.reason !== 'deep-work')) return state
    return publish({ ...NO_FOCUS, pending: true })
  }

  function updateDeepWork(process: string, now: number): boolean {
    let idle: number | undefined
    try {
      idle = deps.idleSeconds?.()
    } catch {
      // An unavailable idle clock must not interfere with immediate focus reasons.
    }
    if (!finite(idle) || idle < 0) {
      resetContinuity()
      return false
    }
    if (lastSample !== null && (now < lastSample || now - lastSample > 15_000)) resetContinuity()
    lastSample = now
    // Keep the work app, not the window briefly visited during the tracker's grace period.
    if (isWorkApp(process)) lastWorkApp = process.replace(/\.exe$/, '')
    return tracker.update(process, idle, now)
  }

  async function sample(epoch: number, signal: AbortSignal): Promise<FocusState> {
    let result: { win: ForegroundWindow | null; displays: readonly DisplayBounds[] } | null
    try {
      const win = await deps.probe(signal)
      if (signal.aborted) return state
      result = { win, displays: deps.displays() ?? [] }
    } catch {
      result = null
    }
    if (epoch !== generation) return state
    const policy = deps.wanted()
    if (policy !== true) return skip(policy)

    const now = Date.now()
    if (!result) {
      consecutiveFailures++
      const deepWork = updateDeepWork('', now)
      if (state.pending && consecutiveFailures >= 3) return publish({ ...NO_FOCUS })
      if (state.reason === 'deep-work' && !deepWork) return publish({ ...NO_FOCUS })
      return state
    }

    consecutiveFailures = 0
    const { win, displays } = result
    const deepWork = updateDeepWork((win?.process ?? '').trim().toLowerCase(), now)
    const next = nextFocusState(state, win, displays, now)
    if (next.reason !== null || !deepWork) return publish(next)
    const since = state.reason === 'deep-work' ? state.since : now
    return publish({ reason: 'deep-work', app: lastWorkApp, since })
  }

  async function refresh(): Promise<FocusState> {
    const policy = deps.wanted()
    if (policy !== true) return skip(policy)
    const epoch = generation
    if (inFlight !== null) {
      if (inFlightGeneration === epoch) return inFlight
      // Wait for the invalidated probe, then recheck policy and join any fresh probe.
      await inFlight
      return epoch === generation ? refresh() : state
    }
    inFlightGeneration = epoch
    inFlightController = new AbortController()
    inFlight = sample(epoch, inFlightController.signal).finally(() => {
      inFlightController = null
      inFlight = null
    })
    return inFlight
  }

  function schedule(delay: number): void {
    if (!running) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delay)
  }

  async function tick(): Promise<void> {
    if (!running) return
    const run = running
    try {
      await refresh()
    } catch {
      // An unexpected dependency failure must not stop polling.
    } finally {
      if (run === running) schedule(state.reason !== null ? activePollMs : pollMs)
    }
  }

  return {
    start() {
      if (running) return
      running = Symbol()
      schedule(0)
    },
    stop() {
      running = null
      if (timer !== null) clearTimeout(timer)
      timer = null
      skip(false)
    },
    refresh,
    current,
  }
}
