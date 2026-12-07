import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  FOCUS_WINDOW_PS,
  SAFE_APP_ALLOWLIST,
  SAFE_MAIN_ACTIONS,
  detectPathViolation,
  isBlockedOpenExtension,
  isSafeMainAction,
  parseFocusWindowOutput,
  parseWindowFocusTarget,
  resolveOpenFileTarget,
  resolveOpenFolderTarget,
  resolveRevealTarget,
  resolveSafeApp,
  verifyRealPathInside,
  type FsAdapter,
  type RootDirectoryMap,
} from '../desktopActions'

describe('SAFE_MAIN_ACTIONS allowlist', () => {
  it('accepts every explicitly allowlisted desktop OS action', () => {
    for (const action of SAFE_MAIN_ACTIONS) {
      expect(isSafeMainAction(action)).toBe(true)
    }
    expect(SAFE_MAIN_ACTIONS).toContain('open_app')
    expect(SAFE_MAIN_ACTIONS).toContain('focus_window')
    expect(SAFE_MAIN_ACTIONS).toContain('open_folder')
    expect(SAFE_MAIN_ACTIONS).toContain('open_file')
    expect(SAFE_MAIN_ACTIONS).toContain('reveal_in_explorer')
  })

  it('rejects everything outside known-safe actions, including shell/exec and Object.prototype keys', () => {
    const forbidden = [
      'run_shell',
      'exec',
      'exec_command',
      'spawn',
      'eval',
      'powershell',
      'cmd',
      'delete_file',
      'write_file',
      'arbitrary_action',
      'toString',
      'constructor',
      '__proto__',
      '',
      null,
      undefined,
      42,
      {},
    ]
    for (const candidate of forbidden) {
      expect(isSafeMainAction(candidate), `should reject ${String(candidate)}`).toBe(false)
    }
  })

  it('ensures main.ts never invokes cmd /c start or shell: true', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.ts'), 'utf8')
    const codeOnly = mainSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(codeOnly).not.toMatch(/spawn\(\s*['"]cmd['"]/i)
    expect(codeOnly).not.toMatch(/shell\s*:\s*true/)
  })
})

describe('resolveSafeApp — application allowlist & shell/injection blocking', () => {
  it('resolves known-safe applications and curated HTTPS/settings targets', () => {
    const chrome = resolveSafeApp('Open Chrome')
    expect(chrome).toEqual({
      status: 'allowed',
      target: SAFE_APP_ALLOWLIST.chrome,
    })

    const vscode = resolveSafeApp('vs code')
    expect(vscode).toEqual({
      status: 'allowed',
      target: SAFE_APP_ALLOWLIST['vs code'],
    })

    const settings = resolveSafeApp('settings')
    expect(settings).toEqual({
      status: 'allowed',
      target: { kind: 'url', target: 'ms-settings:', label: 'Settings' },
    })
  })

  it('attaches a Start Menu .lnk shortcut only for allowlisted apps inside allowedShortcutDirs', () => {
    const startMenu = path.resolve('C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs')
    const validShortcut = {
      name: 'Visual Studio Code',
      path: path.join(startMenu, 'Visual Studio Code', 'Visual Studio Code.lnk'),
    }
    const outsideShortcut = {
      name: 'Visual Studio Code',
      path: path.resolve('C:\\Temp\\Visual Studio Code.lnk'),
    }

    const withValid = resolveSafeApp('vs code', [validShortcut], [startMenu])
    expect(withValid).toEqual({
      status: 'allowed',
      target: SAFE_APP_ALLOWLIST['vs code'],
      shortcut: validShortcut,
    })

    const withOutside = resolveSafeApp('vs code', [outsideShortcut], [startMenu])
    expect(withOutside).toEqual({
      status: 'allowed',
      target: SAFE_APP_ALLOWLIST['vs code'],
    })
  })

  it('blocks shells, script hosts, and system administration tools', () => {
    const shellsAndTools = [
      'cmd',
      'Command Prompt',
      'powershell',
      'Windows PowerShell',
      'pwsh',
      'bash',
      'Git Bash',
      'wsl',
      'terminal',
      'wt',
      'regedit',
      'Registry Editor',
      'wscript',
      'cscript',
      'mshta',
      'rundll32',
      'taskkill',
      'diskpart',
      'schtasks',
    ]
    for (const blocked of shellsAndTools) {
      const res = resolveSafeApp(blocked)
      expect(res.status, `${blocked} must be denied`).toBe('denied')
    }
  })

  it('rejects paths, flags, URLs, and command-injection strings', () => {
    const malicious = [
      '../../Windows/System32/cmd.exe',
      'C:\\Windows\\System32\\notepad.exe',
      '/bin/sh',
      'chrome & calc',
      'notepad; whoami',
      'chrome | powershell',
      '$(calc.exe)',
      '`whoami`',
      '--remote-debugging-port=9222',
      '%COMSPEC%',
      'https://evil.example',
      'notepad\0.exe',
      '',
      '   ',
    ]
    for (const payload of malicious) {
      expect(resolveSafeApp(payload), `should deny ${payload}`).toEqual({
        status: 'denied',
        reason: 'unsafe-query',
      })
    }
  })

  it('refuses unlisted applications even if a Start Menu shortcut exists for them', () => {
    const startMenu = path.resolve('C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs')
    const unlistedShortcut = {
      name: 'Arbitrary Unlisted Tool',
      path: path.join(startMenu, 'Arbitrary Unlisted Tool.lnk'),
    }
    expect(resolveSafeApp('Arbitrary Unlisted Tool', [unlistedShortcut], [startMenu])).toEqual({
      status: 'unknown',
    })
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
      expect(resolveSafeApp(protoKey)).toEqual({ status: 'unknown' })
    }
  })
})

describe('parseWindowFocusTarget & FOCUS_WINDOW_PS — safe window foregrounding', () => {
  it('parses friendly window targets and resolves process hints', () => {
    expect(parseWindowFocusTarget('switch to VS Code')).toEqual({
      ok: true,
      query: 'VS Code',
      processHints: ['Code'],
    })
    expect(parseWindowFocusTarget('bring Chrome to the front')).toEqual({
      ok: true,
      query: 'Chrome',
      processHints: ['chrome'],
    })
    expect(parseWindowFocusTarget({ title: 'Quarterly Budget - Excel' })).toEqual({
      ok: true,
      query: 'Quarterly Budget - Excel',
      processHints: [],
    })
    expect(parseWindowFocusTarget('constructor')).toEqual({
      ok: true,
      query: 'constructor',
      processHints: [],
    })
  })

  it('rejects shell metacharacters, path traversal, and empty targets', () => {
    expect(parseWindowFocusTarget('')).toEqual({ ok: false, error: 'empty' })
    expect(parseWindowFocusTarget('   ')).toEqual({ ok: false, error: 'empty' })

    for (const bad of ['../cmd', 'chrome; calc', 'code | pwsh', '$env: secret', '%APPDATA%', 'a\\b', 'a/b', 'win\0']) {
      expect(parseWindowFocusTarget(bad), `should reject ${bad}`).toEqual({
        ok: false,
        error: 'denied',
      })
    }
  })

  it('passes window queries via environment variables with no Invoke-Expression', () => {
    expect(FOCUS_WINDOW_PS).toContain('$env:SENTI_FOCUS_QUERY')
    expect(FOCUS_WINDOW_PS).toContain('$env:SENTI_FOCUS_PROCS')
    expect(FOCUS_WINDOW_PS).not.toMatch(/Invoke-Expression|iex\b/i)

    expect(parseFocusWindowOutput('{"ok":true,"label":"main.ts - Visual Studio Code"}')).toEqual({
      ok: true,
      label: 'main.ts - Visual Studio Code',
    })
    expect(parseFocusWindowOutput('{"ok":false,"error":"not-running"}')).toEqual({
      ok: false,
      error: 'not-running',
    })
  })
})

describe('scoped file & folder operations — traversal, symlink, and extension guards', () => {
  let sandboxDir: string
  let roots: RootDirectoryMap
  let outsideDir: string

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-desktop-actions-'))
    outsideDir = path.join(sandboxDir, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret')

    const docs = path.join(sandboxDir, 'Documents')
    const downloads = path.join(sandboxDir, 'Downloads')
    const desktop = path.join(sandboxDir, 'Desktop')
    const pictures = path.join(sandboxDir, 'Pictures')
    const videos = path.join(sandboxDir, 'Videos')
    const music = path.join(sandboxDir, 'Music')

    for (const dir of [docs, downloads, desktop, pictures, videos, music]) {
      fs.mkdirSync(dir, { recursive: true })
    }

    fs.mkdirSync(path.join(docs, 'Reports'), { recursive: true })
    fs.writeFileSync(path.join(docs, 'Resume.pdf'), 'pdf-bytes')
    fs.writeFileSync(path.join(docs, 'Reports', 'Q4-Summary.pdf'), 'q4-bytes')
    fs.writeFileSync(path.join(downloads, 'budget-2026.xlsx'), 'xlsx-bytes')
    fs.writeFileSync(path.join(downloads, 'installer.exe'), 'mz-binary')
    fs.writeFileSync(path.join(downloads, 'dropper.bat'), '@echo off')
    fs.writeFileSync(path.join(downloads, 'script.ps1'), 'Write-Host hi')

    roots = {
      desktop,
      documents: docs,
      downloads,
      pictures,
      videos,
      music,
    }
  })

  afterEach(() => {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors on Windows file locks
    }
  })

  it('opens allowlisted folders and safe subfolders', () => {
    const dl = resolveOpenFolderTarget('open my downloads', roots)
    expect(dl.ok).toBe(true)
    if (dl.ok) {
      expect(dl.label).toBe('Downloads')
      expect(dl.fullPath).toBe(fs.realpathSync(roots.downloads!))
    }

    const sub = resolveOpenFolderTarget({ root: 'documents', path: 'Reports' }, roots)
    expect(sub.ok).toBe(true)
    if (sub.ok) {
      expect(sub.label).toBe('Documents/Reports')
    }
  })

  it('opens safe files by search query or explicit root + relative path', () => {
    const byQuery = resolveOpenFileTarget('resume', roots)
    expect(byQuery.ok).toBe(true)
    if (byQuery.ok) {
      expect(byQuery.label).toBe('Resume.pdf')
    }

    const byPath = resolveOpenFileTarget({ root: 'documents', path: 'Reports/Q4-Summary.pdf' }, roots)
    expect(byPath.ok).toBe(true)
    if (byPath.ok) {
      expect(byPath.label).toBe('Q4-Summary.pdf')
    }
  })

  it('reveals files and folders inside allowlisted roots', () => {
    const revealed = resolveRevealTarget('budget-2026', roots)
    expect(revealed.ok).toBe(true)
    if (revealed.ok) {
      expect(revealed.label).toBe('budget-2026.xlsx')
    }

    const revealedSub = resolveRevealTarget('Documents/Reports/Q4-Summary.pdf', roots)
    expect(revealedSub.ok).toBe(true)
    if (revealedSub.ok) {
      expect(revealedSub.label).toBe('Q4-Summary.pdf')
    }
  })

  it('blocks every path traversal, absolute path, UNC, ADS, and env-expansion attempt', () => {
    const traversalPayloads: unknown[] = [
      '../outside/secret.txt',
      '..\\outside\\secret.txt',
      'Documents/../../outside/secret.txt',
      'Documents\\..\\..\\outside\\secret.txt',
      '..%2foutside%2fsecret.txt',
      '..%252f..%252foutside%252fsecret.txt',
      '/etc/passwd',
      '\\Windows\\System32\\cmd.exe',
      'C:\\Windows\\win.ini',
      '\\\\evil.example\\share\\payload.pdf',
      '\\\\?\\C:\\Windows\\win.ini',
      '~/.ssh/id_rsa',
      '%USERPROFILE%\\outside\\secret.txt',
      '$env:USERPROFILE/secret.txt',
      'Documents/Resume.pdf:evil.exe',
      'Documents/Resume.pdf\0.txt',
      'Documents/.../secret.txt',
      { root: 'documents', path: '../outside/secret.txt' },
      { root: 'documents', path: 'Reports/../../outside/secret.txt' },
      { root: '../outside', path: 'secret.txt' },
    ]

    for (const payload of traversalPayloads) {
      const folderRes = resolveOpenFolderTarget(payload, roots)
      const fileRes = resolveOpenFileTarget(payload, roots)
      const revealRes = resolveRevealTarget(payload, roots)

      expect(folderRes, `open_folder must block ${JSON.stringify(payload)}`).toEqual({
        ok: false,
        error: 'path-traversal',
      })
      expect(fileRes, `open_file must block ${JSON.stringify(payload)}`).toEqual({
        ok: false,
        error: 'path-traversal',
      })
      expect(revealRes, `reveal_in_explorer must block ${JSON.stringify(payload)}`).toEqual({
        ok: false,
        error: 'path-traversal',
      })
    }
  })

  it('rejects folders and files outside the six allowlisted user roots', () => {
    expect(resolveOpenFolderTarget('AppData', roots)).toEqual({ ok: false, error: 'denied-root' })
    expect(resolveOpenFolderTarget('temp', roots)).toEqual({ ok: false, error: 'denied-root' })
    expect(resolveOpenFolderTarget({ root: 'appdata', path: 'Local' }, roots)).toEqual({
      ok: false,
      error: 'denied-root',
    })
    expect(resolveOpenFileTarget({ root: 'system32', path: 'drivers/etc/hosts' }, roots)).toEqual({
      ok: false,
      error: 'denied-root',
    })
    expect(resolveRevealTarget('AppData/Roaming/secret.txt', roots)).toEqual({
      ok: false,
      error: 'denied-root',
    })
    expect(resolveOpenFolderTarget('constructor', roots)).toEqual({
      ok: false,
      error: 'denied-root',
    })
    expect(resolveOpenFileTarget({ root: 'constructor', path: 'Resume.pdf' }, roots)).toEqual({
      ok: false,
      error: 'denied-root',
    })
  })

  it('blocks symlinks and parent directory junctions escaping an allowlisted root', () => {
    const docsBase = roots.documents!

    // 1. Direct symbolic link inside Documents
    const symlinkAdapter: FsAdapter = {
      lstatSync: () => ({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        isFile: () => true,
      }),
      statSync: () => ({ isDirectory: () => false, isFile: () => true }),
      realpathSync: (p) => (p === docsBase ? docsBase : path.join(outsideDir, 'secret.txt')),
      readdirSync: () => [],
    }
    expect(verifyRealPathInside(docsBase, 'link.pdf', symlinkAdapter)).toBe('path-traversal')
    expect(
      resolveOpenFileTarget({ root: 'documents', path: 'link.pdf' }, roots, symlinkAdapter)
    ).toEqual({ ok: false, error: 'path-traversal' })

    // 2. Regular file accessed through a parent directory junction that resolves outside Documents
    const junctionChildAdapter: FsAdapter = {
      lstatSync: () => ({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      }),
      statSync: () => ({ isDirectory: () => false, isFile: () => true }),
      realpathSync: (p) =>
        path.resolve(p) === path.resolve(docsBase)
          ? path.resolve(docsBase)
          : path.resolve(outsideDir, 'secret.txt'),
      readdirSync: () => [],
    }
    expect(verifyRealPathInside(docsBase, 'junction/secret.txt', junctionChildAdapter)).toBe(
      'path-traversal'
    )
    expect(
      resolveRevealTarget({ root: 'documents', path: 'junction/secret.txt' }, roots, junctionChildAdapter)
    ).toEqual({ ok: false, error: 'path-traversal' })
  })

  it('blocks executable and script extensions on open_file, including trailing-dot tricks', () => {
    expect(isBlockedOpenExtension('installer.exe')).toBe(true)
    expect(isBlockedOpenExtension('installer.exe.')).toBe(true)
    expect(isBlockedOpenExtension('installer.exe   ')).toBe(true)
    expect(isBlockedOpenExtension('script.PS1')).toBe(true)
    expect(isBlockedOpenExtension('Resume.pdf')).toBe(false)

    expect(resolveOpenFileTarget('installer', roots)).toEqual({
      ok: false,
      error: 'blocked-type',
    })
    expect(resolveOpenFileTarget({ root: 'downloads', path: 'dropper.bat' }, roots)).toEqual({
      ok: false,
      error: 'blocked-type',
    })
    expect(resolveOpenFileTarget({ root: 'downloads', path: 'script.ps1' }, roots)).toEqual({
      ok: false,
      error: 'blocked-type',
    })

    // Revealing in File Explorer only highlights the item without executing it.
    const revealed = resolveRevealTarget({ root: 'downloads', path: 'installer.exe' }, roots)
    expect(revealed.ok).toBe(true)
  })

  it('detectPathViolation catches subtle traversal encodings', () => {
    expect(detectPathViolation('Reports/2026/Q4.pdf')).toBeNull()
    expect(detectPathViolation('../secret')).toBe('path-traversal')
    expect(detectPathViolation('Reports/./Q4.pdf')).toBe('path-traversal')
    expect(detectPathViolation('C:\\secret')).toBe('path-traversal')
  })
})
