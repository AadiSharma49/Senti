import { execFile } from 'child_process'
import {
  nextFocusState,
  NO_FOCUS,
  type DisplayBounds,
  type FocusState,
  type ForegroundWindow,
} from '../../shared/focusTypes'

/**
 * Focus-mode detection in the main process.
 *
 * Every few seconds, while Sentinel is allowed to act on its own at all, the
 * foreground window's title bar, class and rectangle are read — the same
 * information Windows puts in the taskbar — and run through `detectFocus`.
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
): Promise<ForegroundWindow | null> {
  const exe = psExe()
  if (!exe) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    try {
      run(exe, ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 5000, windowsHide: true }, (err, stdout) => {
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
  probe: () => Promise<ForegroundWindow | null>
  displays: () => readonly DisplayBounds[]
  wanted: () => boolean
  onChange?: (state: FocusState) => void
  pollMs?: number
  activePollMs?: number
}): FocusMonitor {
  const pollMs = deps.pollMs ?? FOCUS_POLL_MS
  const activePollMs = deps.activePollMs ?? FOCUS_POLL_ACTIVE_MS
  let state: FocusState = { ...NO_FOCUS }
  let timer: ReturnType<typeof setTimeout> | null = null
  let running = false
  let inFlight: Promise<FocusState> | null = null

  const current = (): FocusState => state

  async function refresh(): Promise<FocusState> {
    let win: ForegroundWindow | null | undefined
    try {
      win = await deps.probe()
    } catch {
      return state // Windows could not be asked: keep the last known state.
    }
    const next = nextFocusState(state, win ?? null, deps.displays() ?? [], Date.now())
    const changed = next.reason !== state.reason || next.app !== state.app
    state = next
    if (changed) deps.onChange?.(state)
    return state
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
    // While a pause could not matter, only the cheap clock runs — no probe at all.
    if (deps.wanted()) {
      if (inFlight === null) {
        inFlight = refresh().finally(() => { inFlight = null })
      }
      await inFlight
    }
    schedule(state.reason !== null ? activePollMs : pollMs)
  }

  return {
    start() {
      if (running) return
      running = true
      schedule(0)
    },
    stop() {
      running = false
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
    refresh,
    current,
  }
}
