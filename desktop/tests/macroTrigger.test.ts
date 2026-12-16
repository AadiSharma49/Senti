import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { matchLocalCommand, matchMacroTrigger } from '../src/services/localCommands'
import { parseWake } from '../src/services/wakeParse'
import { commandArgs, commandArgKind, draftStep, lastRunLine, MacrosList } from '../src/components/common/MacrosSection'
import type { Macro } from '../../shared/macroTypes'

/**
 * Getting INTO a macro: the voice trigger, the wake decision, and what the
 * Settings card shows. The trigger only ever fires for a macro that exists.
 */

const NAMES = ['Morning setup', 'Backup routine', 'Tests']

describe('voice trigger', () => {
  it.each([
    ['run my morning setup', 'morning setup'],
    ['Run my Morning Setup!', 'morning setup'],
    ['start my morning setup', 'morning setup'],
    ['start the backup routine', 'backup routine'],
    ['do the backup routine', 'backup routine'],
    ['execute my backup macro', 'backup routine'],
    ['run my tests', 'tests'],
  ])('%j runs the macro of that name', (utterance, name) => {
    expect(matchLocalCommand(utterance, NAMES)).toEqual({ kind: 'run_macro', name })
  })

  it.each([
    'run my tests',
    'run my morning setup',
    'start the backup routine',
    'run to the store',
    'what does run mean',
    'rerun my morning setup',
  ])('%j is not a macro trigger when no stored macro has that name', (utterance) => {
    // "start the backup routine" is still what it always was: a proposal to open an app.
    expect(matchLocalCommand(utterance, [])?.kind).not.toBe('run_macro')
    expect(matchLocalCommand(utterance, ['Something else'])?.kind).not.toBe('run_macro')
  })

  it('matches a stored name with or without "routine" / "macro" on the end, and nothing else', () => {
    expect(matchMacroTrigger('run my backup', NAMES)).toBe('backup routine')
    expect(matchMacroTrigger('run my backup routine', NAMES)).toBe('backup routine')
    expect(matchMacroTrigger('run the tests routine', NAMES)).toBe('tests')
    expect(matchMacroTrigger('run my backups', NAMES)).toBeNull()
    expect(matchMacroTrigger('open my morning setup', NAMES)).toBeNull()
  })

  it('wakes on the shape of a macro order, and on nothing looser', () => {
    expect(parseWake('run my morning setup').woke).toBe(true)
    expect(parseWake('can you start the backup routine').woke).toBe(true)
    expect(parseWake('run to the store').woke).toBe(false)
    expect(parseWake('my morning setup is late').woke).toBe(false)
  })
})

describe('the Settings card', () => {
  const macro = (over: Partial<Macro> = {}): Macro => ({
    id: 'm1', name: 'Morning setup', createdAt: 0, approvedStepsHash: null, runCount: 0, lastRun: null,
    steps: [{ type: 'open_app', app: 'Chrome' }, { type: 'type_text', text: 'hunter2' }, { type: 'wait', ms: 1500 }],
    ...over,
  })

  it('lists the steps in plain language, counting typed text instead of showing it', () => {
    const html = renderToStaticMarkup(createElement(MacrosList, {
      macros: [macro()], now: 0, runningMacroId: null, onRun: vi.fn(), onStop: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(),
    }))
    expect(html).toContain('Open Chrome')
    expect(html).toContain('Type 7 characters')
    expect(html).toContain('Wait 1.5 seconds')
    expect(html).not.toContain('hunter2')
    expect(html).toContain('3 steps · run 0 times · Never run')
  })

  it('offers Stop instead of Run while the macro is running', () => {
    const html = renderToStaticMarkup(createElement(MacrosList, {
      macros: [macro()], now: 0, runningMacroId: 'm1', onRun: vi.fn(), onStop: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(),
    }))
    expect(html).toContain('data-testid="macro-stop"')
    expect(html).not.toContain('data-testid="macro-run"')
  })

  it('says how the last run ended and where it stopped', () => {
    expect(lastRunLine(macro({ runCount: 3, lastRun: { at: 0, status: 'completed', stepIndex: 3 } }), 5 * 60_000))
      .toBe('Last run 5 min ago: completed')
    expect(lastRunLine(macro({ lastRun: { at: 0, status: 'failed', stepIndex: 1 } }), 0))
      .toBe('Last run just now: failed at step 2 of 3')
    expect(lastRunLine(macro({ lastRun: { at: 0, status: 'cancelled', stepIndex: 2 } }), 90 * 60_000))
      .toBe('Last run 2 h ago: stopped at step 3 of 3')
  })

  it('turns the add-step form into a validated step, or nothing while it is incomplete', () => {
    const base = { app: '', text: '', waitSeconds: '1', command: 'set_volume', commandArg: '' }
    expect(draftStep({ ...base, type: 'open_app' })).toBeNull()
    expect(draftStep({ ...base, type: 'open_app', app: ' Chrome ' })).toEqual({ type: 'open_app', app: 'Chrome' })
    expect(draftStep({ ...base, type: 'type_text', text: 'hello' })).toEqual({ type: 'type_text', text: 'hello' })
    expect(draftStep({ ...base, type: 'wait', waitSeconds: '0.5' })).toEqual({ type: 'wait', ms: 500 })
    expect(draftStep({ ...base, type: 'wait', waitSeconds: 'nope' })).toBeNull()
    expect(draftStep({ ...base, type: 'take_screenshot' })).toEqual({ type: 'take_screenshot' })
    expect(draftStep({ ...base, type: 'run_command', command: 'clean_temp' })).toEqual({ type: 'run_command', action: 'clean_temp', args: {} })
    expect(draftStep({ ...base, type: 'run_command', command: 'power', commandArg: '' })).toBeNull()
    expect(draftStep({ ...base, type: 'run_command', command: 'power', commandArg: 'restart' }))
      .toEqual({ type: 'run_command', action: 'power', args: { mode: 'restart' } })
    expect(draftStep({ ...base, type: 'run_command', command: 'screen_share', commandArg: 'stop' }))
      .toEqual({ type: 'run_command', action: 'screen_share', args: { on: false } })
  })

  it('gives every command on the shared allowlist the argument it needs', () => {
    expect(commandArgKind('open_folder')).toBe('name')
    expect(commandArgKind('empty_recycle_bin')).toBe('none')
    expect(commandArgs('on', 'start')).toEqual({ on: true })
    expect(commandArgs('none', 'ignored')).toEqual({})
  })
})
