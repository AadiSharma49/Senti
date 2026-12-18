import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  CRASH_REPORT_LIMITS,
  sanitizeCrashError,
  sanitizeCrashReport,
  toCrashSubmission,
  type CrashReport,
  type CrashReportEnvironment,
  type CrashReportKind,
  type CrashReportSubmission,
  type CrashSendResult,
} from '../../shared/crashReportTypes'

/**
 * Crash and error reports, owned by the main process.
 *
 * Three rules, and each one is enforced here rather than in the window:
 *
 *  1. NOTHING IS SENT WITHOUT THE PERSON AT THE PC. `send` takes the id of a
 *     report that is already stored — the one shown in Settings — and the
 *     caller (main.ts) has already asked the human through a native dialog.
 *     The renderer cannot hand over a report of its own making, and nothing
 *     in this file ever reaches the network on its own.
 *  2. A report never holds personal information. Every field passes through
 *     the shared scrubber before it is written to disk, and again before it
 *     is sent, so even a hand-edited `crash-reports.json` leaves clean.
 *  3. The list is kept whether or not sending is switched on. Switching the
 *     setting off only removes the Send button; the history stays, and so
 *     does Delete.
 */

export interface CrashReporterOptions {
  file: () => string
  /** The current version of the app. */
  appVersion: () => string
  /** `process.platform`, `process.arch` and the Electron/Chromium version. */
  environment: () => CrashReportEnvironment
  /** Posts a reviewed report to the configured server. Returns the HTTP status, or null when nothing left the PC. */
  submit: (report: CrashReportSubmission) => Promise<number | null>
  /** Called with the new report after it has been written to disk. */
  onNew?: (report: CrashReport) => void
  now?: () => number
}

/** Newest first, and a stable order for two reports that share a millisecond. */
const byNewestFirst = (a: CrashReport, b: CrashReport) => b.at - a.at || (a.id < b.id ? 1 : -1)

/** What the native Send dialog shows. Kept here, pure, so its wording and defaults can be checked without a window. */
export interface CrashSendPrompt {
  type: 'question'
  title: string
  message: string
  detail: string
  buttons: [string, string]
  defaultId: 0
  cancelId: 0
  noLink: true
}

/** The index of "Send report" in the prompt's buttons; every other answer means "do not send". */
export const CRASH_SEND_CONFIRM_INDEX = 1

/**
 * The question a person at the PC must answer before a report leaves. The
 * safe answer is the default, so pressing Enter, Esc or closing the dialog
 * all send nothing. The detail is built from the stored, scrubbed report —
 * it names the fault, and never the person.
 */
export function buildCrashSendPrompt(report: CrashReport): CrashSendPrompt {
  return {
    type: 'question',
    title: 'Send crash report',
    message: 'Send this crash report to Sentinel?',
    detail:
      `${report.kind} · v${report.appVersion} · ${report.env.platform}\n\n` +
      'It contains the error message and stack, the app version and the operating system. ' +
      'It contains no name, file names, window titles, conversations or anything you typed — ' +
      'you saw the full report in Settings. Nothing else is sent, and nothing is ever sent without this question.',
    buttons: ['Cancel', 'Send report'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}

export class CrashReportStore {
  private reports: CrashReport[] | null = null
  private readonly now: () => number

  constructor(private readonly options: CrashReporterOptions) {
    this.now = options.now ?? Date.now
  }

  /** Read the file once; after that every change is written through. */
  private load(): CrashReport[] {
    if (this.reports) return this.reports
    let loaded: CrashReport[] = []
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.options.file(), 'utf8'))
      if (Array.isArray(parsed)) {
        const seen = new Set<string>()
        // Each entry is re-validated and re-scrubbed: a damaged one is dropped on its own.
        for (const raw of parsed) {
          const report = sanitizeCrashReport(raw)
          if (report && !seen.has(report.id)) {
            seen.add(report.id)
            loaded.push(report)
          }
        }
      }
    } catch {
      // Missing or unreadable: an empty history, never a crash in the crash reporter.
      loaded = []
    }
    this.reports = loaded.sort(byNewestFirst).slice(0, CRASH_REPORT_LIMITS.max)
    return this.reports
  }

  list(): CrashReport[] {
    return this.load().map((r) => ({ ...r, stack: [...r.stack], env: { ...r.env } }))
  }

  get(id: unknown): CrashReport | null {
    return this.list().find((r) => r.id === id) ?? null
  }

  /** Record an error from either process. Returns the stored report, or null when the disk refused it. */
  record(kind: CrashReportKind, error: unknown, extraFrames: string[] = []): CrashReport | null {
    const source = kind.startsWith('main-') ? 'main' : 'renderer'
    const { message, stack } = sanitizeCrashError(error)
    const env = this.options.environment()
    const report: CrashReport = {
      id: `crash-${randomUUID()}`,
      kind,
      source,
      at: Math.round(this.now()),
      appVersion: String(this.options.appVersion() ?? '').slice(0, CRASH_REPORT_LIMITS.appVersionMax),
      env: {
        platform: String(env?.platform ?? '').slice(0, CRASH_REPORT_LIMITS.platformMax),
        arch: String(env?.arch ?? '').slice(0, CRASH_REPORT_LIMITS.archMax),
        runtime: String(env?.runtime ?? '').slice(0, CRASH_REPORT_LIMITS.runtimeMax),
      },
      message,
      stack: [...stack, ...extraFrames.map((f) => sanitizeCrashError(String(f)).message)],
      sent: false,
      sentAt: null,
    }
    // The id and fixed fields were built here, but running the whole record
    // through the validator is what makes "scrubbed before it is written" a
    // property of the file rather than of this code path.
    const clean = sanitizeCrashReport(report)
    if (!clean) return null
    const next = [clean, ...this.load()].slice(0, CRASH_REPORT_LIMITS.max)
    if (!this.save(next)) return null
    this.options.onNew?.(clean)
    return { ...clean, stack: [...clean.stack], env: { ...clean.env } }
  }

  /**
   * Send a report the user has reviewed, by id. The caller is responsible
   * for the consent dialog; this only makes sure that what leaves is the
   * stored, scrubbed copy and nothing else, and that it is marked sent.
   */
  async send(id: unknown): Promise<CrashSendResult> {
    const current = typeof id === 'string' ? this.get(id) : null
    if (!current) return { ok: false, reason: 'unknown', report: null }
    if (current.sent) return { ok: false, reason: 'already-sent', report: current }
    // Re-scrubbed from the stored fields, never from anything the caller supplied.
    const submission = toCrashSubmission(sanitizeCrashReport(current) ?? current)
    let status: number | null
    try {
      status = await this.options.submit(submission)
    } catch {
      status = null
    }
    if (status === null || status < 200 || status >= 300) {
      return { ok: false, reason: 'not-sent', report: current }
    }
    const sentAt = Math.round(this.now())
    const next = this.load().map((r) => (r.id === current.id ? { ...r, sent: true, sentAt } : r))
    this.save(next)
    const updated = next.find((r) => r.id === current.id) ?? current
    return { ok: true, report: { ...updated, stack: [...updated.stack], env: { ...updated.env } } }
  }

  remove(id: unknown): boolean {
    const before = this.load()
    const next = before.filter((r) => r.id !== id)
    if (next.length === before.length) return false
    if (!this.save(next)) return false
    return true
  }

  clear(): boolean {
    return this.save([])
  }

  private save(list: CrashReport[]): boolean {
    const file = this.options.file()
    const tmp = `${file}.tmp`
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, JSON.stringify(list))
      renameSync(tmp, file)
      this.reports = list
      return true
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
      console.error('[CrashReports] Could not save:', err)
      return false
    }
  }
}

/**
 * Install the main-process hooks. Returns a function that removes them.
 *
 * A handler here must never throw or exit: an uncaught exception has already
 * happened, and the job now is to leave a report and let the app carry on
 * exactly as it would have — the same console line, the same exit.
 */
export function installMainProcessCrashHooks(
  store: CrashReportStore,
  target: Pick<NodeJS.Process, 'on' | 'off'> = process,
): () => void {
  // Wrapped twice on purpose: a handler here runs because something already
  // went wrong, so it must not be able to go wrong itself — not through the
  // store, and not through a listener that logs on the way out.
  const capture = (kind: CrashReportKind, err: unknown) => {
    try {
      store.record(kind, err)
    } catch {
      // Nothing was recorded; the app carries on exactly as it would have.
    }
  }
  const onUncaught = (err: unknown) => capture('main-uncaught', err)
  const onRejection = (reason: unknown) => capture('main-unhandled-rejection', reason)
  target.on('uncaughtException', onUncaught)
  target.on('unhandledRejection', onRejection)
  return () => {
    try { target.off('uncaughtException', onUncaught) } catch { /* already gone */ }
    try { target.off('unhandledRejection', onRejection) } catch { /* already gone */ }
  }
}
