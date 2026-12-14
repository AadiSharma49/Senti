import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

export const WINDOW_CLOSE_TTL_MS = 45_000
const MAX_PENDING = 16

interface WindowIdentity {
  hwnd: string
  pid: number
  thread: number
  started: string
  className: string
  title: string
  process: string
}

export type WindowCloseResult = {
  ok: boolean
  label: string
  error?: 'stale' | 'denied' | 'failed'
}

// The close branch never asks which window is foreground. Revalidate the
// original HWND and its owner in the same native call that queues WM_CLOSE.
// WM_CLOSE lets the application handle unsaved work (or refuse to close).
export const WINDOW_CLOSE_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Runtime.InteropServices;

public static class SentiWindowClose {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

  public sealed class Identity {
    public string hwnd, started, className, title, process;
    public uint pid, thread;
  }

  static Identity Read(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindowVisible(h) || GetAncestor(h, 2) != h) return null;
    uint pid;
    uint thread = GetWindowThreadProcessId(h, out pid);
    if (pid == 0 || thread == 0) return null;
    var title = new StringBuilder(1025);
    var cls = new StringBuilder(257);
    int n = GetWindowText(h, title, title.Capacity);
    int c = GetClassName(h, cls, cls.Capacity);
    if (n <= 0 || n >= title.Capacity - 1 || c <= 0 || c >= cls.Capacity - 1) return null;
    string className = cls.ToString();
    if (className == "Progman" || className == "WorkerW" || className == "Shell_TrayWnd" || className == "Shell_SecondaryTrayWnd") return null;
    try {
      using (var owner = Process.GetProcessById((int)pid)) {
        string started = owner.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
        string process = owner.ProcessName;
        uint confirmedPid;
        if (GetWindowThreadProcessId(h, out confirmedPid) != thread || confirmedPid != pid || owner.HasExited) return null;
        return new Identity {
          hwnd = h.ToInt64().ToString(CultureInfo.InvariantCulture), pid = pid, thread = thread,
          started = started, className = className, title = title.ToString(), process = process
        };
      }
    } catch (ArgumentException) { return null; }
    catch (InvalidOperationException) { return null; }
    catch (System.ComponentModel.Win32Exception) { return null; }
  }

  public static Identity Capture() {
    IntPtr h = GetForegroundWindow();
    Identity identity = Read(h);
    return GetForegroundWindow() == h ? identity : null;
  }

  public static string Close(long hwnd, uint pid, uint thread, string started, string className, string title, string process) {
    IntPtr h = new IntPtr(hwnd);
    Identity actual = Read(h);
    if (actual == null || actual.pid != pid || actual.thread != thread || actual.started != started ||
        actual.className != className || actual.title != title || actual.process != process) return "stale";
    return PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero) ? "requested" : "failed";
  }
}
'@
switch ($env:SENTI_WINDOW_CLOSE_MODE) {
  'capture' {
    $identity = [SentiWindowClose]::Capture()
    [Console]::Out.Write((ConvertTo-Json -InputObject $identity -Compress))
  }
  'close' {
    $id = ConvertFrom-Json -InputObject $env:SENTI_WINDOW_CLOSE_ID
    [Console]::Out.Write([SentiWindowClose]::Close(
      [long]$id.hwnd, [uint32]$id.pid, [uint32]$id.thread, [string]$id.started,
      [string]$id.className, [string]$id.title, [string]$id.process))
  }
}
`

const ownerId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !!value.trim() && !value.includes('\0')

function parseCapture(output: string): WindowIdentity | null {
  try {
    const { hwnd, pid, thread, started, className, title, process } = JSON.parse(output)
    // Decimal strings preserve the full-width HWND and Windows timestamp.
    if (typeof hwnd !== 'string' || !/^-?[1-9]\d{0,18}$/.test(hwnd) ||
        typeof started !== 'string' || !/^[1-9]\d{0,18}$/.test(started) ||
        !ownerId(pid) || !ownerId(thread) || !text(className, 255) || !text(title, 1023) || !text(process, 255)) return null
    return { hwnd, pid, thread, started, className, title, process }
  } catch {
    return null
  }
}

function displayPart(value: string, max: number): string {
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

export function createWindowCloseController(options: {
  powershellPath: () => string | null
  ownPid: number
  protectedProcesses: ReadonlySet<string>
  run?: typeof execFile
  now?: () => number
}) {
  const pending = new Map<string, { owner: object; identity: WindowIdentity; label: string; expires: number }>()
  const run = options.run ?? execFile
  const now = options.now ?? (() => performance.now())
  let capturing = 0

  function askWindows(mode: 'capture' | 'close', identity?: WindowIdentity): Promise<string> {
    return new Promise(resolve => {
      try {
        const ps = options.powershellPath()
        if (!ps) return resolve('')
        run(ps, ['-NoProfile', '-NonInteractive', '-Command', WINDOW_CLOSE_PS], {
          timeout: 8000, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024,
          env: { ...process.env, SENTI_WINDOW_CLOSE_MODE: mode, SENTI_WINDOW_CLOSE_ID: identity ? JSON.stringify(identity) : '' },
        }, (err, output) => resolve(err ? '' : output.trim()))
      } catch {
        resolve('')
      }
    })
  }

  async function capture() {
    const identity = parseCapture(await askWindows('capture'))
    if (!identity || identity.pid === options.ownPid || options.protectedProcesses.has(identity.process.toLowerCase().replace(/\.exe$/i, ''))) return null
    const title = displayPart(identity.title, 160)
    const processName = displayPart(identity.process, 60)
    if (!title || !processName) return null
    return { identity, label: `${title} (${processName})` }
  }

  async function requestClose(identity: WindowIdentity, label: string): Promise<WindowCloseResult> {
    const result = await askWindows('close', identity)
    if (result === 'requested') return { ok: true, label }
    return { ok: false, label, error: result === 'stale' ? 'stale' : 'failed' }
  }

  return {
    async prepare(owner: object): Promise<{ token: string; label: string } | null> {
      for (const [token, entry] of pending) {
        if (entry.expires <= now()) pending.delete(token)
      }
      if (pending.size + capturing >= MAX_PENDING) return null
      capturing++
      try {
        const target = await capture()
        if (!target) return null
        const token = randomUUID()
        pending.set(token, { owner, ...target, expires: now() + WINDOW_CLOSE_TTL_MS })
        return { token, label: target.label }
      } finally {
        capturing--
      }
    },

    async close(owner: object, token: unknown): Promise<WindowCloseResult> {
      const entry = typeof token === 'string' ? pending.get(token) : undefined
      if (typeof token !== 'string' || !entry || entry.owner !== owner) return { ok: false, label: '', error: 'denied' }
      // Consume before awaiting Windows, including when verification fails.
      pending.delete(token)
      if (entry.expires <= now()) return { ok: false, label: '', error: 'stale' }
      return requestClose(entry.identity, entry.label)
    },
  }
}
