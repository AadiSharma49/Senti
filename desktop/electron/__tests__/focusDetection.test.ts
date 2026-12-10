import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  detectFocus,
  describeFocus,
  isCallProcess,
  nextFocusState,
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
    expect(main).toContain('proactivePrefs.allowsProactiveAction() && focus.current().reason === null')
    expect(main).toContain("tellRenderer('senti:focus-state', state)")
    expect(main).toContain("ipcMain.on('senti:focus-state'")
    // A reminder's own notification is what the user asked for; it is never held back.
    const toast = main.indexOf('function showReminderToast')
    const body = main.slice(toast, main.indexOf('function announceReminder', toast))
    expect(body).not.toContain('proactiveAllowed')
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

  function harness(probes: (ForegroundWindow | null | Error)[]) {
    const queue = [...probes]
    const probe = vi.fn(async () => {
      const next = queue.shift()
      if (next === undefined) return null
      if (next instanceof Error) throw next
      return next
    })
    let wanted = true
    const changes: FocusState[] = []
    const monitor = focusMonitor({
      probe,
      displays: () => BOTH,
      wanted: () => wanted,
      onChange: (state) => changes.push(state),
      pollMs: 5_000,
      activePollMs: 2_000,
    })
    return { monitor, probe, changes, setWanted: (on: boolean) => { wanted = on } }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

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
