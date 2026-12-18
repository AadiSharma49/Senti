import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CRASH_REPORT_LIMITS,
  sanitizeCrashError,
  sanitizeCrashReport,
  scrubCrashText,
  toCrashSubmission,
  type CrashReport,
  type CrashReportSubmission,
} from '../../../shared/crashReportTypes'
import { CrashReportStore, buildCrashSendPrompt, CRASH_SEND_CONFIRM_INDEX, installMainProcessCrashHooks } from '../crashReports'

/**
 * Crash reports, at the layer that writes and sends them.
 *
 * The questions asked here are the user's: does a report ever contain my
 * name, my files, my address or a secret; is anything sent before I say so;
 * and does turning sending off actually stop it — while what I already have
 * on disk stays readable and deletable?
 */

let dir: string
let file: string
let clock: number
let submitted: CrashReportSubmission[]
let submitStatus: number | null
let submitImpl: (() => Promise<number | null>) | null
const newReports: CrashReport[] = []

const store = () =>
  new CrashReportStore({
    file: () => file,
    appVersion: () => '0.2.0',
    environment: () => ({ platform: 'win32', arch: 'x64', runtime: 'Electron 30.0.0' }),
    submit: (report) => {
      submitted.push(report)
      return submitImpl ? submitImpl() : Promise.resolve(submitStatus)
    },
    onNew: (report) => newReports.push(report),
    now: () => clock,
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'senti-crash-'))
  file = join(dir, 'crash-reports.json')
  clock = 1_700_000_000_000
  submitted = []
  submitStatus = 200
  submitImpl = null
  newReports.length = 0
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const pii = (text: string) => scrubCrashText(text, 4000)

describe('scrubbing: a report describes the fault, never the person', () => {
  it('removes user folders and whatever was in them, on Windows, macOS, Linux and %VARIABLE% spellings', () => {
    // Node, Electron and Chromium quote a path in an error; everything up to the quote goes.
    for (const raw of [
      'C:\\Users\\Alice\\Documents\\resignation-letter.docx',
      'C:/Users/Alice/AppData/Local/Senti/config.json',
      '/home/alice/projects/secret/notes.txt',
      '/Users/bob/Library/Application Support/Senti/state.db',
      '%APPDATA%\\Senti\\tokens.json',
      '%USERPROFILE%\\.ssh\\id_rsa',
    ]) {
      const clean = pii(`ENOENT: no such file or directory, open '${raw}' because it was locked`)
      expect(clean).toBe("ENOENT: no such file or directory, open '[user-path]' because it was locked")
      expect(clean).not.toMatch(/Alice|Bob|alice|bob|resignation|secret|id_rsa|tokens|state\.db/)
    }
    // Either slash, and a path written bare takes the rest of its sentence with it —
    // a few lost words rather than a leaked name.
    expect(pii('Could not read C:/Users/Alice/Documents/letter.docx because it was locked')).toBe('Could not read [user-path]')
  })

  it('keeps WHICH file a frame is in, but not WHERE: no drive, folder or share', () => {
    expect(pii('at load (C:\\Program Files\\Senti\\resources\\app.asar\\dist\\index.js:1:2)'))
      .toBe('at load ([path:index.js]:1:2)')
    expect(pii('at load (D:\\Projects\\acme-website\\src\\App.tsx:10:5)')).toBe('at load ([path:App.tsx]:10:5)')
    expect(pii('from \\\\fileserver\\engineering\\builds\\sentinel.exe')).toBe('from [path:sentinel.exe]')
    expect(pii('see file:///C:/work/scratch/main.mjs')).toBe('see [path]')
    expect(pii('opening D:\\Projects\\acme\\plans\\roadmap.docx')).toBe('opening [path]')
  })

  it('reduces URLs to their host — no path, query, token or credentials', () => {
    expect(pii('GET https://api.example.com/v1/device?token=abc123 failed')).toBe('GET [url:api.example.com] failed')
    expect(pii('connect wss://turn.example.net:3478?secret=hunter2')).toBe('connect [url:turn.example.net:3478]')
    expect(pii('https://user:pass@example.com/x')).toBe('[url:example.com]')
  })

  it('removes email addresses, IP addresses, Windows SIDs and phone numbers', () => {
    expect(pii('mailto alice.smith@example.co.uk')).toBe('mailto [email]')
    expect(pii('peer was 192.168.1.24 at the time')).toBe('peer was [ip] at the time')
    expect(pii('ipv6 [2001:db8::1] and [::1]')).toBe('ipv6 [ip] and [::1]')
    expect(pii('as S-1-5-21-3623811015-3361044348-30300820-1013')).toBe('as [sid]')
    expect(pii('call +1 (555) 123-4567 or 5551234567')).toBe('call [number] or [number]')
    // A version, a line number and a timestamp are not phone numbers.
    expect(pii('v1.2.3 at 1700000000000 ms')).toBe('v1.2.3 at 1700000000000 ms')
  })

  it('removes secrets however they are labelled, and opaque tokens that are not labelled at all', () => {
    expect(pii('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toBe('Authorization: [redacted]')
    expect(pii("failed with token=abcd1234 and api_key: 'sk-live-0123456789'")).toBe('failed with [redacted] and [redacted]')
    expect(pii('password: hunter2')).toBe('[redacted]')
    expect(pii('device 3f2a9c1e8b7d4f60a1c2e3d4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4')).toBe('device [redacted]')
  })

  it('drops control characters, trims, and enforces the length cap', () => {
    expect(pii('boom\u001b[31m\u0000')).toBe('boom[31m')
    expect(scrubCrashText('could not connect. '.repeat(200), 600)).toHaveLength(600)
  })

  it('keeps what an engineer needs: the error words, the function and the version', () => {
    const clean = sanitizeCrashError(
      new Error("Cannot read properties of undefined (reading 'map')"),
    )
    expect(clean.message).toBe("Cannot read properties of undefined (reading 'map')")
    const frame = pii('TypeError: x\n    at refresh (C:\\Users\\Alice\\AppData\\Local\\Programs\\Senti\\resources\\app.asar\\dist\\assets\\index-abc.js:1:2)')
    expect(frame).toContain('at refresh')
    expect(frame).toContain('[user-path]\\index-abc.js:1:2')
    expect(frame).not.toContain('Alice')
    expect(frame).not.toContain('app.asar')
  })

  it('under a user folder, a file that is not code is removed whole — only a code file keeps its name', () => {
    expect(pii('at open (C:\\Users\\Alice\\My Documents\\taxes 2024.xlsx)')).toBe('at open ([user-path])')
    expect(pii("ENOENT: open '/home/alice/notes.md' failed")).toBe("ENOENT: open '[user-path]' failed")
    expect(pii('loaded C:\\Users\\Alice\\AppData\\Local\\Programs\\Senti\\resources\\app.asar')).toBe('loaded [user-path]\\app.asar')
    // A source file under a user folder keeps only its name: the frame still says WHERE IN THE CODE.
    expect(pii('at refresh (C:\\Users\\Alice\\dev\\senti\\src\\services\\api.ts:42:7)')).toBe('at refresh ([user-path]\\api.ts:42:7)')
  })

  it('bounds the stack to the frame cap and never lets a frame exceed its own cap', () => {
    const err = new Error('deep')
    err.stack = ['Error: deep', ...Array.from({ length: 80 }, (_, i) => `    at f${i} (/home/alice/src/f${i}.ts:${i}:1) ${'y'.repeat(400)}`)].join('\n')
    const { stack } = sanitizeCrashError(err)
    expect(stack).toHaveLength(CRASH_REPORT_LIMITS.stackFramesMax)
    expect(stack.every((f) => f.length <= CRASH_REPORT_LIMITS.frameMax)).toBe(true)
    expect(stack.join('\n')).not.toContain('alice')
  })
})

describe('the store: kept locally, sent only on request, never by accident', () => {
  it('writes a scrubbed report to disk for a main-process error and never calls submit', async () => {
    const s = store()
    const err = new Error('ENOENT: no such file C:\\Users\\Alice\\secrets.txt')
    err.stack = `Error: ENOENT: no such file C:\\Users\\Alice\\secrets.txt\n    at read (C:\\Users\\Alice\\AppData\\Local\\Programs\\Senti\\main.js:1:1)`
    const report = s.record('main-uncaught', err)
    expect(report).not.toBeNull()
    expect(report).toMatchObject({ kind: 'main-uncaught', source: 'main', sent: false, sentAt: null, appVersion: '0.2.0' })
    expect(report!.message).toBe('ENOENT: no such file [user-path]')
    expect(report!.stack).toEqual(['at read ([user-path]\\main.js:1:1)'])
    expect(newReports).toEqual([report])
    // Nothing is sent by recording, and nothing is sent on a timer or on its own.
    expect(submitted).toEqual([])
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    expect(onDisk).toHaveLength(1)
    expect(JSON.stringify(onDisk)).not.toContain('Alice')
    expect(existsSync(file + '.tmp')).toBe(false)
  })

  it('a renderer error carries the source and the component frames, scrubbed', () => {
    const report = store().record('renderer-error', new Error('render failed'), ['ErrorBoundary', 'at SettingsPanel (D:\\work\\senti\\src\\SettingsPanel.tsx:1:1)'])
    expect(report).toMatchObject({ kind: 'renderer-error', source: 'renderer' })
    expect(report!.stack.at(-1)).toBe('at SettingsPanel ([path:SettingsPanel.tsx]:1:1)')
  })

  it('sends ONLY a stored report, only through send(), and marks it sent afterwards', async () => {
    const s = store()
    const report = s.record('main-uncaught', new Error('boom'))!
    expect(submitted).toEqual([])
    const result = await s.send(report.id)
    expect(result.ok).toBe(true)
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).not.toHaveProperty('sent')
    expect(submitted[0]).not.toHaveProperty('sentAt')
    expect(submitted[0]).toMatchObject({ id: report.id, kind: 'main-uncaught', appVersion: '0.2.0' })
    expect(result.ok && result.report).toMatchObject({ sent: true, sentAt: clock })
    expect(s.list()[0].sent).toBe(true)
    // Sending again is refused and posts nothing further.
    expect(await s.send(report.id)).toMatchObject({ ok: false, reason: 'already-sent' })
    expect(submitted).toHaveLength(1)
  })

  it('refuses to send anything that is not a stored report: a made-up id, a tampered file, a stale object', async () => {
    const s = store()
    s.record('main-uncaught', new Error('real'))
    // A renderer cannot hand over a report of its own making — only a name.
    expect(await s.send('crash-not-here')).toEqual({ ok: false, reason: 'unknown', report: null })
    expect(await s.send({ id: 'x', message: 'anything' })).toEqual({ ok: false, reason: 'unknown', report: null })
    expect(submitted).toEqual([])
  })

  it('re-scrubs a hand-edited file before anything leaves, so the wire never carries what the file does', async () => {
    const s = store()
    const report = s.record('main-uncaught', new Error('first'))!
    // Someone (or some other process) wrote a name and a path into the file.
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    raw[0].message = "Cannot read 'C:\\Users\\Alice\\taxes.txt' for alice@example.com"
    raw.push({ ...raw[0], id: 'crash-tampered', kind: 'not-a-kind' })
    raw.push('garbage')
    writeFileSync(file, JSON.stringify(raw))

    const fresh = store()
    const listed = fresh.list()
    expect(listed.map((r) => r.id)).toEqual([report.id])
    expect(listed[0].message).toBe("Cannot read '[user-path]' for [email]")

    await fresh.send(report.id)
    expect(submitted[0].message).toBe("Cannot read '[user-path]' for [email]")
    expect(JSON.stringify(submitted)).not.toMatch(/Alice|taxes/)
  })

  it('a failed or refused upload leaves the report unsent and local', async () => {
    const s = store()
    const report = s.record('renderer-crash', 'Renderer process gone: crashed (5)')!
    submitStatus = 500
    expect(await s.send(report.id)).toEqual({ ok: false, reason: 'not-sent', report })
    submitStatus = null
    expect(await s.send(report.id)).toEqual({ ok: false, reason: 'not-sent', report })
    submitImpl = () => Promise.reject(new Error('offline'))
    expect(await s.send(report.id)).toMatchObject({ ok: false, reason: 'not-sent' })
    expect(s.list()[0]).toMatchObject({ sent: false, sentAt: null })
    submitImpl = null
    submitStatus = 200
    expect((await s.send(report.id)).ok).toBe(true)
  })

  it('keeps the list when sending is not wanted: delete and clear work and never post anything', () => {
    const s = store()
    const a = s.record('main-uncaught', new Error('a'))!
    const b = s.record('renderer-error', new Error('b'))!
    expect(s.remove(a.id)).toBe(true)
    expect(s.list().map((r) => r.id)).toEqual([b.id])
    expect(s.remove(a.id)).toBe(false)
    expect(s.clear()).toBe(true)
    expect(s.list()).toEqual([])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
    expect(submitted).toEqual([])
  })

  it('keeps at most the limit, newest first, and reads the file back after a restart', () => {
    const s = store()
    for (let i = 0; i < CRASH_REPORT_LIMITS.max + 5; i++) {
      clock += 1000
      s.record('main-uncaught', new Error(`e${i}`))
    }
    expect(s.list()).toHaveLength(CRASH_REPORT_LIMITS.max)
    expect(s.list()[0].message).toBe(`e${CRASH_REPORT_LIMITS.max + 4}`)
    const after = store().list()
    expect(after).toHaveLength(CRASH_REPORT_LIMITS.max)
    expect(after[0]).toEqual(s.list()[0])
  })

  it('a report that cannot be written is not reported as recorded', () => {
    mkdirSync(file + '.tmp')
    const report = store().record('main-uncaught', new Error('cannot save'))
    expect(report).toBeNull()
    expect(newReports).toEqual([])
    expect(existsSync(file)).toBe(false)
  })

  it('sanitizeCrashReport rejects shapes that are not reports and re-scrubs ones that are', () => {
    expect(sanitizeCrashReport(null)).toBeNull()
    expect(sanitizeCrashReport({})).toBeNull()
    expect(sanitizeCrashReport({ id: 'x'.repeat(0), kind: 'main-uncaught', source: 'main', at: 1, appVersion: '1', env: {}, message: 'm', stack: [] })).toBeNull()
    const ok = { id: 'crash-1', kind: 'renderer-error', source: 'renderer', at: 1.4, appVersion: '0.2.0', env: { platform: 'win32', arch: 'x64', runtime: 'Electron 30' }, message: 'x@y.com', stack: ['/home/u/f.js', 'D:\\data\\plan.docx'], sent: 'yes', sentAt: '1' }
    expect(sanitizeCrashReport(ok)).toEqual({
      id: 'crash-1', kind: 'renderer-error', source: 'renderer', at: 1, appVersion: '0.2.0',
      env: { platform: 'win32', arch: 'x64', runtime: 'Electron 30' }, message: '[email]', stack: ['[user-path]\\f.js', '[path]'], sent: false, sentAt: null,
    })
    expect(toCrashSubmission({ ...sanitizeCrashReport(ok)!, sent: true, sentAt: 5 })).not.toHaveProperty('sent')
  })
})

describe('the native consent prompt', () => {
  it('defaults to Cancel, so Enter, Esc and closing it all send nothing; only "Send report" sends', () => {
    const report = store().record('renderer-error', new Error("open 'C:\\Users\\Alice\\budget.xlsx' failed"))!
    const prompt = buildCrashSendPrompt(report)
    expect(prompt.buttons).toEqual(['Cancel', 'Send report'])
    expect(prompt.defaultId).toBe(0)
    expect(prompt.cancelId).toBe(0)
    expect(prompt.buttons[CRASH_SEND_CONFIRM_INDEX]).toBe('Send report')
    expect(prompt.type).toBe('question')
    expect(prompt.detail).toContain(`renderer-error · v0.2.0 · win32`)
    expect(prompt.detail).toContain('nothing is ever sent without this question')
    // The dialog shows the scrubbed report, never the raw one.
    expect(prompt.detail).not.toContain('Alice')
    expect(prompt.detail).not.toContain('budget')
  })
})

describe('main-process hooks', () => {
  it('record uncaught exceptions and unhandled rejections, and can be removed', () => {
    const target = new (class { listeners = new Map<string, Set<Function>>()
      on(e: string, f: Function) { this.listeners.set(e, (this.listeners.get(e) ?? new Set()).add(f)) }
      off(e: string, f: Function) { this.listeners.get(e)?.delete(f) }
    })()
    const s = store()
    const off = installMainProcessCrashHooks(s, target as unknown as NodeJS.Process)
    const emit = (e: string, payload: unknown) => target.listeners.get(e)!.forEach((f) => f(payload))
    emit('uncaughtException', new Error('main blew up'))
    emit('unhandledRejection', 'a promise was rejected')
    expect(s.list().map((r) => r.kind)).toEqual(['main-unhandled-rejection', 'main-uncaught'])
    off()
    expect(target.listeners.get('uncaughtException')!.size).toBe(0)
    expect(target.listeners.get('unhandledRejection')!.size).toBe(0)
    emit('uncaughtException', new Error('after removal'))
    expect(s.list()).toHaveLength(2)
    expect(submitted).toEqual([])
  })

  it('the hook itself never throws into a process that is already failing', () => {
    const target = new (class { listeners = new Map<string, Set<Function>>()
      on(e: string, f: Function) { this.listeners.set(e, (this.listeners.get(e) ?? new Set()).add(f)) }
      off() {}
    })()
    const failing = new CrashReportStore({
      file: () => join(dir, 'missing-dir', 'x', 'crash.json'),
      appVersion: () => { throw new Error('no version') },
      environment: () => { throw new Error('no env') },
      submit: () => Promise.resolve(null),
    })
    installMainProcessCrashHooks(failing, target as unknown as NodeJS.Process)
    const handler = [...target.listeners.get('uncaughtException')!][0]
    expect(() => handler(new Error('x'))).not.toThrow()
    expect(existsSync(join(dir, 'missing-dir'))).toBe(false)
  })
})
