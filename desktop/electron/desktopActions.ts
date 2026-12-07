import fs from 'fs'
import path from 'path'
import { FILE_ROOT_KEYS, isFileRootKey, resolveInside, type FileRootKey } from './pathSafety'

/**
 * Explicit allowlist and path/target guards for everything Sentinel can do on
 * the desktop OS.
 *
 * Kept free of Electron imports so every allowlist check, app target lookup,
 * window-focus filter, and path-traversal block can be unit-tested directly.
 * Model output and remote command payloads never reach a shell and never name
 * an arbitrary filesystem path.
 */

export const SAFE_MAIN_ACTIONS = [
  'open_app',
  'focus_window',
  'close_app',
  'close_current',
  'show_desktop',
  'open_folder',
  'open_file',
  'reveal_in_explorer',
  'clean_temp',
  'empty_recycle_bin',
  'lock_workstation',
  'power',
  'set_volume',
] as const

export type SafeMainAction = (typeof SAFE_MAIN_ACTIONS)[number]

const SAFE_MAIN_ACTION_SET = new Set<string>(SAFE_MAIN_ACTIONS)

export function isSafeMainAction(action: unknown): action is SafeMainAction {
  return typeof action === 'string' && SAFE_MAIN_ACTION_SET.has(action)
}

// --- Safe application opening -------------------------------------------

export type AppTarget = { kind: 'exe' | 'url'; target: string; label: string }

/**
 * Shells, script hosts, and system administration binaries that `open_app` must
 * NEVER launch — not by alias and not via a Start Menu `.lnk` shortcut.
 */
export const BLOCKED_APP_NAMES = new Set([
  'cmd',
  'cmdexe',
  'commandprompt',
  'powershell',
  'powershellexe',
  'windowspowershell',
  'pwsh',
  'pwshexe',
  'bash',
  'bashexe',
  'gitbash',
  'sh',
  'wsl',
  'wslexe',
  'terminal',
  'windowsterminal',
  'wt',
  'wtexe',
  'wscript',
  'wscriptexe',
  'cscript',
  'cscriptexe',
  'mshta',
  'mshtaexe',
  'regedit',
  'regeditexe',
  'registryeditor',
  'rundll32',
  'rundll32exe',
  'regsvr32',
  'certutil',
  'bitsadmin',
  'msiexec',
  'taskkill',
  'diskpart',
  'format',
  'netsh',
  'schtasks',
  'sc',
])

/**
 * Curated allowlist of known-safe applications and sites. Every executable
 * entry is launched directly (never through `cmd /c` or `shell: true`), and
 * every URL entry is restricted to `https://` or `ms-settings:`.
 */
export const SAFE_APP_ALLOWLIST: Record<string, AppTarget> = {
  // Browsers
  chrome: { kind: 'exe', target: 'chrome.exe', label: 'Chrome' },
  'google chrome': { kind: 'exe', target: 'chrome.exe', label: 'Chrome' },
  edge: { kind: 'exe', target: 'msedge.exe', label: 'Edge' },
  'microsoft edge': { kind: 'exe', target: 'msedge.exe', label: 'Edge' },
  firefox: { kind: 'exe', target: 'firefox.exe', label: 'Firefox' },
  brave: { kind: 'exe', target: 'brave.exe', label: 'Brave' },
  // Windows built-ins (non-shell)
  notepad: { kind: 'exe', target: 'notepad.exe', label: 'Notepad' },
  wordpad: { kind: 'exe', target: 'write.exe', label: 'WordPad' },
  calculator: { kind: 'exe', target: 'calc.exe', label: 'Calculator' },
  calc: { kind: 'exe', target: 'calc.exe', label: 'Calculator' },
  explorer: { kind: 'exe', target: 'explorer.exe', label: 'File Explorer' },
  files: { kind: 'exe', target: 'explorer.exe', label: 'File Explorer' },
  'file explorer': { kind: 'exe', target: 'explorer.exe', label: 'File Explorer' },
  'task manager': { kind: 'exe', target: 'taskmgr.exe', label: 'Task Manager' },
  settings: { kind: 'url', target: 'ms-settings:', label: 'Settings' },
  paint: { kind: 'exe', target: 'mspaint.exe', label: 'Paint' },
  'snipping tool': { kind: 'exe', target: 'SnippingTool.exe', label: 'Snipping Tool' },
  // Common desktop apps
  spotify: { kind: 'exe', target: 'Spotify.exe', label: 'Spotify' },
  discord: { kind: 'exe', target: 'Discord.exe', label: 'Discord' },
  steam: { kind: 'exe', target: 'steam.exe', label: 'Steam' },
  code: { kind: 'exe', target: 'Code.exe', label: 'VS Code' },
  'vs code': { kind: 'exe', target: 'Code.exe', label: 'VS Code' },
  vscode: { kind: 'exe', target: 'Code.exe', label: 'VS Code' },
  'visual studio code': { kind: 'exe', target: 'Code.exe', label: 'VS Code' },
  slack: { kind: 'exe', target: 'slack.exe', label: 'Slack' },
  teams: { kind: 'exe', target: 'ms-teams.exe', label: 'Teams' },
  zoom: { kind: 'exe', target: 'Zoom.exe', label: 'Zoom' },
  vlc: { kind: 'exe', target: 'vlc.exe', label: 'VLC' },
  obs: { kind: 'exe', target: 'obs64.exe', label: 'OBS Studio' },
  notion: { kind: 'exe', target: 'Notion.exe', label: 'Notion' },
  obsidian: { kind: 'exe', target: 'Obsidian.exe', label: 'Obsidian' },
  figma: { kind: 'exe', target: 'Figma.exe', label: 'Figma' },
  word: { kind: 'exe', target: 'WINWORD.EXE', label: 'Word' },
  excel: { kind: 'exe', target: 'EXCEL.EXE', label: 'Excel' },
  powerpoint: { kind: 'exe', target: 'POWERPNT.EXE', label: 'PowerPoint' },
  outlook: { kind: 'exe', target: 'OUTLOOK.EXE', label: 'Outlook' },
  // Curated sites
  youtube: { kind: 'url', target: 'https://youtube.com', label: 'YouTube' },
  google: { kind: 'url', target: 'https://google.com', label: 'Google' },
  gmail: { kind: 'url', target: 'https://mail.google.com', label: 'Gmail' },
  github: { kind: 'url', target: 'https://github.com', label: 'GitHub' },
  chatgpt: { kind: 'url', target: 'https://chatgpt.com', label: 'ChatGPT' },
  whatsapp: { kind: 'url', target: 'https://web.whatsapp.com', label: 'WhatsApp' },
  maps: { kind: 'url', target: 'https://maps.google.com', label: 'Maps' },
}

export interface InstalledAppShortcut {
  name: string
  path: string
}

const APP_STOPWORDS = new Set([
  'game', 'games', 'app', 'application', 'launcher', 'the', 'my', 'a', 'an',
  'open', 'launch', 'start', 'play', 'run', 'up',
])

function normAlnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function ownLookup<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}

/**
 * Rejects anything shaped like a filesystem path, URL scheme, flag, or shell
 * expression. App queries are plain friendly names only.
 */
export function isSafeAppQuery(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 80) return false
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return false
  if (/[\\/:;|&`$<>'"%{}()]/.test(trimmed)) return false
  if (trimmed.includes('..') || trimmed.startsWith('-')) return false
  return true
}

export function isBlockedAppName(raw: string): boolean {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/^(open|launch|start|run|play)\s+/, '')
    .trim()
  const compact = normAlnum(cleaned)
  if (!compact) return false
  if (BLOCKED_APP_NAMES.has(compact)) return true
  // Catch shortcuts like "Windows PowerShell (x86)", "Git Bash", or "Command Prompt - Admin"
  const tokens = cleaned.split(/[^a-z0-9]+/).filter(Boolean)
  if (tokens.includes('powershell') || tokens.includes('pwsh') || tokens.includes('regedit')) return true
  if (tokens.includes('cmd') || (tokens.includes('command') && tokens.includes('prompt'))) return true
  if (tokens.includes('bash') || tokens.includes('wsl') || tokens.includes('terminal')) return true
  if (tokens.includes('wscript') || tokens.includes('cscript') || tokens.includes('mshta')) return true
  return false
}

export type AppResolution =
  | { status: 'allowed'; target: AppTarget; shortcut?: InstalledAppShortcut }
  | { status: 'denied'; reason: 'unsafe-query' | 'blocked-app' }
  | { status: 'unknown' }

/**
 * Locate a verified Start Menu `.lnk` shortcut for an ALREADY allowlisted
 * `AppTarget` so apps not on `PATH` (e.g. VS Code, Spotify, Discord) can launch
 * cleanly without `cmd /c start`. Never resolves unlisted or blocked apps.
 */
export function findAllowedAppShortcut(
  target: AppTarget,
  installedShortcuts: InstalledAppShortcut[] = [],
  allowedShortcutDirs: string[] = []
): InstalledAppShortcut | undefined {
  if (target.kind !== 'exe' || installedShortcuts.length === 0) return undefined
  const candidates = [target.label, target.target.replace(/\.exe$/i, '')]
  let best: { shortcut: InstalledAppShortcut; score: number } | null = null

  for (const query of candidates) {
    const qNorm = normAlnum(query)
    const qTokens = query
      .toLowerCase()
      .split(/\s+/)
      .map(normAlnum)
      .filter((t) => t.length >= 2 && !APP_STOPWORDS.has(t))
    if (!qNorm && qTokens.length === 0) continue

    for (const sc of installedShortcuts) {
      if (!sc?.name || !sc?.path || !sc.path.toLowerCase().endsWith('.lnk')) continue
      if (isBlockedAppName(sc.name)) continue
      if (
        allowedShortcutDirs.length > 0 &&
        !allowedShortcutDirs.some((dir) => resolveInside(dir, path.relative(dir, sc.path)) !== null)
      ) {
        continue
      }
      const nNorm = normAlnum(sc.name)
      let score = 0
      if (nNorm === qNorm) score = 100
      else if (qNorm.length >= 3 && nNorm.includes(qNorm)) {
        score = 60 - Math.min(25, nNorm.length - qNorm.length)
      } else {
        let hits = 0
        for (const t of qTokens) if (t.length >= 3 && nNorm.includes(t)) hits++
        if (hits) score = 20 + hits * 12 - Math.min(15, Math.floor(nNorm.length / 6))
      }
      if (score > 0 && (!best || score > best.score)) best = { shortcut: sc, score }
    }
    if (best && best.score >= 60) break
  }

  return best && best.score >= 25 ? best.shortcut : undefined
}

/**
 * Resolve an app request strictly against `SAFE_APP_ALLOWLIST`, blocking shells,
 * arbitrary executables, unlisted applications, and path/command injection shapes.
 */
export function resolveSafeApp(
  nameRaw: unknown,
  installedShortcuts: InstalledAppShortcut[] = [],
  allowedShortcutDirs: string[] = []
): AppResolution {
  if (!isSafeAppQuery(nameRaw)) {
    return { status: 'denied', reason: 'unsafe-query' }
  }
  const stripped = nameRaw
    .toLowerCase()
    .trim()
    .replace(/^(open|launch|start)\s+/, '')
    .replace(/^(the|my|a|an)\s+/, '')
    .trim()
  if (!stripped) return { status: 'denied', reason: 'unsafe-query' }

  if (isBlockedAppName(stripped)) {
    return { status: 'denied', reason: 'blocked-app' }
  }

  const direct = ownLookup(SAFE_APP_ALLOWLIST, stripped)
  if (direct) {
    const shortcut = findAllowedAppShortcut(direct, installedShortcuts, allowedShortcutDirs)
    return shortcut ? { status: 'allowed', target: direct, shortcut } : { status: 'allowed', target: direct }
  }

  return { status: 'unknown' }
}

// --- Safe window foregrounding ------------------------------------------

export const FOCUS_PROCESS_ALIASES: Record<string, string[]> = {
  'VS Code': ['Code'],
  'Visual Studio Code': ['Code'],
  'visual studio code': ['Code'],
  'vs code': ['Code'],
  vscode: ['Code'],
  code: ['Code'],
  Chrome: ['chrome'],
  chrome: ['chrome'],
  'google chrome': ['chrome'],
  Edge: ['msedge'],
  edge: ['msedge'],
  'microsoft edge': ['msedge'],
  Firefox: ['firefox'],
  firefox: ['firefox'],
  Brave: ['brave'],
  brave: ['brave'],
  Spotify: ['Spotify'],
  spotify: ['Spotify'],
  Discord: ['Discord'],
  discord: ['Discord'],
  Steam: ['steam'],
  steam: ['steam'],
  Notepad: ['notepad'],
  notepad: ['notepad'],
  'File Explorer': ['explorer'],
  'file explorer': ['explorer'],
  explorer: ['explorer'],
  files: ['explorer'],
  'Task Manager': ['Taskmgr'],
  'task manager': ['Taskmgr'],
  Terminal: ['WindowsTerminal', 'wt'],
  terminal: ['WindowsTerminal', 'wt'],
  Paint: ['mspaint'],
  paint: ['mspaint'],
  Calculator: ['CalculatorApp', 'Calculator'],
  calculator: ['CalculatorApp', 'Calculator'],
  calc: ['CalculatorApp', 'Calculator'],
  Slack: ['slack'],
  slack: ['slack'],
  Teams: ['ms-teams', 'Teams'],
  teams: ['ms-teams', 'Teams'],
  Zoom: ['Zoom'],
  zoom: ['Zoom'],
  VLC: ['vlc'],
  vlc: ['vlc'],
  OBS: ['obs64'],
  obs: ['obs64'],
}

export type WindowFocusCheck =
  | { ok: true; query: string; processHints: string[] }
  | { ok: false; error: 'empty' | 'denied' }

/**
 * Validate a window-focus request. Passed to PowerShell exclusively through
 * environment variables (never interpolated into `-Command`), and rejected up
 * front if it carries path traversal, control characters, or shell syntax.
 */
export function parseWindowFocusTarget(raw: unknown): WindowFocusCheck {
  const str =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object'
      ? String(
          (raw as Record<string, unknown>).name ??
            (raw as Record<string, unknown>).title ??
            (raw as Record<string, unknown>).app ??
            ''
        )
      : ''
  const trimmed = str.trim()
  if (!trimmed) return { ok: false, error: 'empty' }
  if (trimmed.length > 120 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: 'denied' }
  }
  if (/[\\/|;&`$<>%]/.test(trimmed) || trimmed.includes('..')) {
    return { ok: false, error: 'denied' }
  }

  const cleaned = trimmed
    .replace(/^(?:focus|switch to|bring|activate)\s+/i, '')
    .replace(/\s+(?:to the front|to the foreground|window)$/i, '')
    .replace(/^(?:the|my)\s+/i, '')
    .trim()

  if (!cleaned) return { ok: false, error: 'empty' }

  const key = cleaned.toLowerCase()
  const aliased = ownLookup(FOCUS_PROCESS_ALIASES, cleaned) ?? ownLookup(FOCUS_PROCESS_ALIASES, key) ?? []
  const sanitizedHints = aliased.map((n) => n.replace(/[^A-Za-z0-9_.-]/g, '')).filter(Boolean)

  return { ok: true, query: cleaned, processHints: sanitizedHints }
}

/**
 * PowerShell script for bringing an already-running window to the foreground.
 *
 * Reads `$env:SENTI_FOCUS_QUERY` and `$env:SENTI_FOCUS_PROCS` from the process
 * environment so untrusted text is never spliced into PowerShell source code.
 */
export const FOCUS_WINDOW_PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SentinelFocusWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte sc, uint f, IntPtr e);
}
"@
$q = [string]$env:SENTI_FOCUS_QUERY
$hintRaw = [string]$env:SENTI_FOCUS_PROCS
$hints = @()
if ($hintRaw.Length -gt 0) {
  $hints = $hintRaw.Split(',') | Where-Object { $_ -ne '' }
}
$procs = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })
$hit = $null
foreach ($hName in $hints) {
  $hit = $procs | Where-Object { $_.ProcessName.Equals($hName, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
  if ($hit) { break }
}
if (-not $hit -and $q.Length -gt 0) {
  $hit = $procs | Where-Object { $_.ProcessName.Equals($q, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
}
if (-not $hit -and $q.Length -gt 0) {
  $hit = $procs | Where-Object {
    ($_.MainWindowTitle -and $_.MainWindowTitle.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
    ($_.ProcessName -and $_.ProcessName.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0)
  } | Select-Object -First 1
}
if (-not $hit) {
  [Console]::Out.Write('{"ok":false,"error":"not-running"}')
  exit
}
$hwnd = $hit.MainWindowHandle
if ([SentinelFocusWin]::IsIconic($hwnd)) { [void][SentinelFocusWin]::ShowWindow($hwnd, 9) }
[SentinelFocusWin]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)
[void][SentinelFocusWin]::SetForegroundWindow($hwnd)
[SentinelFocusWin]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)
$label = if ($hit.MainWindowTitle) { $hit.MainWindowTitle } else { $hit.ProcessName }
[Console]::Out.Write((ConvertTo-Json @{ ok = $true; label = [string]$label } -Compress))
`

export function parseFocusWindowOutput(stdout: string): { ok: boolean; label?: string; error?: string } {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
  if (!line) return { ok: false, error: 'failed' }
  try {
    const parsed = JSON.parse(line) as { ok?: unknown; label?: unknown; error?: unknown }
    if (parsed.ok === true) {
      return { ok: true, label: typeof parsed.label === 'string' ? parsed.label.slice(0, 160) : undefined }
    }
    return { ok: false, error: typeof parsed.error === 'string' ? parsed.error : 'not-running' }
  } catch {
    return { ok: false, error: 'failed' }
  }
}

// --- Safe file & folder operations --------------------------------------

export const FOLDER_ROOT_ALIASES: Record<string, { key: FileRootKey; label: string }> = {
  desktop: { key: 'desktop', label: 'Desktop' },
  documents: { key: 'documents', label: 'Documents' },
  document: { key: 'documents', label: 'Documents' },
  docs: { key: 'documents', label: 'Documents' },
  downloads: { key: 'downloads', label: 'Downloads' },
  download: { key: 'downloads', label: 'Downloads' },
  pictures: { key: 'pictures', label: 'Pictures' },
  picture: { key: 'pictures', label: 'Pictures' },
  photos: { key: 'pictures', label: 'Pictures' },
  images: { key: 'pictures', label: 'Pictures' },
  videos: { key: 'videos', label: 'Videos' },
  video: { key: 'videos', label: 'Videos' },
  movies: { key: 'videos', label: 'Videos' },
  music: { key: 'music', label: 'Music' },
}

/**
 * Executable, script, and shortcut file types that `open_file` refuses to launch
 * so "open file in default app" can never become arbitrary script/code execution.
 */
export const BLOCKED_OPEN_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.scr',
  '.pif',
  '.com',
  '.msi',
  '.msp',
  '.reg',
  '.cpl',
  '.lnk',
  '.scf',
  '.url',
  '.jar',
])

export function isBlockedOpenExtension(filePath: string): boolean {
  const cleaned = filePath.trim().replace(/[. ]+$/, '')
  const ext = path.extname(cleaned).toLowerCase()
  return BLOCKED_OPEN_EXTENSIONS.has(ext)
}

/**
 * Detects path-traversal sequences, absolute paths, UNC shares, drive letters,
 * NTFS alternate data streams, environment-variable expansions, and NUL/control
 * characters before touching the filesystem.
 */
export function detectPathViolation(raw: string): 'path-traversal' | 'invalid' | null {
  if (typeof raw !== 'string') return 'invalid'
  if (raw.length > 400 || /[\u0000-\u001F\u007F]/.test(raw)) return 'path-traversal'

  let decoded = raw
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(decoded)
      if (next === decoded) break
      decoded = next
    } catch {
      break
    }
  }

  for (const candidate of [raw, decoded]) {
    const trimmed = candidate.trim()
    if (!trimmed) continue
    if (/[\u0000-\u001F\u007F]/.test(trimmed)) return 'path-traversal'
    // Leading slash/backslash, UNC share, Windows device path, home tilde, drive letter, scheme, or NTFS ADS
    if (
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\') ||
      trimmed.startsWith('~') ||
      trimmed.includes(':')
    ) {
      return 'path-traversal'
    }
    // Environment variable expansion (%WINDIR%, $env:...)
    if (/%[^%]+%/.test(trimmed) || /\$env:/i.test(trimmed)) {
      return 'path-traversal'
    }
    // Dot, dot-dot, or multi-dot segments anywhere in the path
    const segments = trimmed.split(/[\\/]/)
    if (segments.some((seg) => /^\.+$/.test(seg.trim()))) {
      return 'path-traversal'
    }
  }

  return null
}

export type RootDirectoryMap = Partial<Record<FileRootKey, string>>

export interface FsAdapter {
  lstatSync: (p: string) => { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }
  statSync: (p: string) => { isDirectory(): boolean; isFile(): boolean }
  realpathSync: (p: string) => string
  readdirSync: (p: string, opts: { withFileTypes: true }) => fs.Dirent[]
}

const defaultFs: FsAdapter = {
  lstatSync: (p) => fs.lstatSync(p),
  statSync: (p) => fs.statSync(p),
  realpathSync: (p) => fs.realpathSync(p),
  readdirSync: (p, opts) => fs.readdirSync(p, opts),
}

export type SafePathResult =
  | {
      ok: true
      fullPath: string
      label: string
      root: FileRootKey
      kind: 'file' | 'directory'
      count?: number
    }
  | {
      ok: false
      error: 'empty' | 'path-traversal' | 'denied-root' | 'blocked-type' | 'not-found' | 'not-directory'
    }

/**
 * Verify `targetPath` stays strictly inside `baseDir` both lexically AND after
 * resolving OS symlinks / Windows junctions (`realpathSync`).
 */
export function verifyRealPathInside(baseDir: string, relPath: string, io: FsAdapter = defaultFs): {
  fullPath: string
  kind: 'file' | 'directory'
} | 'path-traversal' | 'not-found' {
  const lexical = resolveInside(baseDir, relPath)
  if (!lexical) return 'path-traversal'

  let lstat: ReturnType<FsAdapter['lstatSync']>
  try {
    lstat = io.lstatSync(lexical)
  } catch {
    return 'not-found'
  }
  if (lstat.isSymbolicLink()) return 'path-traversal'

  let realBase: string
  let realTarget: string
  try {
    realBase = path.resolve(io.realpathSync(baseDir))
    realTarget = path.resolve(io.realpathSync(lexical))
  } catch {
    return 'not-found'
  }

  const baseWithSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep
  if (realTarget !== realBase && !realTarget.startsWith(baseWithSep)) {
    return 'path-traversal'
  }

  if (lstat.isDirectory()) return { fullPath: realTarget, kind: 'directory' }
  if (lstat.isFile()) return { fullPath: realTarget, kind: 'file' }
  return 'not-found'
}

function normalizeFolderLead(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:open|show|go to|reveal)\s+/i, '')
    .replace(/^(?:my|the)\s+/i, '')
    .replace(/\s+(?:folder|directory)$/i, '')
    .trim()
}

function splitRootAndRelative(raw: string):
  | { kind: 'rooted'; root: FileRootKey; rootLabel: string; relPath: string }
  | { kind: 'bad-root' }
  | { kind: 'plain'; query: string } {
  const trimmed = raw.trim()
  const sepIdx = trimmed.search(/[\\/]/)
  if (sepIdx === -1) {
    const alias = ownLookup(FOLDER_ROOT_ALIASES, trimmed.toLowerCase())
    if (alias) {
      return { kind: 'rooted', root: alias.key, rootLabel: alias.label, relPath: '' }
    }
    return { kind: 'plain', query: trimmed }
  }

  const head = trimmed.slice(0, sepIdx).trim().toLowerCase()
  const rest = trimmed.slice(sepIdx + 1).replace(/^[\\/]+/, '').trim()
  const alias = ownLookup(FOLDER_ROOT_ALIASES, head)
  if (!alias) return { kind: 'bad-root' }
  return { kind: 'rooted', root: alias.key, rootLabel: alias.label, relPath: rest }
}

export interface FileTargetInput {
  root?: unknown
  path?: unknown
  query?: unknown
  name?: unknown
}

function normalizeInput(input: unknown): FileTargetInput {
  if (typeof input === 'string') return { query: input }
  if (input && typeof input === 'object') return input as FileTargetInput
  return {}
}

/**
 * Resolve a folder request strictly inside one of the six allowlisted user
 * directories (`desktop`, `documents`, `downloads`, `pictures`, `videos`, `music`).
 */
export function resolveOpenFolderTarget(
  inputRaw: unknown,
  roots: RootDirectoryMap,
  io: FsAdapter = defaultFs
): SafePathResult {
  const input = normalizeInput(inputRaw)
  const explicitRoot = typeof input.root === 'string' ? input.root.trim().toLowerCase() : ''
  const rawPath =
    typeof input.path === 'string'
      ? input.path
      : typeof input.name === 'string'
      ? input.name
      : typeof input.query === 'string'
      ? input.query
      : ''

  if (!explicitRoot && !rawPath.trim()) return { ok: false, error: 'empty' }

  if (explicitRoot) {
    const violation = detectPathViolation(explicitRoot) || (rawPath ? detectPathViolation(rawPath) : null)
    if (violation) return { ok: false, error: 'path-traversal' }
    const alias =
      ownLookup(FOLDER_ROOT_ALIASES, explicitRoot) ??
      (isFileRootKey(explicitRoot) ? { key: explicitRoot, label: explicitRoot } : null)
    if (!alias) return { ok: false, error: 'denied-root' }
    const baseDir = roots[alias.key]
    if (!baseDir) return { ok: false, error: 'not-found' }
    const rel = rawPath.trim()
    const checked = verifyRealPathInside(baseDir, rel, io)
    if (checked === 'path-traversal') return { ok: false, error: 'path-traversal' }
    if (checked === 'not-found') return { ok: false, error: 'not-found' }
    if (checked.kind !== 'directory') return { ok: false, error: 'not-directory' }
    return {
      ok: true,
      fullPath: checked.fullPath,
      label: rel ? `${alias.label}/${rel.replace(/\\/g, '/')}` : alias.label,
      root: alias.key,
      kind: 'directory',
    }
  }

  const violation = detectPathViolation(rawPath)
  if (violation) return { ok: false, error: 'path-traversal' }

  const cleaned = rawPath.includes('/') || rawPath.includes('\\') ? rawPath.trim() : normalizeFolderLead(rawPath)
  if (!cleaned) return { ok: false, error: 'empty' }
  const secondViolation = detectPathViolation(cleaned)
  if (secondViolation) return { ok: false, error: 'path-traversal' }

  const split = splitRootAndRelative(cleaned)
  if (split.kind !== 'rooted') {
    return { ok: false, error: 'denied-root' }
  }
  const baseDir = roots[split.root]
  if (!baseDir) return { ok: false, error: 'not-found' }

  const checked = verifyRealPathInside(baseDir, split.relPath, io)
  if (checked === 'path-traversal') return { ok: false, error: 'path-traversal' }
  if (checked === 'not-found') return { ok: false, error: 'not-found' }
  if (checked.kind !== 'directory') return { ok: false, error: 'not-directory' }

  return {
    ok: true,
    fullPath: checked.fullPath,
    label: split.relPath ? `${split.rootLabel}/${split.relPath.replace(/\\/g, '/')}` : split.rootLabel,
    root: split.root,
    kind: 'directory',
  }
}

const FIND_MAX_MS = 8_000
const FIND_MAX_HITS = 40
const SKIP_DIR_RE = /^(node_modules|\.git|\$recycle|appdata|windows|program files)/i

function searchFilesInAllowedRoots(
  query: string,
  roots: RootDirectoryMap,
  allowExecutables: boolean,
  io: FsAdapter
): SafePathResult {
  const q = query.toLowerCase().trim()
  if (!q) return { ok: false, error: 'empty' }

  const started = Date.now()
  const hits: { name: string; fullPath: string; root: FileRootKey }[] = []
  let blockedHit = false

  for (const key of FILE_ROOT_KEYS) {
    const baseDir = roots[key]
    if (!baseDir) continue

    const walk = (relDir: string, depth: number): void => {
      if (depth > 4 || Date.now() - started > FIND_MAX_MS || hits.length >= FIND_MAX_HITS) return
      const dirCheck = verifyRealPathInside(baseDir, relDir, io)
      if (typeof dirCheck === 'string' || dirCheck.kind !== 'directory') return

      let entries: fs.Dirent[]
      try {
        entries = io.readdirSync(dirCheck.fullPath, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (Date.now() - started > FIND_MAX_MS || hits.length >= FIND_MAX_HITS) return
        if (e.name.startsWith('.') || SKIP_DIR_RE.test(e.name)) continue
        const childRel = relDir ? `${relDir}/${e.name}` : e.name
        try {
          if (e.isSymbolicLink()) continue
          if (e.isDirectory()) {
            walk(childRel, depth + 1)
          } else if (e.isFile() && e.name.toLowerCase().includes(q)) {
            if (!allowExecutables && isBlockedOpenExtension(e.name)) {
              blockedHit = true
              continue
            }
            const verified = verifyRealPathInside(baseDir, childRel, io)
            if (typeof verified !== 'string' && verified.kind === 'file') {
              hits.push({ name: e.name, fullPath: verified.fullPath, root: key })
            }
          }
        } catch {
          // unreadable entry — skip
        }
      }
    }

    walk('', 0)
  }

  if (hits.length === 0) {
    return { ok: false, error: blockedHit ? 'blocked-type' : 'not-found' }
  }

  hits.sort((a, b) => {
    const an = a.name.toLowerCase()
    const bn = b.name.toLowerCase()
    const aExact = an === q || an.replace(/\.[^.]+$/, '') === q
    const bExact = bn === q || bn.replace(/\.[^.]+$/, '') === q
    if (aExact !== bExact) return aExact ? -1 : 1
    return a.name.length - b.name.length
  })

  return {
    ok: true,
    fullPath: hits[0].fullPath,
    label: hits[0].name,
    root: hits[0].root,
    kind: 'file',
    count: hits.length,
  }
}

/**
 * Resolve a file or folder target for `open_file` (default OS app) or
 * `reveal_in_explorer` (`shell.showItemInFolder`).
 *
 * Accepts:
 *  - `{ root: 'documents', path: 'work/report.pdf' }`
 *  - `'Documents/work/report.pdf'` or `'Downloads'`
 *  - `'resume'` (filename search strictly inside the 6 allowlisted user roots)
 *
 * Rejects every traversal sequence, absolute/UNC path, unknown root, symlink
 * escape, and (when `forOpen` is true) executable/script extensions.
 */
function resolveFileOrFolderTarget(
  inputRaw: unknown,
  roots: RootDirectoryMap,
  forOpen: boolean,
  io: FsAdapter = defaultFs
): SafePathResult {
  const input = normalizeInput(inputRaw)
  const explicitRoot = typeof input.root === 'string' ? input.root.trim().toLowerCase() : ''
  const rawTarget =
    typeof input.path === 'string' && input.path.trim()
      ? input.path
      : typeof input.query === 'string' && input.query.trim()
      ? input.query
      : typeof input.name === 'string' && input.name.trim()
      ? input.name
      : ''

  if (typeof input.path === 'string' && detectPathViolation(input.path)) {
    return { ok: false, error: 'path-traversal' }
  }
  if (typeof input.query === 'string' && detectPathViolation(input.query)) {
    return { ok: false, error: 'path-traversal' }
  }
  if (typeof input.name === 'string' && detectPathViolation(input.name)) {
    return { ok: false, error: 'path-traversal' }
  }
  if (explicitRoot && detectPathViolation(explicitRoot)) {
    return { ok: false, error: 'path-traversal' }
  }

  if (!explicitRoot && !rawTarget.trim()) {
    return { ok: false, error: 'empty' }
  }

  if (explicitRoot) {
    const alias = ownLookup(FOLDER_ROOT_ALIASES, explicitRoot)
    if (!alias) return { ok: false, error: 'denied-root' }
    const baseDir = roots[alias.key]
    if (!baseDir) return { ok: false, error: 'not-found' }
    const rel = rawTarget.trim()
    const checked = verifyRealPathInside(baseDir, rel, io)
    if (checked === 'path-traversal') return { ok: false, error: 'path-traversal' }
    if (checked === 'not-found') return { ok: false, error: 'not-found' }
    if (forOpen && checked.kind === 'file' && isBlockedOpenExtension(checked.fullPath)) {
      return { ok: false, error: 'blocked-type' }
    }
    return {
      ok: true,
      fullPath: checked.fullPath,
      label: rel ? path.basename(checked.fullPath) : alias.label,
      root: alias.key,
      kind: checked.kind,
    }
  }

  const split = splitRootAndRelative(rawTarget)
  if (split.kind === 'bad-root') {
    return { ok: false, error: 'denied-root' }
  }
  if (split.kind === 'rooted') {
    const baseDir = roots[split.root]
    if (!baseDir) return { ok: false, error: 'not-found' }
    const checked = verifyRealPathInside(baseDir, split.relPath, io)
    if (checked === 'path-traversal') return { ok: false, error: 'path-traversal' }
    if (checked === 'not-found') return { ok: false, error: 'not-found' }
    if (forOpen && checked.kind === 'file' && isBlockedOpenExtension(checked.fullPath)) {
      return { ok: false, error: 'blocked-type' }
    }
    return {
      ok: true,
      fullPath: checked.fullPath,
      label: split.relPath ? path.basename(checked.fullPath) : split.rootLabel,
      root: split.root,
      kind: checked.kind,
    }
  }

  // Plain search query (contains no path separators, drive letters, or `..`)
  return searchFilesInAllowedRoots(split.query, roots, !forOpen, io)
}

export function resolveOpenFileTarget(
  inputRaw: unknown,
  roots: RootDirectoryMap,
  io: FsAdapter = defaultFs
): SafePathResult {
  return resolveFileOrFolderTarget(inputRaw, roots, true, io)
}

export function resolveRevealTarget(
  inputRaw: unknown,
  roots: RootDirectoryMap,
  io: FsAdapter = defaultFs
): SafePathResult {
  return resolveFileOrFolderTarget(inputRaw, roots, false, io)
}
