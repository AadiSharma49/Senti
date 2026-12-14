import type { execFile } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { createWindowCloseController, WINDOW_CLOSE_PS, WINDOW_CLOSE_TTL_MS } from '../windowClose'

const original = {
  hwnd: '9007199254740993', pid: 32, thread: 51, started: '638722234560000000',
  className: 'Chrome_WidgetWin_1', title: 'First window — résumé', process: 'chrome',
}
const otherWindow = { ...original, hwnd: '9007199254740994', title: 'Second window' }

function setup() {
  let foreground = original
  let closeResponse = 'requested'
  let time = 0
  const calls = vi.fn<(env: NodeJS.ProcessEnv) => string>(env =>
    env.SENTI_WINDOW_CLOSE_MODE === 'capture' ? JSON.stringify(foreground) : closeResponse,
  )
  const run = vi.fn((_file, _args, opts, cb) => cb(null, calls(opts.env)))
  const controller = createWindowCloseController({
    powershellPath: () => 'powershell.exe', ownPid: 99, protectedProcesses: new Set(['lsass']),
    run: run as unknown as typeof execFile, now: () => time,
  })
  return {
    ...controller, run, calls, owner: {},
    focus: (window: typeof original) => { foreground = window },
    answerClose: (value: string) => { closeResponse = value },
    advance: (ms: number) => { time += ms },
  }
}

describe('close-current window capabilities', () => {
  it('labels and acts on the same pre-prompt window even when another window takes focus', async () => {
    const { prepare, close, focus, calls, owner, run } = setup()
    const prepared = await prepare(owner)
    expect(prepared).toEqual({ token: expect.any(String), label: 'First window — résumé (chrome)' })
    expect(calls).toHaveBeenCalledTimes(1)
    expect(calls.mock.calls[0][0].SENTI_WINDOW_CLOSE_MODE).toBe('capture')

    // HUD approval or the user can change focus, including to a window owned by the exact same process.
    focus(otherWindow)
    await expect(close(owner, prepared!.token)).resolves.toEqual({ ok: true, label: prepared!.label })
    expect(calls).toHaveBeenCalledTimes(2)
    expect(calls.mock.calls[1][0].SENTI_WINDOW_CLOSE_MODE).toBe('close')
    expect(JSON.parse(calls.mock.calls[1][0].SENTI_WINDOW_CLOSE_ID!)).toEqual(original)
    expect(run.mock.calls[1][1]).toEqual(['-NoProfile', '-NonInteractive', '-Command', WINDOW_CLOSE_PS])
  })

  it('rejects missing, forged, expired, replayed and wrong-owner tokens without a native close', async () => {
    const { prepare, close, calls, owner, advance } = setup()
    const approved = (await prepare(owner))!
    for (const supplied of [undefined, original, 'invented']) {
      expect(await close(owner, supplied)).toMatchObject({ ok: false, error: 'denied' })
    }
    expect(await close({}, approved.token)).toMatchObject({ ok: false, error: 'denied' })
    expect(calls).toHaveBeenCalledTimes(1)
    expect(await close(owner, approved.token)).toMatchObject({ ok: true })
    expect(await close(owner, approved.token)).toMatchObject({ ok: false, error: 'denied' })
    const another = (await prepare(owner))!
    advance(WINDOW_CLOSE_TTL_MS)
    expect(await close(owner, another.token)).toMatchObject({ ok: false, error: 'stale' })
    expect(calls).toHaveBeenCalledTimes(3)
  })

  it('keeps concurrent captures independent and consumes a stale target without retrying another window', async () => {
    const { prepare, close, calls, owner, focus, answerClose } = setup()
    const first = (await prepare(owner))!
    focus(otherWindow)
    const second = (await prepare(owner))!
    answerClose('stale')
    expect(await close(owner, first.token)).toMatchObject({ ok: false, error: 'stale', label: first.label })
    expect(await close(owner, first.token)).toMatchObject({ ok: false, error: 'denied' })
    answerClose('requested')
    expect(await close(owner, second.token)).toMatchObject({ ok: true, label: second.label })
    expect(calls.mock.calls.map(([env]) => env.SENTI_WINDOW_CLOSE_MODE)).toEqual(['capture', 'capture', 'close', 'close'])
    expect(JSON.parse(calls.mock.calls[2][0].SENTI_WINDOW_CLOSE_ID!)).toEqual(original)
    expect(JSON.parse(calls.mock.calls[3][0].SENTI_WINDOW_CLOSE_ID!)).toEqual(otherWindow)
  })

  it('does not prepare its own HUD, a protected process or an incomplete identity', async () => {
    const { prepare, owner, focus } = setup()
    for (const identity of [
      { ...original, pid: 99 }, { ...original, process: 'LSASS.exe' }, { ...original, hwnd: '0' },
      { ...original, thread: 0 }, { ...original, started: '' }, { ...original, title: '' },
    ]) {
      focus(identity)
      expect(await prepare(owner)).toBeNull()
    }
  })

  it('fails closed when Windows does not confirm that the close message was queued', async () => {
    const { prepare, close, owner, answerClose } = setup()
    for (const output of ['failed', '', 'unexpected']) {
      const target = (await prepare(owner))!
      answerClose(output)
      expect(await close(owner, target.token)).toMatchObject({ ok: false, error: 'failed' })
    }
  })

  it('re-reads ownership and identity at the native HWND, with no foreground or force-kill fallback', () => {
    const start = WINDOW_CLOSE_PS.indexOf('public static string Close(')
    expect(start).toBeGreaterThan(0)
    const nativeClose = WINDOW_CLOSE_PS.slice(start, WINDOW_CLOSE_PS.indexOf("'@", start))
    expect(nativeClose).toContain('Identity actual = Read(h)')
    for (const field of ['pid', 'thread', 'started', 'className', 'title', 'process']) {
      expect(nativeClose.indexOf(`actual.${field} != ${field}`)).toBeGreaterThanOrEqual(0)
      expect(nativeClose.indexOf(`actual.${field} != ${field}`)).toBeLessThan(nativeClose.indexOf('PostMessage(h, 0x0010'))
    }
    expect(nativeClose).not.toContain('GetForegroundWindow')
    expect(WINDOW_CLOSE_PS).not.toMatch(/taskkill|Stop-Process|TerminateProcess|\.Kill\(/i)
  })
})
