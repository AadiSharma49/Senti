// @vitest-environment jsdom
/**
 * Crash reports as the person at the PC meets them, in a real DOM.
 *
 *  - Opt-out by default: a fresh install never offers to send anything.
 *  - The history is theirs either way: it is listed, readable and deletable
 *    with sending off, and no control in that state can reach the network.
 *  - Review before send: nothing leaves without the report being opened,
 *    a second click, and then the native dialog main owns — and "Don't send"
 *    or a refusal in that dialog sends nothing.
 *  - An error in the React tree, an unhandled rejection or a script error is
 *    captured for them to look at later, without flooding the list.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CrashReport, CrashSendResult } from '../../shared/crashReportTypes'
import ErrorBoundary from '../src/components/common/ErrorBoundary'
import CrashReportsSection from '../src/components/common/CrashReportsSection'
import { useCrashReportStore } from '../src/state/crashReportStore'
import { CRASH_REPORTING_KEY, useSettingsStore } from '../src/state/settingsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const bridge = {
  crashReportList: vi.fn<() => Promise<CrashReport[]>>(),
  crashReportRecord: vi.fn<(error: unknown, frames?: string[]) => Promise<CrashReport | null>>(),
  crashReportDelete: vi.fn<(id: string) => Promise<boolean>>(),
  crashReportClear: vi.fn<() => Promise<boolean>>(),
  crashReportSend: vi.fn<(id: string) => Promise<CrashSendResult>>(),
  onCrashReportRecorded: vi.fn((cb: (report: CrashReport) => void) => {
    recordedListener = cb
    return () => { recordedListener = null }
  }),
}
let recordedListener: ((report: CrashReport) => void) | null = null

const report = (overrides: Partial<CrashReport> = {}): CrashReport => ({
  id: 'crash-1',
  kind: 'renderer-error',
  source: 'renderer',
  at: Date.parse('2026-12-18T09:30:00Z'),
  appVersion: '0.2.0',
  env: { platform: 'win32', arch: 'x64', runtime: 'Electron 30.0.0' },
  message: "Cannot read properties of undefined (reading 'map')",
  stack: ['at MacroList ([user-path]\\MacroList.tsx:88:19)'],
  sent: false,
  sentAt: null,
  ...overrides,
})

let container: HTMLDivElement | null = null
let root: Root | null = null

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderUi(element: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(element)
  })
  await flush()
}

const q = (testId: string) => container?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null
const all = (testId: string) => [...(container?.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`) ?? [])]
const text = (testId: string) => q(testId)?.textContent ?? ''

async function clickEl(el: HTMLElement | null) {
  expect(el, 'expected an element to click').not.toBeNull()
  await act(async () => {
    el!.click()
  })
  await flush()
}

async function toggleSending(on: boolean) {
  await act(async () => {
    useSettingsStore.getState().setCrashReporting(on)
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  recordedListener = null
  ;(window as unknown as { senti: unknown }).senti = bridge
  useSettingsStore.setState({ setupCompleted: true, crashReporting: false })
  useCrashReportStore.getState().reset()
  bridge.crashReportList.mockResolvedValue([])
  bridge.crashReportRecord.mockResolvedValue(null)
  bridge.crashReportDelete.mockResolvedValue(true)
  bridge.crashReportClear.mockResolvedValue(true)
  bridge.crashReportSend.mockResolvedValue({ ok: false, reason: 'not-sent', report: null })
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = null
  }
  container?.remove()
  container = null
})

describe('opt-out by default', () => {
  it('a fresh install has sending off, and the card says so', async () => {
    await renderUi(<CrashReportsSection />)
    expect(useSettingsStore.getState().crashReporting).toBe(false)
    expect(q('crash-reporting-switch')?.getAttribute('aria-pressed')).toBe('false')
    expect(text('crash-reporting-state')).toBe('Sending is off')
    expect(text('crash-reports-section')).toContain('Nothing is ever sent')
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
  })

  it('only an explicit, remembered "on" turns it on; anything else stored counts as off', async () => {
    for (const stored of ['"yes"', '1', 'null', '{}', 'true-ish', '"TRUE"']) {
      localStorage.setItem(CRASH_REPORTING_KEY, stored)
      vi.resetModules()
      const { useSettingsStore: fresh } = await import('../src/state/settingsStore')
      expect(fresh.getState().crashReporting, stored).toBe(false)
    }
    localStorage.setItem(CRASH_REPORTING_KEY, 'true')
    vi.resetModules()
    const { useSettingsStore: freshOn } = await import('../src/state/settingsStore')
    expect(freshOn.getState().crashReporting).toBe(true)
  })

  it('the switch is a real toggle button: pressing it turns sending on and remembers it; pressing again turns it off', async () => {
    await renderUi(<CrashReportsSection />)
    await clickEl(q('crash-reporting-switch'))
    expect(useSettingsStore.getState().crashReporting).toBe(true)
    expect(localStorage.getItem(CRASH_REPORTING_KEY)).toBe('true')
    expect(q('crash-reporting-switch')?.getAttribute('aria-pressed')).toBe('true')
    expect(text('crash-reporting-state')).toBe('Sending is on — after review')
    expect(text('crash-reports-section')).toContain('Nothing is ever sent automatically')

    await clickEl(q('crash-reporting-switch'))
    expect(useSettingsStore.getState().crashReporting).toBe(false)
    expect(localStorage.getItem(CRASH_REPORTING_KEY)).toBe('false')
  })
})

describe('the past-reports list is kept and visible even when sending is off', () => {
  it('shows an empty state and never asks the bridge to send anything', async () => {
    await renderUi(<CrashReportsSection />)
    expect(q('crash-reports-empty')).not.toBeNull()
    expect(bridge.crashReportList).toHaveBeenCalled()
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
    expect((q('crash-reports-clear') as HTMLButtonElement).disabled).toBe(true)
  })

  it('lists kept reports, lets each one be opened and read in full, and offers no way to send', async () => {
    bridge.crashReportList.mockResolvedValue([
      report(),
      report({ id: 'crash-2', kind: 'main-uncaught', source: 'main', message: 'boom', sent: true, sentAt: 1 }),
    ])
    await renderUi(<CrashReportsSection />)
    expect(all('crash-report-item')).toHaveLength(2)
    expect(all('crash-report-item')[1].textContent).toContain('Sent')

    // Open the first: the whole report is shown, exactly as it would be sent.
    await clickEl(all('crash-report-open')[0])
    const contents = q('crash-report-contents')?.textContent ?? ''
    expect(contents).toContain("Cannot read properties of undefined (reading 'map')")
    expect(contents).toContain('MacroList.tsx:88:19')
    expect(contents).toContain('"appVersion": "0.2.0"')
    expect(contents).toContain('"platform": "win32"')
    expect(contents).not.toContain('"sent"')
    expect(q('crash-send')).toBeNull()
    expect(q('crash-send-unavailable')?.textContent).toContain('Turn on sending above')
    expect(bridge.crashReportSend).not.toHaveBeenCalled()

    await clickEl(q('crash-review-close'))
    expect(q('crash-report-review')).toBeNull()
  })

  it('a report can be deleted from the review, and the whole history with a two-step Delete all', async () => {
    bridge.crashReportList.mockResolvedValue([report(), report({ id: 'crash-2', message: 'second' })])
    await renderUi(<CrashReportsSection />)

    await clickEl(all('crash-report-open')[1])
    await clickEl(q('crash-review-delete'))
    expect(bridge.crashReportDelete).toHaveBeenCalledWith('crash-2')
    expect(all('crash-report-item')).toHaveLength(1)
    expect(text('crash-reports-status')).toContain('Deleted the report')

    // Delete all needs a second click and says so the first time.
    await clickEl(q('crash-reports-clear'))
    expect(bridge.crashReportClear).not.toHaveBeenCalled()
    expect(q('crash-reports-clear')?.textContent).toBe('Confirm delete all')
    await clickEl(q('crash-reports-clear'))
    expect(bridge.crashReportClear).toHaveBeenCalledTimes(1)
    expect(q('crash-reports-empty')).not.toBeNull()
    expect(text('crash-reports-status')).toContain('Deleted 1 report')
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
  })

  it('focus moves into the review when it opens and back to the button that opened it', async () => {
    bridge.crashReportList.mockResolvedValue([report()])
    await renderUi(<CrashReportsSection />)
    await clickEl(q('crash-report-open'))
    expect(document.activeElement).toBe(q('crash-report-review'))
    await clickEl(q('crash-review-close'))
    expect(document.activeElement).toBe(q('crash-report-open'))
  })
})

describe('review before send — nothing leaves without three deliberate steps', () => {
  it('with sending off, even a direct call to the store sends nothing', async () => {
    bridge.crashReportList.mockResolvedValue([report()])
    await renderUi(<CrashReportsSection />)
    await clickEl(q('crash-report-open'))

    // A component that ignores the switch and calls the store directly: still nothing.
    expect(useCrashReportStore.getState().requestSend()).toBe(false)
    useCrashReportStore.setState({ confirming: true })
    expect(await useCrashReportStore.getState().confirmSend()).toBeNull()
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
    expect(text('crash-reports-status')).toContain('switched off')
  })

  it('with sending on: Review → Send this report → "Yes, send" asks main; main says yes → sent', async () => {
    bridge.crashReportList.mockResolvedValue([report()])
    bridge.crashReportSend.mockResolvedValue({ ok: true, report: report({ sent: true, sentAt: 123 }) })
    await renderUi(<CrashReportsSection />)
    await toggleSending(true)

    // Sending is on, but nothing has been reviewed yet: no send control exists.
    expect(q('crash-send')).toBeNull()
    expect(bridge.crashReportSend).not.toHaveBeenCalled()

    await clickEl(q('crash-report-open'))
    expect(q('crash-send')?.textContent).toBe('Send this report')

    // Step 1: "Send this report" only asks for confirmation; main is not involved yet.
    await clickEl(q('crash-send'))
    expect(q('crash-send-prompt')?.textContent).toContain('ask you once more')
    expect(bridge.crashReportSend).not.toHaveBeenCalled()

    // Step 2: the second click names the report that is on screen, and nothing else.
    await clickEl(q('crash-send-confirm'))
    expect(bridge.crashReportSend).toHaveBeenCalledTimes(1)
    expect(bridge.crashReportSend).toHaveBeenCalledWith('crash-1')
    expect(text('crash-reports-status')).toBe('Report sent. Thank you.')
    expect(q('crash-review-sent')).not.toBeNull()
    expect(q('crash-send')).toBeNull()
  })

  it('"Don\'t send" at the second step, or Cancel in the native dialog, sends nothing and keeps the report', async () => {
    bridge.crashReportList.mockResolvedValue([report()])
    await renderUi(<CrashReportsSection />)
    await toggleSending(true)
    await clickEl(q('crash-report-open'))

    await clickEl(q('crash-send'))
    await clickEl(q('crash-send-cancel'))
    expect(q('crash-send')?.textContent).toBe('Send this report')
    expect(bridge.crashReportSend).not.toHaveBeenCalled()

    // Confirmed here, but the person pressed Cancel in main's own dialog.
    await clickEl(q('crash-send'))
    bridge.crashReportSend.mockResolvedValue({ ok: false, reason: 'not-sent', report: report() })
    await clickEl(q('crash-send-confirm'))
    expect(bridge.crashReportSend).toHaveBeenCalledTimes(1)
    expect(text('crash-reports-status')).toBe('Not sent — the report is still kept on this PC.')
    expect(q('crash-review-sent')).toBeNull()
    // The review stays open with the report, so it can be retried or deleted.
    expect(q('crash-report-review')).not.toBeNull()
    expect(q('crash-send')?.textContent).toBe('Send this report')
    expect(useCrashReportStore.getState().reports).toMatchObject([{ id: 'crash-1', sent: false }])
  })

  it('a report that main no longer has is not sent, and the review says so', async () => {
    bridge.crashReportList.mockResolvedValue([report()])
    await renderUi(<CrashReportsSection />)
    await toggleSending(true)
    await clickEl(q('crash-report-open'))
    await clickEl(q('crash-send'))
    bridge.crashReportSend.mockResolvedValue({ ok: false, reason: 'unknown', report: null })
    await clickEl(q('crash-send-confirm'))
    expect(text('crash-reports-status')).toBe('That report is no longer available.')
  })

  it('the store refuses to send anything that is not a report main has listed', async () => {
    await renderUi(<CrashReportsSection />)
    await toggleSending(true)
    useCrashReportStore.setState({ reports: [report()], report: report({ id: 'crash-forged' }), confirming: true })
    expect(await useCrashReportStore.getState().confirmSend()).toBeNull()
    useCrashReportStore.setState({ report: null })
    useCrashReportStore.setState({ confirming: true })
    expect(await useCrashReportStore.getState().confirmSend()).toBeNull()
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
  })
})

describe('capturing errors for later review', () => {
  function Bomb(): never {
    throw new Error('the macro list exploded')
  }

  it('an error caught by the React boundary is handed to main, with its component frames', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    bridge.crashReportRecord.mockResolvedValue(report({ id: 'crash-new' }))
    try {
      await renderUi(
        <ErrorBoundary name="root">
          <Bomb />
        </ErrorBoundary>,
      )
    } finally {
      consoleError.mockRestore()
    }
    expect(container?.textContent).toContain('COMPONENT CRASH DETECTED')
    expect(bridge.crashReportRecord).toHaveBeenCalledTimes(1)
    const [error, frames] = bridge.crashReportRecord.mock.calls[0]
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('the macro list exploded')
    // React's component stack names the component that threw and the boundary that caught it.
    expect(frames?.join('\n')).toContain('Bomb')
    expect(frames?.join('\n')).toContain('ErrorBoundary')
    expect(useCrashReportStore.getState().reports.map((r) => r.id)).toEqual(['crash-new'])
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
  })

  it('a report main records on its own (a main-process crash, or the window dying) appears in the list', async () => {
    await renderUi(<CrashReportsSection />)
    const off = useCrashReportStore.getState().init()
    try {
      expect(bridge.onCrashReportRecorded).toHaveBeenCalled()
      const pushed = report({ id: 'crash-main', kind: 'main-uncaught', source: 'main', message: 'ENOENT: x' })
      await act(async () => {
        recordedListener?.(pushed)
      })
      expect(useCrashReportStore.getState().reports.map((r) => r.id)).toEqual(['crash-main'])
      expect(all('crash-report-item')).toHaveLength(1)
      expect(all('crash-report-item')[0].textContent).toContain('Sentinel hit an error')
    } finally {
      off()
    }
  })

  it('a report that arrives while the list is still loading is not lost when the list lands', async () => {
    let resolveList!: (reports: CrashReport[]) => void
    bridge.crashReportList.mockReturnValue(new Promise<CrashReport[]>((resolve) => { resolveList = resolve }))
    const off = useCrashReportStore.getState().init()
    try {
      await act(async () => {
        recordedListener?.(report({ id: 'crash-during-load' }))
      })
      await act(async () => {
        resolveList([report({ id: 'crash-from-disk' })])
      })
      expect(useCrashReportStore.getState().reports.map((r) => r.id)).toEqual(['crash-from-disk', 'crash-during-load'])
      // A second refresh takes main's list as it is now, minus nothing that arrived meanwhile.
      bridge.crashReportList.mockResolvedValue([report({ id: 'crash-from-disk' })])
      await useCrashReportStore.getState().refresh()
      expect(useCrashReportStore.getState().reports.map((r) => r.id)).toEqual(['crash-from-disk'])
    } finally {
      off()
    }
  })

  it('window errors and unhandled rejections are recorded, but a repeating one cannot flood the list', async () => {
    bridge.crashReportRecord.mockResolvedValue(null)
    const off = useCrashReportStore.getState().init()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      const reject = (message: string) => {
        const reason = new Error(message)
        const promise = Promise.reject(reason)
        promise.catch(() => {}) // the event is what is under test, not Node's own unhandled-rejection tracking
        return act(async () => {
          window.dispatchEvent(new PromiseRejectionEvent('unhandledrejection', { promise, reason }))
        })
      }
      await reject('first')
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(1)
      // The same rejection again from a polling loop, moments later: not a new report.
      clock.mockReturnValue(now + 100)
      await reject('first')
      await reject('different, but too soon after the last one')
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(1)
      // A genuinely new error, after a pause, is recorded.
      clock.mockReturnValue(now + 10_000)
      await reject('second')
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(2)
      // The first one again after a long enough gap is still the same fault: skipped.
      clock.mockReturnValue(now + 10_500)
      await reject('first')
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(now + 50_000)
      await reject('first')
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(3)

      clock.mockReturnValue(now + 60_000)
      await act(async () => {
        window.dispatchEvent(new ErrorEvent('error', { message: 'script blew up', error: new Error('script blew up') }))
      })
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(4)
      // An empty error event (a resource failing to load) is not an application crash.
      await act(async () => {
        window.dispatchEvent(new ErrorEvent('error', { message: '' }))
      })
      expect(bridge.crashReportRecord).toHaveBeenCalledTimes(4)
    } finally {
      clock.mockRestore()
      off()
    }
    expect(bridge.crashReportSend).not.toHaveBeenCalled()
  })

  it('outside the desktop app there is no bridge: the card still shows the empty state and nothing throws', async () => {
    ;(window as unknown as { senti: unknown }).senti = undefined
    await renderUi(<CrashReportsSection />)
    expect(q('crash-reports-empty')).not.toBeNull()
    await toggleSending(true)
    expect(useCrashReportStore.getState().requestSend()).toBe(false)
  })
})
