import { create } from 'zustand'
import type { CrashReport, CrashSendResult } from '../../../shared/crashReportTypes'
import { useSettingsStore } from './settingsStore'

/**
 * The window's view of the crash reports main keeps on this PC.
 *
 * Mirrors the same split as reminders and macros: main owns the file, and
 * this store only holds what main last handed over. There is deliberately
 * NO function here that sends a report on its own — `send` is the one call
 * that reaches the network, and it is written so that it can only be
 * reached from the review screen, for a report that is on screen, after
 * the Send switch is on:
 *
 *   - the switch (`crashReporting`) is checked here, so a component that
 *     calls `send` by mistake while it is off sends nothing;
 *   - the report must be one main has stored (it is looked up by id in the
 *     list main returned), so the window cannot post a report it made up;
 *   - main then asks the person at the PC with a native dialog anyway.
 */

export interface CrashReportReview {
  /** The report currently open for review in Settings. */
  report: CrashReport | null
  /** Step 2 of the gate: the person pressed Send once, and must confirm. */
  confirming: boolean
}

interface CrashReportState extends CrashReportReview {
  reports: CrashReport[]
  loaded: boolean
  /** A send is in flight; the buttons are disabled until it settles. */
  sending: boolean
  /** The outcome of the last send, shown once. */
  notice: { kind: 'sent' | 'failed' | 'cancelled'; text: string } | null
  refresh: () => Promise<CrashReport[]>
  record: (error: unknown, frames?: string[]) => Promise<CrashReport | null>
  openReview: (id: string) => void
  closeReview: () => void
  /** Step 1 of the gate: "Send this report" → asks for the second click. */
  requestSend: () => boolean
  /** Cancels the second step. */
  cancelSend: () => void
  /** Step 2: confirmed → main asks the person at the PC with a native dialog. */
  confirmSend: () => Promise<CrashSendResult | null>
  remove: (id: string) => Promise<boolean>
  clear: () => Promise<boolean>
  clearNotice: () => void
  init: () => () => void
  reset: () => void
}

const UNAVAILABLE: CrashSendResult = { ok: false, reason: 'not-sent', report: null }

export const useCrashReportStore = create<CrashReportState>((set, get) => ({
  reports: [],
  loaded: false,
  sending: false,
  notice: null,
  report: null,
  confirming: false,

  refresh: async () => {
    const bridge = globalThis.window?.senti?.crashReportList
    // Reports that arrive while the list is in flight (a crash right now)
    // must not be overwritten by the slightly older list when it lands.
    const before = new Set(get().reports.map((r) => r.id))
    if (typeof bridge !== 'function') {
      set({ reports: get().reports.filter((r) => !before.has(r.id)), loaded: true })
      return []
    }
    try {
      const listed = await bridge()
      const reports = Array.isArray(listed) ? listed : []
      const arrivedMeanwhile = get().reports.filter((r) => !before.has(r.id) && !reports.some((x) => x.id === r.id))
      set({ reports: [...reports, ...arrivedMeanwhile], loaded: true })
      return get().reports
    } catch {
      set({ loaded: true })
      return get().reports
    }
  },

  record: async (error, frames) => {
    const bridge = globalThis.window?.senti?.crashReportRecord
    if (typeof bridge !== 'function') return null
    try {
      const report = await bridge(error, frames)
      if (report) set({ reports: [report, ...get().reports.filter((r) => r.id !== report.id)] })
      return report
    } catch {
      return null
    }
  },

  openReview: (id) => {
    const report = get().reports.find((r) => r.id === id) ?? null
    set({ report, confirming: false, notice: null })
  },

  closeReview: () => set({ report: null, confirming: false }),

  requestSend: () => {
    const { report, sending, confirming } = get()
    if (!report || report.sent || sending || confirming) return false
    // Checked here as well as in the card: with sending off, there is no
    // first step either, whatever calls this.
    if (!useSettingsStore.getState().crashReporting) return false
    set({ confirming: true, notice: null })
    return true
  },

  cancelSend: () => set({ confirming: false }),

  /**
   * The only path to the network. Returns null — and sends nothing — when
   * any part of the gate is not in place: the switch is off, nothing is
   * being reviewed, the second click did not happen, or the report is not
   * one main has stored.
   */
  confirmSend: async () => {
    const bridge = globalThis.window?.senti?.crashReportSend
    const { report, confirming, sending } = get()
    if (!bridge || !report || !confirming || sending || report.sent) return null
    if (!useSettingsStore.getState().crashReporting) {
      set({ confirming: false, notice: { kind: 'failed', text: 'Not sent — sending crash reports is switched off.' } })
      return null
    }
    if (!get().reports.some((r) => r.id === report.id)) return null
    set({ sending: true })
    try {
      const result = await bridge(report.id)
      if (result && result.ok && result.report) {
        set({
          reports: get().reports.map((r) => (r.id === result.report!.id ? result.report! : r)),
          report: result.report,
          confirming: false,
          notice: { kind: 'sent', text: 'Report sent. Thank you.' },
        })
      } else {
        const reason = result && !result.ok ? result.reason : 'not-sent'
        set({
          confirming: false,
          notice: {
            kind: reason === 'already-sent' ? 'cancelled' : 'failed',
            text:
              reason === 'already-sent'
                ? 'That report was already sent.'
                : reason === 'not-sent'
                  ? 'Not sent — the report is still kept on this PC.'
                  : 'That report is no longer available.',
          },
        })
      }
      return result ?? UNAVAILABLE
    } catch {
      set({ confirming: false, notice: { kind: 'failed', text: 'Not sent — the report is still kept on this PC.' } })
      return UNAVAILABLE
    } finally {
      set({ sending: false })
    }
  },

  remove: async (id) => {
    const bridge = globalThis.window?.senti?.crashReportDelete
    if (typeof bridge !== 'function') return false
    const removed = await bridge(id).catch(() => false)
    if (removed) {
      const report = get().report
      set({ reports: get().reports.filter((r) => r.id !== id), ...(report?.id === id ? { report: null, confirming: false } : {}) })
    }
    return removed
  },

  clear: async () => {
    const bridge = globalThis.window?.senti?.crashReportClear
    if (typeof bridge !== 'function') return false
    const cleared = await bridge().catch(() => false)
    if (cleared) set({ reports: [], report: null, confirming: false })
    return cleared
  },

  clearNotice: () => set({ notice: null }),

  init: () => {
    void get().refresh()
    const off = globalThis.window?.senti?.onCrashReportRecorded?.((report) => {
      set({ reports: [report, ...get().reports.filter((r) => r.id !== report.id)] })
    })

    // Errors outside the React tree — an unhandled rejection in a service,
    // a script error in a worker-backed module — are reported too. One
    // record per few seconds at most: a rejection inside a polling loop
    // must not fill the history with the same report and push out the real
    // one that came before it.
    const target = globalThis.window
    if (!target) return () => off?.()
    let lastAt = 0
    let lastMessage = ''
    const guard = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error ?? '')
      const now = Date.now()
      if (message === lastMessage && now - lastAt < 30_000) return false
      if (now - lastAt < 3_000) return false
      lastAt = now
      lastMessage = message
      return true
    }
    const onError = (event: ErrorEvent) => {
      if (!event.error && !event.message) return
      if (guard(event.error ?? event.message)) void get().record(event.error ?? event.message)
    }
    const onRejection = (event: PromiseRejectionEvent) => {
      if (guard(event.reason)) void get().record(event.reason)
    }
    target.addEventListener('error', onError)
    target.addEventListener('unhandledrejection', onRejection)
    return () => {
      off?.()
      target.removeEventListener('error', onError)
      target.removeEventListener('unhandledrejection', onRejection)
    }
  },

  reset: () => set({ reports: [], loaded: false, sending: false, notice: null, report: null, confirming: false }),
}))
