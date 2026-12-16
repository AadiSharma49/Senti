import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { macroStepsHash, type Macro, type MacroStep } from '../../shared/macroTypes'
import {
  createMacroRunner,
  isMacroCancelPhrase,
  macroApprovalReason,
  runMacroStep,
  type MacroRunnerDeps,
} from '../src/services/macros'
import { runActionWithStatus, typeTextWithRetry } from '../src/services/actions'
import { setActionConfirmer, type ActionConfirmationRequest } from '../src/state/actionConfirmStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useActionLogStore } from '../src/state/actionLogStore'

/**
 * The macro runner from trigger to "which step stopped it".
 *
 * The runner is given its surroundings as callbacks, so order, cancellation,
 * the approval gates and failure reporting are tested without a desktop. The
 * gates use the REAL consent layer and confirmation store; only the step
 * executor and the clock are stand-ins.
 */

const OPEN: MacroStep = { type: 'open_app', app: 'Chrome' }
const WAIT: MacroStep = { type: 'wait', ms: 100 }
const SHOT: MacroStep = { type: 'take_screenshot' }
const TYPE: MacroStep = { type: 'type_text', text: 'hello world' }
const CLEAN: MacroStep = { type: 'run_command', action: 'clean_temp', args: {} }

function macro(steps: MacroStep[], over: Partial<Macro> = {}): Macro {
  return { id: 'm1', name: 'Morning setup', steps, createdAt: 0, approvedStepsHash: null, runCount: 0, lastRun: null, ...over }
}

/** Resolves when `fn` has been called; for "cancel once the run is inside step N". */
function called(fn: ReturnType<typeof vi.fn>): Promise<void> {
  return new Promise((resolve) => {
    const original = fn.getMockImplementation()
    fn.mockImplementation((...args: unknown[]) => {
      resolve()
      return original?.(...args)
    })
  })
}

function deps(over: Partial<MacroRunnerDeps> = {}) {
  const base: MacroRunnerDeps = {
    runStep: vi.fn(async () => ({ status: 'executed', text: null })),
    // The real gate: permission check + confirmation store.
    authorize: over.authorize ?? (async () => null),
    approve: vi.fn(async () => undefined),
    recordRun: vi.fn(async () => undefined),
    report: vi.fn(),
    sleep: vi.fn((ms, signal) => new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false)
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(true) }, ms)
      const cancel = () => { clearTimeout(timer); resolve(false) }
      signal.addEventListener('abort', cancel, { once: true })
    })),
    ...over,
  }
  return base
}

/** Capture confirmation requests and answer them from the test. */
function confirmer() {
  const requests: ActionConfirmationRequest[] = []
  const approve = vi.fn(async (req: ActionConfirmationRequest) => { requests.push(req); return true })
  setActionConfirmer(approve)
  return { requests, approve }
}

const realAuthorize = async (m: Macro, reason: 'first-run' | 'changed' | 'sensitive' | null, signal: AbortSignal) => {
  const { authorizeMacroRun } = await import('../src/services/macros')
  return authorizeMacroRun(m, reason, signal)
}

beforeEach(() => {
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS }, confirmActions: false })
  useActionLogStore.setState({ entries: [] })
  vi.stubGlobal('window', { senti: {}, setTimeout, clearTimeout })
})
afterEach(() => {
  setActionConfirmer(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('macro runner — order and completion', () => {
  it('runs every step in order and reports completion', async () => {
    const order: string[] = []
    const d = deps({
      runStep: vi.fn(async (step) => { order.push(step.type); return { status: 'executed', text: null } }),
      sleep: vi.fn(async (ms) => { order.push(`wait:${ms}`); return true }),
    })
    const runner = createMacroRunner(d)
    const result = await runner.run(macro([OPEN, WAIT, SHOT, TYPE]))

    expect(order).toEqual(['open_app', 'wait:100', 'take_screenshot', 'type_text'])
    expect(result).toEqual({ status: 'completed', stepIndex: 4, text: 'Done — "Morning setup" finished all 4 steps.' })
    expect(d.recordRun).toHaveBeenCalledWith('m1', { status: 'completed', stepIndex: 4 })
    expect(d.report.mock.calls.map(c => c[0]?.stepIndex)).toEqual([0, 1, 2, 3, undefined])
    expect(runner.running).toBe(false)
  })

  it('refuses a second run while one is in progress', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const d = deps({ runStep: vi.fn(async () => { await gate; return { status: 'executed', text: null } }) })
    const runner = createMacroRunner(d)
    const first = runner.run(macro([OPEN]))
    expect(runner.running).toBe(true)
    const second = await runner.run(macro([SHOT]))
    expect(second.status).toBe('denied')
    expect(second.text).toMatch(/already running/)
    release()
    expect((await first).status).toBe('completed')
  })
})

describe('macro runner — approval gates', () => {
  it('asks before the first run of a new macro, and binds approval to the steps', async () => {
    const { requests } = confirmer()
    const d = deps({ authorize: realAuthorize })
    const result = await createMacroRunner(d).run(macro([OPEN, SHOT]))

    expect(result.status).toBe('completed')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ action: 'run_macro', source: 'macro', label: 'Run macro', target: 'Morning setup' })
    expect(requests[0].summary).toContain('First run of this macro.')
    expect(requests[0].summary).toContain('Open Chrome')
    expect(d.approve).toHaveBeenCalledWith('m1', macroStepsHash([OPEN, SHOT]))
    expect(d.recordRun).toHaveBeenCalledWith('m1', { status: 'completed', stepIndex: 2 })
  })

  it('runs nothing when the first-run prompt is denied', async () => {
    setActionConfirmer(async () => false)
    const d = deps({ authorize: realAuthorize })
    const result = await createMacroRunner(d).run(macro([OPEN]))

    expect(result).toMatchObject({ status: 'denied', stepIndex: 0 })
    expect(result.text).toContain('"Morning setup" did not run.')
    expect(d.runStep).not.toHaveBeenCalled()
    expect(d.approve).not.toHaveBeenCalled()
    expect(d.recordRun).toHaveBeenCalledWith('m1', { status: 'denied', stepIndex: 0 })
  })

  it('does not ask again for an unchanged macro with nothing sensitive in it', async () => {
    const { requests } = confirmer()
    const approved = macro([OPEN, SHOT], { approvedStepsHash: macroStepsHash([OPEN, SHOT]) })
    const d = deps({ authorize: realAuthorize })
    const result = await createMacroRunner(d).run(approved)

    expect(result.status).toBe('completed')
    expect(requests).toHaveLength(0)
    expect(d.approve).not.toHaveBeenCalled()
  })

  it('asks before every run that contains a sensitive step, even after approval', async () => {
    const { requests } = confirmer()
    const steps = [OPEN, CLEAN]
    const approved = macro(steps, { approvedStepsHash: macroStepsHash(steps) })
    const d = deps({ authorize: realAuthorize })
    const runner = createMacroRunner(d)

    expect((await runner.run(approved)).status).toBe('completed')
    expect((await runner.run(approved)).status).toBe('completed')
    expect(requests).toHaveLength(2)
    expect(requests[0].summary).toContain('includes a step that always asks first')
    expect(requests[0].summary).toContain('Clean temp files')
    // Typed text is described by length only, never by content.
    const typing = macro([TYPE], { approvedStepsHash: macroStepsHash([TYPE]) })
    const seen = confirmer()
    await runner.run(typing)
    expect(seen.requests[0].summary).toContain('Type 11 characters')
    expect(seen.requests[0].summary).not.toContain('hello world')
  })

  it('asks again when the steps were edited or reordered after approval', async () => {
    const { requests } = confirmer()
    const edited = macro([SHOT, OPEN], { approvedStepsHash: macroStepsHash([OPEN, SHOT]) })
    expect(macroApprovalReason(edited)).toBe('changed')
    const d = deps({ authorize: realAuthorize })
    await createMacroRunner(d).run(edited)
    expect(requests).toHaveLength(1)
    expect(requests[0].summary).toContain('Its steps changed since you last approved it.')
    // A different text of the same length is still a different macro.
    expect(macroStepsHash([TYPE])).not.toBe(macroStepsHash([{ type: 'type_text', text: 'hello there' }]))
  })

  it('with "Ask before running desktop actions" on, every step is confirmed on its own as well', async () => {
    useSettingsStore.setState({ confirmActions: true })
    const { requests } = confirmer()
    const steps = [OPEN, WAIT, SHOT]
    const approved = macro(steps, { approvedStepsHash: macroStepsHash(steps) })
    // The real step executor against a stubbed bridge, so each step passes the real gate too.
    vi.stubGlobal('window', { senti: {
      openApp: async () => ({ ok: true, label: 'Chrome' }),
      screenshotSave: async () => ({ ok: true, path: 'C:\\pic.png' }),
    } })
    const d = deps({ authorize: realAuthorize, runStep: runMacroStep })
    const result = await createMacroRunner(d).run(approved)

    expect(result.status).toBe('completed')
    expect(requests.map(r => r.action)).toEqual(['run_macro', 'open_app', 'take_screenshot'])
    expect(requests[1].source).toBe('macro')
  })

  it('a step whose permission is off stops the macro as "denied", with the refusal', async () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: false } })
    const { requests } = confirmer()
    const steps = [OPEN, SHOT]
    vi.stubGlobal('window', { senti: {
      openApp: async () => ({ ok: true, label: 'Chrome' }),
      screenshotSave: vi.fn(async () => ({ ok: true })),
    } })
    const d = deps({ authorize: realAuthorize, runStep: runMacroStep })
    const result = await createMacroRunner(d).run(macro(steps, { approvedStepsHash: macroStepsHash(steps) }))

    expect(result.status).toBe('denied')
    expect(result.stepIndex).toBe(1)
    expect(result.text).toContain('step 2 of 2 (Take a screenshot)')
    expect(result.text).toContain("I'm not allowed to take screenshots")
    expect(requests).toHaveLength(0)
    // Refused before the bridge: nothing was captured.
    expect((window.senti as unknown as { screenshotSave: ReturnType<typeof vi.fn> }).screenshotSave).not.toHaveBeenCalled()
  })
})

describe('macro runner — stopping', () => {
  it('cancels cleanly in the middle of a wait: nothing after it runs', async () => {
    const d = deps()
    const runner = createMacroRunner(d)
    const running = runner.run(macro([OPEN, { type: 'wait', ms: 60_000 }, TYPE]))
    await called(d.sleep as ReturnType<typeof vi.fn>)
    expect(runner.cancel()).toBe(true)
    const result = await running

    expect(result).toMatchObject({ status: 'cancelled', stepIndex: 1 })
    expect(result.text).toBe('Stopped "Morning setup" at step 2 of 3 (Wait 60 seconds). Nothing after it was run.')
    expect((d.runStep as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].type)).toEqual(['open_app'])
    expect(d.recordRun).toHaveBeenCalledWith('m1', { status: 'cancelled', stepIndex: 1 })
    expect(runner.cancel()).toBe(false)
    expect(runner.running).toBe(false)
  })

  it('a cancelled step is reported as cancelled, not failed', async () => {
    const d = deps({ runStep: vi.fn(async (_step, signal) => {
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
      return { status: 'rejected', text: 'The macro was stopped before this step could run.' }
    }) })
    const runner = createMacroRunner(d)
    const running = runner.run(macro([OPEN, SHOT]))
    await called(d.runStep as ReturnType<typeof vi.fn>)
    runner.cancel()
    expect(await running).toMatchObject({ status: 'cancelled', stepIndex: 0 })
  })

  it('ends when the turn that started it is aborted', async () => {
    const d = deps()
    const turn = new AbortController()
    const running = createMacroRunner(d).run(macro([{ type: 'wait', ms: 60_000 }]), turn.signal)
    await called(d.sleep as ReturnType<typeof vi.fn>)
    turn.abort()
    expect(await running).toMatchObject({ status: 'cancelled', stepIndex: 0 })
  })
})

describe('macro runner — a failing step', () => {
  it('stops at the failed step, names it, and runs nothing after it', async () => {
    const d = deps({ runStep: vi.fn(async (step) => step.type === 'open_app'
      ? { status: 'failed' as const, text: "I couldn't open Chrome." }
      : { status: 'executed' as const, text: null }) })
    const steps = [OPEN, SHOT, TYPE]
    const result = await createMacroRunner(d).run(macro(steps, { approvedStepsHash: macroStepsHash(steps) }))

    expect(result).toMatchObject({ status: 'failed', stepIndex: 0 })
    expect(result.text).toBe('"Morning setup" stopped at step 1 of 3 (Open Chrome). I couldn\'t open Chrome.')
    expect((d.runStep as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].type)).toEqual(['open_app'])
    expect(d.recordRun).toHaveBeenCalledWith('m1', { status: 'failed', stepIndex: 0 })
    expect(d.report).toHaveBeenLastCalledWith(null)
  })

  it('reports the Nth step when an earlier one succeeded', async () => {
    const d = deps({ runStep: vi.fn(async (step) => step.type === 'take_screenshot'
      ? { status: 'failed' as const, text: "Hmm — I couldn't grab your screen just now." }
      : { status: 'executed' as const, text: null }) })
    const result = await createMacroRunner(d).run(macro([OPEN, SHOT, TYPE]))
    expect(result.stepIndex).toBe(1)
    expect(result.text).toContain('step 2 of 3 (Take a screenshot)')
    expect(result.text).toContain("couldn't grab your screen")
  })

  it('never dispatches a run_command step that is not on the shared allowlist', async () => {
    const rogue = { type: 'run_command', action: 'rm_rf_everything', args: { path: 'C:/' } } as unknown as MacroStep
    const outcome = await runMacroStep(rogue as Exclude<MacroStep, { type: 'wait' }>, new AbortController().signal, () => {})
    expect(outcome.status).toBe('rejected')
    expect(outcome.text).toMatch(/not an allowed command/)
  })
})

describe('typing text', () => {
  it('retries while Sentinel’s own window is in front, then types; the log never holds the text', async () => {
    vi.useFakeTimers()
    const typeText = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'own-window' })
      .mockResolvedValueOnce({ ok: false, error: 'own-window' })
      .mockResolvedValueOnce({ ok: true })
    const waits: number[] = []
    vi.stubGlobal('window', { senti: { typeText } })
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, typeText: true } })

    const pending = runActionWithStatus({ name: 'type_text', args: { text: 'hunter2' } }, 'macro', undefined, { onTypeTextWait: (n) => waits.push(n) })
    await vi.advanceTimersByTimeAsync(1500)
    const outcome = await pending

    expect(outcome).toEqual({ status: 'executed', text: 'Typed 7 characters.' })
    expect(typeText).toHaveBeenCalledTimes(3)
    expect(typeText).toHaveBeenCalledWith('hunter2')
    expect(waits).toEqual([1, 2])
    const entry = useActionLogStore.getState().entries[0]
    expect(entry).toMatchObject({ action: 'type_text', source: 'macro', status: 'executed', target: '', label: 'Type text' })
    expect(JSON.stringify(useActionLogStore.getState().entries)).not.toContain('hunter2')
  })

  it('gives up after a while without typing anything', async () => {
    const send = vi.fn(async () => ({ ok: false as const, error: 'own-window' as const }))
    const sleep = vi.fn(async () => {})
    const result = await typeTextWithRetry(send, undefined, { attempts: 3, delayMs: 1, sleep })
    expect(result).toEqual({ ok: false, error: 'own-window' })
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('checks for cancellation before every write', async () => {
    const controller = new AbortController()
    const send = vi.fn(async () => ({ ok: false as const, error: 'own-window' as const }))
    const sleep = vi.fn(async () => { controller.abort() })
    const result = await typeTextWithRetry(send, controller.signal, { attempts: 5, delayMs: 1, sleep })
    expect(result).toEqual({ ok: false, error: 'cancelled' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('is refused while its permission is off, before anything reaches the keyboard', async () => {
    const typeText = vi.fn()
    vi.stubGlobal('window', { senti: { typeText } })
    const outcome = await runActionWithStatus({ name: 'type_text', args: { text: 'x' } }, 'macro')
    expect(outcome.status).toBe('rejected')
    expect(outcome.text).toContain("I'm not allowed to type text into other windows")
    expect(typeText).not.toHaveBeenCalled()
  })
})

describe('the wired store', () => {
  it('runs through the real gate, records approval and the result with main, and logs the run', async () => {
    const bridge = {
      openApp: vi.fn(async () => ({ ok: true, label: 'Chrome' })),
      screenshotSave: vi.fn(async () => ({ ok: true, path: 'C:\\pic.png' })),
      macroApprove: vi.fn(async () => null),
      macroRecordRun: vi.fn(async () => null),
      macroList: vi.fn(async () => []),
    }
    vi.stubGlobal('window', { senti: bridge })
    const { useMacroStore } = await import('../src/state/macroStore')
    const { requests } = confirmer()

    const result = await useMacroStore.getState().run(macro([OPEN, SHOT]))

    expect(result.status).toBe('completed')
    expect(requests.map(r => r.action)).toEqual(['run_macro'])
    expect(bridge.macroApprove).toHaveBeenCalledWith('m1', macroStepsHash([OPEN, SHOT]))
    expect(bridge.macroRecordRun).toHaveBeenCalledWith('m1', { status: 'completed', stepIndex: 2 })
    expect(useMacroStore.getState()).toMatchObject({ running: null, lastRun: { macroId: 'm1', name: 'Morning setup', status: 'completed' } })
    const entries = useActionLogStore.getState().entries.map(e => [e.action, e.source, e.status])
    expect(entries).toEqual([['run_macro', 'macro', 'executed'], ['take_screenshot', 'macro', 'executed'], ['open_app', 'macro', 'executed']])
  })

  it('cancels the running macro from the store, as the Stop button and the wake word path do', async () => {
    vi.stubGlobal('window', { senti: {
      openApp: vi.fn(async () => ({ ok: true, label: 'Chrome' })),
      macroApprove: vi.fn(async () => null),
      macroRecordRun: vi.fn(async () => null),
    } })
    const { useMacroStore } = await import('../src/state/macroStore')
    const steps = [OPEN, { type: 'wait', ms: 60_000 }]
    const running = useMacroStore.getState().run(macro(steps, { approvedStepsHash: macroStepsHash(steps) }))
    await new Promise((r) => setTimeout(r, 10))
    expect(useMacroStore.getState().running?.stepLabel).toBe('Wait 60 seconds')
    expect(useMacroStore.getState().cancel()).toBe(true)
    expect(await running).toMatchObject({ status: 'cancelled', stepIndex: 1 })
    expect(useMacroStore.getState().running).toBeNull()
  })
})

describe('stop phrases', () => {
  it.each(['stop', 'Cancel!', 'stop the macro', 'never mind', 'hey senti stop', 'OK Senti, cancel it'])('cancels on %j', (phrase) => {
    expect(isMacroCancelPhrase(phrase)).toBe(true)
  })
  it.each(['stop at the shop', 'can you stop the music', 'the stop button is gone', ''])('ignores %j', (phrase) => {
    expect(isMacroCancelPhrase(phrase)).toBe(false)
  })
})
