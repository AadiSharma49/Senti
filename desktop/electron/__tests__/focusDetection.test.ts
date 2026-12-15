import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  detectFocus,
  describeFocus,
  isCallProcess,
  nextFocusState,
  NO_FOCUS,
  validFocusState,
  type FocusState,
  type ForegroundWindow,
} from '../../../shared/focusTypes'
import { focusMonitor, parseForeground, probeForegroundWindow } from '../focusMonitor'

/**
 * What counts as "a bad moment to interrupt", decided from the window title,
 * class and rectangle Windows already publishes — and the watcher that keeps
 * asking while it matters and stops asking when it doesn't.
 */

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1080 }
const SECONDARY = { x: 1920, y: 0, width: 2560, height: 1440 }
const BOTH = [PRIMARY, SECONDARY]

const win = (overrides: Partial<ForegroundWindow> = {}): ForegroundWindow => ({
  title: 'Some window',
  process: 'app',
  className: 'AppClass',
  rect: { x: 120, y: 80, width: 1200, height: 800 },
  ...overrides,
})

describe('focus detection', () => {
  it('is a full-screen window when it covers a display — on any monitor', () => {
    expect(detectFocus(win({ title: 'Marvel’s Spider-Man', process: 'spiderman', rect: PRIMARY }), BOTH)).toBe('fullscreen')
    expect(detectFocus(win({ title: 'Movie — VLC', process: 'vlc', rect: SECONDARY }), BOTH)).toBe('fullscreen')
    // A borderless window with a few pixels of slack still counts.
    expect(detectFocus(win({ rect: { x: 0, y: 0, width: 1912, height: 1076 } }), BOTH)).toBe('fullscreen')
  })

  it('is not focus mode for an ordinary or maximized window', () => {
    expect(detectFocus(win(), BOTH)).toBeNull()
    // A maximized window leaves the taskbar showing: ~96% of the display.
    expect(detectFocus(win({ rect: { x: 0, y: 0, width: 1920, height: 1032 } }), BOTH)).toBeNull()
    // Large across two monitors but not covering either one.
    expect(detectFocus(win({ rect: { x: 900, y: 0, width: 2200, height: 1080 } }), BOTH)).toBeNull()
    // Overlapping several small monitors is still not full screen on any of them.
    const quadrants = [
      { x: 0, y: 0, width: 960, height: 540 }, { x: 960, y: 0, width: 960, height: 540 },
      { x: 0, y: 540, width: 960, height: 540 }, { x: 960, y: 540, width: 960, height: 540 },
    ]
    expect(detectFocus(win({ rect: PRIMARY }), quadrants)).toBe('fullscreen')
    expect(detectFocus(win({ rect: { x: 0, y: 0, width: 0, height: 1080 } }), BOTH)).toBeNull()
    expect(detectFocus(win({ rect: null }), BOTH)).toBeNull()
  })

  it('is a call for a conferencing app in front, or a meeting tab — not for chat or a video about calls', () => {
    expect(isCallProcess('Zoom')).toBe(true)
    expect(isCallProcess('MS-Teams')).toBe(true)
    expect(detectFocus(win({ title: 'Zoom', process: 'zoom' }), BOTH)).toBe('call')
    expect(detectFocus(win({ title: 'Meeting in “Design review” | Microsoft Teams', process: 'ms-teams' }), BOTH)).toBe('call')
    expect(detectFocus(win({ title: 'Zoom Meeting - Chrome', process: 'chrome' }), BOTH)).toBe('call')
    expect(detectFocus(win({ title: 'Weekly sync - Google Meet - Google Chrome', process: 'chrome' }), BOTH)).toBe('call')

    for (const proc of ['slack', 'discord', 'whatsapp', 'spotify']) expect(isCallProcess(proc)).toBe(false)
    expect(detectFocus(win({ title: 'Slack - Acme HQ', process: 'slack' }), BOTH)).toBeNull()
    expect(detectFocus(win({ title: 'Zoom fail compilation - YouTube', process: 'chrome' }), BOTH)).toBeNull()
    // A conferencing app that is merely installed or a matching word is not enough.
    expect(detectFocus(win({ title: 'zoom-helper', process: 'zoomhelper' }), BOTH)).toBeNull()
  })

  it('is a presentation for a running slide show, and that outranks the full screen it also occupies', () => {
    expect(detectFocus(win({ title: 'Q4 review.pptx - PowerPoint', process: 'powerpnt' }), BOTH)).toBeNull()
    expect(
      detectFocus(win({ title: 'Q4 review.ppt [Read Only] - PowerPoint Slide Show', process: 'powerpnt', className: 'screenClass', rect: PRIMARY }), BOTH),
    ).toBe('presentation')
    expect(detectFocus(win({ title: 'Presenter View', process: 'someapp', className: 'PPTSlideView', rect: SECONDARY }), BOTH)).toBe('presentation')
  })

  it('carries the reason and its app between probes, restarting the clock only on a change', () => {
    const first = nextFocusState({ reason: null, app: null, since: 0 }, win({ process: 'Zoom' }), BOTH, 1_000)
    expect(first).toEqual({ reason: 'call', app: 'zoom', since: 1_000 })
    expect(nextFocusState(first, win({ process: 'zoom', title: 'Breakout room' }), BOTH, 9_000)).toEqual(first)
    expect(nextFocusState(first, win({ process: 'zoom', title: 'x' }), BOTH, 9_000)).toEqual(first)
    expect(nextFocusState(first, win({ process: 'ms-teams' }), BOTH, 9_000)).toEqual({ reason: 'call', app: 'ms-teams', since: 9_000 })
    expect(nextFocusState(first, win(), BOTH, 12_000)).toEqual({ reason: null, app: null, since: 0 })
    expect(nextFocusState(first, null, BOTH, 12_000)).toEqual({ reason: null, app: null, since: 0 })
  })

  it('ignores a malformed window report rather than inventing focus mode', () => {
    expect(detectFocus(null, BOTH)).toBeNull()
    expect(detectFocus({ title: '', process: '', className: '', rect: PRIMARY } as unknown as ForegroundWindow, BOTH)).toBeNull()
  })
})

describe('state that crosses a process or IPC boundary', () => {
  it('parses the PowerShell report and drops anything unusable', () => {
    expect(
      parseForeground(
        '{"title":"Zoom Meeting","process":"Zoom","className":"ZPLevelView","rect":{"x":-8,"y":0,"width":1920,"height":1040}}',
      ),
    ).toEqual({ title: 'Zoom Meeting', process: 'Zoom', className: 'ZPLevelView', rect: { x: -8, y: 0, width: 1920, height: 1040 } })
    expect(parseForeground('null')).toBeNull()
    expect(parseForeground('')).toBeNull()
    expect(parseForeground('{bad')).toBeNull()
    expect(parseForeground('{"title":"T","process":"p","className":"c","rect":{"x":"a","y":0,"width":10,"height":10}}')?.rect).toBeNull()
  })

  it('reads only the window title, class, rectangle and process name — never screen content', () => {
    const probe = readFileSync(join(__dirname, '..', 'focusMonitor.ts'), 'utf8')
    for (const call of ['GetForegroundWindow', 'GetWindowRect', 'GetWindowText', 'GetClassName']) {
      expect(probe).toContain(call)
    }
    for (const forbidden of ['CopyFromScreen', 'BitBlt', 'PrintWindow', 'GetAsyncKeyState', 'GetKeyState', 'PrintWindow']) {
      expect(probe).not.toContain(forbidden)
    }
  })

  it('passes no main-process gate that forgets focus mode', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
    // Exactly two: inside the one combined gate, and deciding whether to look at all.
    expect(main.match(/proactivePrefs\.allowsProactiveAction\(\)/g)).toHaveLength(2)
    for (const [anchor, span] of [
      ["'senti:hud-show-proactive'", 160],
      ['function showProactiveToast', 160],
      ["'senti:system-info'", 160],
      ["'senti:active-window'", 160],
      ['opts.proactive &&', 160],
    ] as const) {
      const at = main.indexOf(anchor)
      expect(at, anchor).toBeGreaterThan(0)
      expect(main.slice(at, at + span), anchor).toContain('proactiveAllowed()')
    }
    expect(main).toContain('proactivePrefs.allowsProactiveAction() && focus.current().reason === null && !focus.current().pending')
    expect(main).toMatch(/ipcMain\.handle\('senti:set-hud-interactive'[^}]*if \(interactive === true\) \{\s*if \(proactive === true && !proactiveAllowed\(\)\) return false\s*showHud\(\)/)
    expect(main).toContain("tellRenderer('senti:focus-state', state)")
    expect(main).toContain("ipcMain.on('senti:focus-state'")
    // A reminder's own notification is what the user asked for; it is never held back.
    const toast = main.indexOf('function showReminderToast')
    const body = main.slice(toast, main.indexOf('function announceReminder', toast))
    expect(body).not.toContain('proactiveAllowed')
  })

  it('refreshes focus on both policy save paths and restarts the watcher across suspend and resume', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
    expect(main).toMatch(/function saveProactivePolicy\([^}]*proactivePrefs\.savePolicy\(policy\)\s+void focus\.refresh\(\)/)
    expect(main).toMatch(/ipcMain\.on\('senti:save-proactive-policy'[^}]*saveProactivePolicy\(policy\)/)
    expect(main).toContain('policy: { save: saveProactivePolicy }')
    expect(main).toContain("powerMonitor.on('suspend', () => focus.stop())")
    expect(main).toMatch(/powerMonitor\.on\('resume', \(\) => \{[^}]*focus\.start\(\)/)
  })

  it('accepts only a well-formed state from the bridge', () => {
    expect(validFocusState({ reason: 'call', app: 'zoom', since: 5 })).toEqual({ reason: 'call', app: 'zoom', since: 5 })
    expect(validFocusState({ reason: 'call', app: 'x'.repeat(100), since: 'soon' })).toEqual({ reason: 'call', app: 'x'.repeat(60), since: 0 })
    for (const bad of [null, undefined, 'fullscreen', {}, { reason: 'meeting' }, { reason: null, app: 'zoom' }]) {
      expect(validFocusState(bad)).toEqual({ reason: null, app: null, since: 0 })
    }
  })

  it('names the reason the way Settings and the tray show it', () => {
    expect(describeFocus({ reason: 'presentation', app: 'powerpnt', since: 1 })).toBe('Presentation (powerpnt)')
    expect(describeFocus({ reason: 'call', app: 'zoom', since: 1 })).toBe('Video call (zoom)')
    expect(describeFocus({ reason: 'fullscreen', app: null, since: 1 })).toBe('Fullscreen app')
  })

  it('the PowerShell probe resolves null with no window and rejects when Windows cannot be asked', async () => {
    type Exec = Parameters<typeof probeForegroundWindow>[1]
    const fakeRun = (reply: (cb: (err: Error | null, out: string) => void) => void) => {
      const run = vi.fn((...args: unknown[]) => reply(args[3] as (err: Error | null, out: string) => void))
      return run as unknown as Exec & { mock: { calls: unknown[][] } }
    }

    const ok = fakeRun((cb) => cb(null, '{"title":"T","process":"p","className":"c","rect":null}'))
    expect(await probeForegroundWindow(() => 'powershell.exe', ok)).toEqual({ title: 'T', process: 'p', className: 'c', rect: null })
    expect(JSON.stringify(ok.mock.calls[0][1])).toContain('-Command')

    const unused = fakeRun((cb) => cb(null, 'null'))
    expect(await probeForegroundWindow(() => null, unused)).toBeNull()
    expect(unused).not.toHaveBeenCalled()

    const failing = fakeRun((cb) => cb(new Error('spawn failed'), ''))
    await expect(probeForegroundWindow(() => 'powershell.exe', failing)).rejects.toThrow('spawn failed')

    const noWindow = fakeRun((cb) => cb(null, 'null'))
    expect(await probeForegroundWindow(() => 'powershell.exe', noWindow)).toBeNull()
  })
})

describe('the focus watcher', () => {
  const parse = parseForeground
  const pending: FocusState = { ...NO_FOCUS, pending: true }

  function observe() {
    const published: FocusState[] = []
    const changes: FocusState[] = []
    function onChange(state: FocusState) {
      const previous = published[published.length - 1] ?? pending
      published.push(state)
      // Keep readiness-only transitions separate from changes in focus.
      if (previous.reason === null && state.reason === null && previous.pending !== state.pending) return
      changes.push(state)
    }
    return { published, changes, onChange }
  }

  function harness(probes: (ForegroundWindow | null | Error)[]) {
    const queue = [...probes]
    const displays = vi.fn(() => BOTH)
    const probe = vi.fn(async (_signal: AbortSignal) => {
      const next = queue.shift()
      if (next === undefined) return null
      if (next instanceof Error) throw next
      return next
    })
    let wanted: boolean | 'quiet' = true
    const { changes, published, onChange } = observe()
    const monitor = focusMonitor({
      probe,
      displays,
      wanted: () => wanted,
      onChange,
      pollMs: 5_000,
      activePollMs: 2_000,
    })
    return { monitor, probe, displays, changes, published, setWanted: (on: boolean | 'quiet') => { wanted = on } }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

  describe('deep work', () => {
    const editor = win({ process: 'Code', title: 'main.ts' })
    const terminal = win({ process: 'WindowsTerminal' })
    const browser = win({ process: 'chrome' })
    const advance = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000)

    function watch(initial = editor, withIdle = true) {
      const probe = vi.fn(async () => initial)
      const idleSeconds = vi.fn(() => 0)
      const wanted = vi.fn((): boolean | 'quiet' => true)
      const { changes, onChange } = observe()
      const monitor = focusMonitor({
        probe,
        displays: () => BOTH,
        wanted,
        ...(withIdle ? { idleSeconds } : {}),
        onChange,
        pollMs: 1_000,
        activePollMs: 1_000,
      })
      monitor.start()
      return { monitor, probe, idleSeconds, wanted, changes }
    }

    it.each([
      editor, terminal,
      win({ process: 'conhost.exe', className: 'ConsoleWindowClass' }),
      win({ process: 'atom' }),
      win({ process: 'neovim' }),
    ])('enters after two active minutes in $process even as titles change', async (app) => {
      const h = watch(app)
      h.idleSeconds.mockReturnValue(59)
      await advance(60)
      h.probe.mockResolvedValue({ ...app, title: 'another tab' })
      await advance(59)
      expect(h.changes).toEqual([])
      await advance(1)
      const entered = { reason: 'deep-work', app: app.process.toLowerCase().replace(/\.exe$/, ''), since: Date.now() }
      expect(h.monitor.current()).toEqual(entered)
      h.probe.mockResolvedValue(app)
      await advance(20)
      expect(h.monitor.current()).toEqual(entered)
      expect(h.changes).toEqual([entered])
    })

    it('starts the two minutes over when switching work apps before entry', async () => {
      const h = watch()
      await advance(119)
      h.probe.mockResolvedValue(terminal)
      await advance(120) // 119 seconds since the first terminal sample
      expect(h.changes).toEqual([])
      await advance(1)
      expect(h.monitor.current()).toMatchObject({ reason: 'deep-work', app: 'windowsterminal' })
    })

    it('keeps deep work uninterrupted when switching from the editor to the terminal after entry', async () => {
      const h = watch(editor)
      await advance(120)
      expect(h.monitor.current().reason).toBe('deep-work')
      h.probe.mockResolvedValue(terminal)
      await advance(30)
      expect(h.monitor.current().reason).toBe('deep-work')
      expect(h.changes.map((state) => state.reason)).not.toContain(null)
    })

    it('never starts deep work in an active browser titled VS Code', async () => {
      const h = watch({ ...browser, title: 'VS Code' })
      await advance(150)
      expect(h.monitor.current().reason).toBeNull()
      expect(h.changes).toEqual([])
    })

    it('resets progress and exits active deep work on a single sample of 60 seconds idle', async () => {
      const h = watch()
      await advance(119)
      h.idleSeconds.mockReturnValueOnce(60)
      await advance(121)
      expect(h.changes).toEqual([])
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
      h.idleSeconds.mockReturnValueOnce(60)
      await advance(1)
      expect(h.monitor.current()).toEqual({ reason: null, app: null, since: 0 })
    })

    it('keeps active deep work through a rejected probe and recovery, but not 60 seconds idle during a failure', async () => {
      const h = watch()
      await advance(120)
      const entered = { ...h.monitor.current() }
      expect(entered.reason).toBe('deep-work')
      h.probe.mockRejectedValueOnce(new Error('PowerShell busy'))
      await advance(1)
      expect(h.monitor.current()).toEqual(entered)
      await advance(1)
      expect(h.monitor.current()).toEqual(entered)
      expect(h.changes).toEqual([entered])
      h.idleSeconds.mockReturnValueOnce(60)
      h.probe.mockRejectedValueOnce(new Error('PowerShell busy'))
      await advance(1)
      expect(h.monitor.current()).toEqual({ reason: null, app: null, since: 0 })
    })

    it('ends active deep work after 15 seconds of failed probes', async () => {
      const h = watch()
      await advance(120)
      const entered = { ...h.monitor.current() }
      expect(entered.reason).toBe('deep-work')
      h.probe.mockRejectedValue(new Error('PowerShell busy'))
      await advance(1) // First failed probe starts the grace period.
      await advance(14)
      expect(h.monitor.current()).toEqual(entered)
      await advance(1)
      expect(h.monitor.current()).toEqual({ reason: null, app: null, since: 0 })
    })

    it('keeps the original since through a brief switch but leaves after 15 seconds outside work apps', async () => {
      const h = watch()
      await advance(120)
      const entered = { ...h.monitor.current() }
      expect(entered.reason).toBe('deep-work')
      h.probe.mockResolvedValue(browser)
      await advance(10)
      h.probe.mockResolvedValue(editor)
      await advance(1)
      expect(h.monitor.current()).toEqual(entered)
      h.probe.mockResolvedValue(browser)
      await advance(14)
      expect(h.changes).toEqual([entered])
      await advance(2)
      expect(h.monitor.current().reason).toBeNull()
    })

    it.each([
      { reason: 'fullscreen', foreground: { ...editor, rect: PRIMARY } },
      { reason: 'call', foreground: win({ process: 'zoom' }) },
    ])('gives $reason immediate priority over deep work', async ({ reason, foreground }) => {
      const h = watch()
      await advance(120)
      expect(h.monitor.current().reason).toBe('deep-work')
      h.probe.mockResolvedValue(foreground)
      await advance(1)
      expect(h.monitor.current().reason).toBe(reason)
    })

    it('restores deep work on returning to Code after a short Zoom call and one failed probe', async () => {
      const h = watch()
      await advance(120)
      expect(h.monitor.current().reason).toBe('deep-work')
      h.probe.mockResolvedValueOnce(win({ process: 'Zoom' })).mockRejectedValueOnce(new Error('PowerShell busy'))
      await advance(1)
      expect(h.monitor.current().reason).toBe('call')
      await advance(1)
      expect(h.monitor.current().reason).toBe('call')
      await advance(1)
      expect(h.monitor.current()).toMatchObject({ reason: 'deep-work', app: 'code' })
      expect(h.changes.map((state) => state.reason)).toEqual(['deep-work', 'call', 'deep-work'])
    })

    it('does not infer activity without an idle callback', async () => {
      const h = watch(editor, false)
      await advance(125)
      expect(h.changes).toEqual([])
      h.probe.mockResolvedValue(win({ process: 'zoom' }))
      await advance(1)
      expect(h.monitor.current().reason).toBe('call')
    })

    it.each([119, 120])('discards progress or active focus after sleep at %i seconds', async (seconds) => {
      const h = watch()
      await advance(seconds)
      expect(h.monitor.current().reason).toBe(seconds === 120 ? 'deep-work' : null)
      vi.setSystemTime(Date.now() + 15_000) // No polls during sleep; next sample is 16 seconds later.
      await advance(1)
      expect(h.monitor.current().reason).toBeNull()
      await advance(119)
      expect(h.monitor.current().reason).toBeNull()
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
    })

    it('holds established deep work without sampling for an hour of quiet and revalidates on exit', async () => {
      const h = watch()
      await advance(120)
      const entered = { ...h.monitor.current() }
      expect(entered.reason).toBe('deep-work')
      h.wanted.mockReturnValue('quiet')
      h.probe.mockClear()
      h.idleSeconds.mockClear()
      await advance(3_600)
      expect(h.probe).not.toHaveBeenCalled()
      expect(h.idleSeconds).not.toHaveBeenCalled()
      expect(h.monitor.current()).toEqual(entered)

      h.wanted.mockReturnValue(true)
      await advance(1)
      expect(h.probe).toHaveBeenCalledTimes(1)
      expect(h.idleSeconds).toHaveBeenCalledTimes(1)
      expect(h.monitor.current()).toEqual(entered)
      expect(h.changes).toEqual([entered])

      h.wanted.mockReturnValue('quiet')
      await advance(1)
      h.idleSeconds.mockReturnValue(60)
      h.wanted.mockReturnValue(true)
      await advance(1)
      expect(h.monitor.current()).toEqual(NO_FOCUS)
    })

    it('does not count an hour of quiet against a one-second switch to Chrome during deep work', async () => {
      const h = watch(editor)
      await advance(120)
      const entered = { ...h.monitor.current() }
      expect(entered.reason).toBe('deep-work')
      h.probe.mockResolvedValueOnce(browser)
      await advance(1)
      expect(h.monitor.current()).toEqual(entered)

      h.wanted.mockReturnValue('quiet')
      h.probe.mockClear()
      await advance(3_600)
      expect(h.probe).not.toHaveBeenCalled()
      h.wanted.mockReturnValue(true)
      await advance(1) // Back in Code.
      expect(h.probe).toHaveBeenCalledTimes(1)
      expect(h.monitor.current()).toEqual(entered)
      expect(h.changes).toEqual([entered])
    })

    it('discards partial progress even across a single quiet tick', async () => {
      const h = watch()
      await advance(119)
      h.wanted.mockReturnValue('quiet')
      await advance(1)
      expect(h.monitor.current()).toEqual(pending)
      h.wanted.mockReturnValue(true)
      await advance(120) // 119 seconds since the first sample after quiet hours
      expect(h.changes).toEqual([])
      expect(h.monitor.current()).toEqual(NO_FOCUS)
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
    })

    it('resets progress when refreshed while unwanted even if re-enabled before the next tick', async () => {
      const h = watch()
      await advance(119)
      h.wanted.mockReturnValue(false)
      void h.monitor.refresh()
      h.wanted.mockReturnValue(true)
      await advance(120) // 119 seconds since the first re-enabled sample
      expect(h.changes).toEqual([])
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
    })

    it('resets progress on stop and restart even after a short suspend', async () => {
      const h = watch()
      await advance(119)
      h.monitor.stop()
      await advance(2)
      h.monitor.start()
      await advance(119)
      expect(h.changes).toEqual([])
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
    })

    it('skips both probes and resets progress even when unwanted for just one tick', async () => {
      const h = watch()
      await advance(119)
      h.wanted.mockReturnValue(false)
      h.probe.mockClear()
      h.idleSeconds.mockClear()
      await advance(1)
      expect(h.probe).not.toHaveBeenCalled()
      expect(h.idleSeconds).not.toHaveBeenCalled()
      h.wanted.mockReturnValue(true)
      await advance(120)
      expect(h.changes).toEqual([])
      await advance(1)
      expect(h.monitor.current().reason).toBe('deep-work')
    })
  })

  it('publishes readiness even without a focus reason at startup and after each pause', async () => {
    const h = harness([win(), win(), win(), win()])
    expect(h.monitor.current()).toEqual(pending)
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.published).toEqual([NO_FOCUS])
    for (const policy of [false, 'quiet'] as const) {
      h.setWanted(policy)
      expect(await h.monitor.refresh()).toEqual(pending)
      h.setWanted(true)
      expect(await h.monitor.refresh()).toEqual(NO_FOCUS)
    }
    h.monitor.stop()
    expect(h.monitor.current()).toEqual(pending)
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.published).toEqual([NO_FOCUS, pending, NO_FOCUS, pending, NO_FOCUS, pending, NO_FOCUS])
  })

  it.each(['probe', 'displays'])('stays pending when %s fails at startup and retries into Zoom', async (failure) => {
    const zoom = win({ process: 'Zoom' })
    const h = harness([failure === 'probe' ? new Error('PowerShell busy') : zoom, zoom])
    if (failure === 'displays') {
      h.displays.mockImplementationOnce(() => { throw new Error('Displays unavailable') })
    }
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.monitor.current()).toEqual(pending)
    expect(h.published).toEqual([])

    await vi.advanceTimersToNextTimerAsync()
    expect(h.probe).toHaveBeenCalledTimes(2)
    const call = { reason: 'call', app: 'zoom', since: Date.now() }
    expect(h.monitor.current()).toEqual(call)
    expect(h.published).toEqual([call])
  })

  it('falls back to clear only on the third consecutive startup failure', async () => {
    const h = harness([new Error('busy'), new Error('busy'), new Error('busy')])
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.monitor.current()).toEqual(pending)
    await vi.advanceTimersToNextTimerAsync()
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.monitor.current()).toEqual(pending)
    expect(h.published).toEqual([])
    await vi.advanceTimersToNextTimerAsync()
    expect(h.probe).toHaveBeenCalledTimes(3)
    expect(h.monitor.current()).toEqual(NO_FOCUS)
    expect(h.published).toEqual([NO_FOCUS])
  })

  it('aborts the pending probe on opt-out', async () => {
    const h = harness([])
    h.probe.mockImplementationOnce((signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    const [signal] = h.probe.mock.calls[0]
    expect(signal.aborted).toBe(false)
    h.setWanted(false)
    await h.monitor.refresh()
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.monitor.current()).toEqual(pending)
    expect(h.published).toEqual([])
  })

  it.each(['opt-out/in', 'stop/restart'])('waits for but discards a probe spanning %s', async (pause) => {
    const h = harness([win()])
    let finish!: (value: ForegroundWindow) => void
    h.probe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
    if (pause === 'opt-out/in') {
      h.setWanted(false)
      await h.monitor.refresh()
      h.setWanted(true)
      void h.monitor.refresh()
    } else {
      h.monitor.stop()
      h.monitor.start()
    }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.monitor.current()).toEqual(pending)
    finish(win({ process: 'Zoom' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.published).toEqual([NO_FOCUS])
    expect(h.monitor.current()).toEqual(NO_FOCUS)
  })

  it('does nothing until started, then reports focus mode starting and ending', async () => {
    const h = harness([
      win(),
      win({ title: 'Zoom Meeting', process: 'zoom' }),
      win({ title: 'Zoom Meeting', process: 'zoom' }),
      win(),
    ])
    expect(h.probe).not.toHaveBeenCalled()
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.monitor.current()).toEqual({ reason: null, app: null, since: 0 })
    expect(h.changes).toEqual([])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.changes).toEqual([{ reason: 'call', app: 'zoom', since: 5_000 }])
    expect(h.monitor.current().reason).toBe('call')

    // While in focus mode it looks more often, and an unchanged answer is not a change.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.probe).toHaveBeenCalledTimes(3)
    expect(h.changes).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.changes).toEqual([
      { reason: 'call', app: 'zoom', since: 5_000 },
      { reason: null, app: null, since: 0 },
    ])
    h.monitor.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.probe).toHaveBeenCalledTimes(4)
  })

  it('surveys the foreground and holds a full-screen app, a call and a presentation in turn', async () => {
    const h = harness([
      parse('{"title":"Portal","process":"portal2","className":"SDLApp","rect":{"x":1920,"y":0,"width":2560,"height":1440}}'),
      parse('{"title":"Weekly sync","process":"ms-teams","className":"Chrome_WebView","rect":{"x":200,"y":100,"width":1400,"height":900}}'),
      parse('{"title":"Deck.pptx","process":"powerpnt","className":"screenClass","rect":{"x":0,"y":0,"width":1920,"height":1080}}'),
      parse('null'),
    ])
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.changes.map((c) => [c.reason, c.app])).toEqual([
      ['fullscreen', 'portal2'],
      ['call', 'ms-teams'],
      ['presentation', 'powerpnt'],
      [null, null],
    ])
  })

  it('keeps its last answer when Windows cannot be asked, instead of ending focus mode by accident', async () => {
    const h = harness([win({ process: 'zoom' }), new Error('PowerShell busy'), win()])
    h.monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.monitor.current().reason).toBe('call')
    expect(h.changes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.monitor.current().reason).toBeNull()
  })

  it('looks only while a pause could matter, keeping its last answer in between', async () => {
    const h = harness([win({ process: 'zoom' }), win(), win()])
    h.monitor.start()
    h.setWanted(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.probe).not.toHaveBeenCalled()

    // Proactive assistance is switched on: the next tick asks Windows.
    h.setWanted(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.monitor.current().reason).toBe('call')

    // Switched off mid-call: nothing looks, and the stale answer stays conservative.
    h.setWanted(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.monitor.current().reason).toBe('call')

    h.setWanted(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.monitor.current().reason).toBeNull()
  })

  it('reports a later change of app as a change, and never overlaps two probes', async () => {
    let finish!: (value: ForegroundWindow | null) => void
    const probe = vi.fn<() => Promise<ForegroundWindow | null>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValue(win({ title: 'Zoom Meeting', process: 'zoom' }))
    const changes: FocusState[] = []
    const monitor = focusMonitor({ probe, displays: () => BOTH, wanted: () => true, onChange: (s) => changes.push(s) })
    monitor.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(probe).toHaveBeenCalledTimes(1) // the first probe is still pending; no second one starts
    finish(win({ process: 'powerpnt', className: 'screenClass', rect: PRIMARY }))
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.current()).toEqual({ reason: 'presentation', app: 'powerpnt', since: expect.any(Number) })
    expect(changes).toHaveLength(1)
    monitor.stop()
  })
})
