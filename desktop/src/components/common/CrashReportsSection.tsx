import { memo, useEffect, useRef, useState } from 'react'
import type { CrashReport } from '../../../../shared/crashReportTypes'
import { useCrashReportStore } from '../../state/crashReportStore'
import { useSettingsStore } from '../../state/settingsStore'
import StatusMessage from './StatusMessage'

/**
 * "Crash reports" — what Sentinel recorded when something went wrong, and
 * the one place a report can leave this PC.
 *
 * Three things are true at once here, and the card is laid out to show it:
 *
 *  - The list is ALWAYS kept and always visible. Switching "Send crash
 *    reports" off does not hide or delete anything; it only removes the
 *    Send button. You can still read and delete reports.
 *  - Nothing is sent until it has been reviewed: a report opens in full,
 *    then "Send" asks for a second click, and main then asks once more with
 *    a native dialog that this page cannot answer. Three deliberate steps.
 *  - A report describes the fault, not the person: error message, stack,
 *    app version and operating system — scrubbed of names, paths, addresses
 *    and secrets before it was written, and shown here exactly as it would
 *    be sent, so the review is honest.
 */

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const KIND_LABEL: Record<CrashReport['kind'], string> = {
  'main-uncaught': 'Sentinel hit an error',
  'main-unhandled-rejection': 'A background task failed',
  'renderer-crash': 'The window stopped responding',
  'renderer-error': 'A part of the window failed to load',
}

function CrashReportsSection() {
  const reports = useCrashReportStore((s) => s.reports)
  const loaded = useCrashReportStore((s) => s.loaded)
  const review = useCrashReportStore((s) => s.report)
  const confirming = useCrashReportStore((s) => s.confirming)
  const sending = useCrashReportStore((s) => s.sending)
  const notice = useCrashReportStore((s) => s.notice)
  const enabled = useSettingsStore((s) => s.crashReporting)
  const setEnabled = useSettingsStore((s) => s.setCrashReporting)

  const [confirmingClear, setConfirmingClear] = useState(false)
  const [localNotice, setLocalNotice] = useState('')
  const reviewRef = useRef<HTMLDivElement | null>(null)
  /** The Review button for each listed report, so focus can come back to the SAME report's button after closing. */
  const openButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const returnFocusIdRef = useRef<string | null>(null)

  // The list lives in main; read it whenever this card is shown.
  useEffect(() => {
    void useCrashReportStore.getState().refresh()
  }, [])

  // Opening a report moves focus to it. Closing re-creates the list, so focus
  // goes to the new button for that same report — the old element is gone.
  useEffect(() => {
    if (review) {
      reviewRef.current?.focus()
      return
    }
    const id = returnFocusIdRef.current
    returnFocusIdRef.current = null
    if (id) openButtonRefs.current.get(id)?.focus()
  }, [review])

  useEffect(() => {
    if (!confirmingClear) return
    const timer = window.setTimeout(() => setConfirmingClear(false), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmingClear])

  const open = (report: CrashReport) => {
    returnFocusIdRef.current = report.id
    setLocalNotice('')
    useCrashReportStore.getState().openReview(report.id)
  }

  const close = () => {
    useCrashReportStore.getState().closeReview()
  }

  const requestSend = () => {
    if (!useCrashReportStore.getState().requestSend()) return
  }

  const confirmSend = async () => {
    const result = await useCrashReportStore.getState().confirmSend()
    // `confirmSend` already wrote the outcome to the store notice.
    if (!result) setLocalNotice('Not sent — the report is still kept on this PC.')
  }

  const remove = async (report: CrashReport) => {
    const ok = await useCrashReportStore.getState().remove(report.id)
    if (ok) setLocalNotice(`Deleted the report from ${TIME.format(report.at)}.`)
  }

  const clearAll = async () => {
    if (!confirmingClear) {
      setConfirmingClear(true)
      return
    }
    setConfirmingClear(false)
    const count = reports.length
    if (await useCrashReportStore.getState().clear()) {
      setLocalNotice(count === 0 ? 'There were no reports to delete.' : `Deleted ${count} report${count === 1 ? '' : 's'}.`)
    }
  }

  return (
    <section aria-labelledby="sentinel-crash-reports-title" data-testid="crash-reports-section" className="ds-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 id="sentinel-crash-reports-title" className="section-title">
            Crash reports
          </h4>
          <p className="section-sub mt-1">
            When Sentinel crashes or hits an error, a short report is kept on this PC: the error, the app
            version and the operating system. It never contains your name, file names, window titles,
            conversations or anything you typed. Reports stay here until you delete them.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setEnabled(!enabled)
            setLocalNotice('')
          }}
          aria-pressed={enabled}
          aria-label="Offer to send crash reports after I review them"
          data-testid="crash-reporting-switch"
          className="ds-switch shrink-0"
        >
          <span className="ds-switch-thumb" />
        </button>
      </div>

      <div className="ds-well mt-3.5 flex items-start justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-primary" data-testid="crash-reporting-state">
            {enabled ? 'Sending is on — after review' : 'Sending is off'}
          </div>
          <div className="mt-1 text-xs leading-relaxed text-secondary">
            {enabled
              ? 'You can send a report after you have read it. Nothing is ever sent automatically, and each report asks you to confirm.'
              : 'Reports are still kept below so you can look at them. Nothing is ever sent, and no button offers to.'}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void clearAll()}
            disabled={reports.length === 0}
            data-testid="crash-reports-clear"
            className="ds-btn ds-btn-danger ds-btn-sm"
          >
            {confirmingClear ? 'Confirm delete all' : 'Delete all'}
          </button>
        </div>
      </div>

      <StatusMessage
        message={notice?.text ?? localNotice}
        tone={notice?.kind === 'sent' ? 'success' : notice?.kind === 'failed' ? 'danger' : 'accent'}
        testId="crash-reports-status"
      />

      {review ? (
        <div
          ref={reviewRef}
          tabIndex={-1}
          role="group"
          aria-labelledby="sentinel-crash-review-title"
          data-testid="crash-report-review"
          className="ds-well mt-3.5 border-line-accent p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-primary" id="sentinel-crash-review-title">
                {KIND_LABEL[review.kind]}
              </div>
              <div className="mt-0.5 font-mono text-xs text-secondary" data-testid="crash-review-meta">
                {TIME.format(review.at)} · v{review.appVersion} · {review.env.platform} {review.env.arch}
              </div>
            </div>
            <button type="button" onClick={close} data-testid="crash-review-close" className="ds-btn ds-btn-secondary ds-btn-sm shrink-0">
              Back to list
            </button>
          </div>

          <p className="mt-3 text-xs text-secondary">
            This is the whole report, exactly as it would be sent.
          </p>
          <pre
            data-testid="crash-report-contents"
            className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-ds-md border border-line-subtle bg-bg-panel p-3 font-mono text-xs leading-relaxed text-primary"
          >
            {JSON.stringify(
              {
                kind: review.kind,
                source: review.source,
                at: new Date(review.at).toISOString(),
                appVersion: review.appVersion,
                env: review.env,
                message: review.message,
                stack: review.stack,
              },
              null,
              2,
            )}
          </pre>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {review.sent ? (
              <span className="ds-badge ds-badge-success" data-testid="crash-review-sent">
                Sent {review.sentAt ? TIME.format(review.sentAt) : ''}
              </span>
            ) : enabled ? (
              confirming ? (
                <>
                  <button
                    type="button"
                    onClick={() => void confirmSend()}
                    disabled={sending}
                    data-testid="crash-send-confirm"
                    className="ds-btn ds-btn-primary ds-btn-sm"
                  >
                    {sending ? 'Sending…' : 'Yes, send this report'}
                  </button>
                  <button
                    type="button"
                    onClick={() => useCrashReportStore.getState().cancelSend()}
                    disabled={sending}
                    data-testid="crash-send-cancel"
                    className="ds-btn ds-btn-secondary ds-btn-sm"
                  >
                    Don&apos;t send
                  </button>
                  <span className="text-xs text-secondary" data-testid="crash-send-prompt">
                    Sentinel will ask you once more before anything leaves this PC.
                  </span>
                </>
              ) : (
                <button type="button" onClick={requestSend} data-testid="crash-send" className="ds-btn ds-btn-secondary ds-btn-sm">
                  Send this report
                </button>
              )
            ) : (
              <span className="text-xs text-secondary" data-testid="crash-send-unavailable">
                Turn on sending above to send this report.
              </span>
            )}
            <button type="button" onClick={() => void remove(review)} data-testid="crash-review-delete" className="ds-btn ds-btn-danger ds-btn-sm">
              Delete this report
            </button>
          </div>
        </div>
      ) : reports.length === 0 ? (
        <p
          className="ds-well mt-3.5 border-dashed p-4 text-xs leading-relaxed text-secondary"
          data-testid="crash-reports-empty"
        >
          {loaded
            ? 'No crash reports on this PC. If Sentinel ever crashes or hits an error, a report will appear here.'
            : 'Looking for reports…'}
        </p>
      ) : (
        <ul className="mt-3.5 grid gap-2" aria-label="Crash reports kept on this PC" data-testid="crash-report-list">
          {reports.map((report) => (
            <li key={report.id} className="ds-well flex items-start justify-between gap-3 px-4 py-3" data-testid="crash-report-item">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-primary">{KIND_LABEL[report.kind]}</span>
                  {report.sent && <span className="ds-badge ds-badge-success">Sent</span>}
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-secondary" data-testid="crash-report-summary">
                  {TIME.format(report.at)} · v{report.appVersion} · {report.message}
                </div>
              </div>
              <button
                type="button"
                ref={(el) => {
                  if (el) openButtonRefs.current.set(report.id, el)
                  else openButtonRefs.current.delete(report.id)
                }}
                onClick={() => open(report)}
                data-testid="crash-report-open"
                className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
              >
                Review
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export default memo(CrashReportsSection)
