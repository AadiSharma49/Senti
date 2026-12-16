import { create } from 'zustand'
import type { Macro, MacroInput, MacroSaveError, MacroSaveResult } from '../../../shared/macroTypes'
import { normalizeMacroName } from '../../../shared/macroTypes'
import { logAttempt } from '../services/actionConsent'
import { createMacroRunner, defaultMacroDeps, type MacroProgress, type MacroRunResult } from '../services/macros'
import type { ActionAttemptStatus, ActionRejectionReason } from './actionLogStore'

/**
 * The stored macros, mirrored from the main process, plus the one run that
 * may be in flight. The store owns the single-flight runner so a voice
 * trigger, the Settings button and a later edit all see the same "a macro is
 * running" state — and the same Stop.
 */

export interface MacroRunRecord extends MacroRunResult {
  macroId: string
  name: string
  at: number
}

const refused = (error: MacroSaveError): MacroSaveResult => ({ ok: false, error })

interface MacroStore {
  macros: Macro[]
  /** False until main has answered once, so "none" is not shown for "not loaded". */
  loaded: boolean
  /** The run in progress, for the status line and the Stop button. */
  running: MacroProgress | null
  /** How the last run ended, in words. */
  lastRun: MacroRunRecord | null
  /** Edit/Delete failures from main ("That name is already used."). */
  error: string
  refresh: () => Promise<void>
  save: (input: MacroInput) => Promise<MacroSaveResult>
  remove: (id: string) => Promise<boolean>
  /** Run to completion, linked to `signal` when given (a voice turn). */
  run: (macro: Macro, signal?: AbortSignal) => Promise<MacroRunResult>
  /** Stop the running macro at the end of its current step. */
  cancel: () => boolean
  clearError: () => void
}

const SAVE_ERROR_TEXT: Record<string, string> = {
  invalid: 'That macro could not be saved — check that every step is complete.',
  limit: `You can keep at most 50 macros.`,
  'duplicate-name': 'Another macro already uses that name.',
  storage: 'The macros file could not be written.',
  denied: 'Macros can only be changed from Sentinel.',
}

function sorted(list: unknown): Macro[] {
  return Array.isArray(list) ? [...(list as Macro[])].sort((a, b) => a.name.localeCompare(b.name)) : []
}

export const useMacroStore = create<MacroStore>((set, get) => {
  const runner = createMacroRunner({
    ...defaultMacroDeps,
    report: (progress) => set({ running: progress }),
  })

  /** One action-log entry for the run as a whole; each step logs itself. */
  const auditRun = (macro: Macro, result: MacroRunResult) => {
    const status: ActionAttemptStatus = result.status === 'completed' ? 'executed'
      : result.status === 'failed' ? 'failed' : 'rejected'
    // At step 0 the run as a whole was refused (prompt dismissed or timed
    // out); later, a step's own gate said no and logged its own reason.
    const reason: ActionRejectionReason | undefined =
      result.status === 'denied' && result.stepIndex === 0 ? 'user-cancelled'
        : result.status === 'cancelled' ? 'user-cancelled' : undefined
    logAttempt('run_macro', macro.name, 'macro', status, result.text, reason)
  }

  return {
    macros: [],
    loaded: false,
    running: null,
    lastRun: null,
    error: '',

    refresh: async () => {
      try {
        const list = await window.senti?.macroList?.()
        if (Array.isArray(list)) set({ macros: sorted(list), loaded: true })
      } catch {
        // Keep what is shown; the next refresh corrects it.
      }
    },

    save: async (input) => {
      set({ error: '' })
      try {
        const result = await window.senti?.macroSave?.(input)
        if (!result) return refused('denied')
        if (result.ok) {
          set((s) => ({ macros: sorted([...s.macros.filter(m => m.id !== result.macro.id), result.macro]) }))
          return result
        }
        set({ error: SAVE_ERROR_TEXT[result.error] ?? 'The macro could not be saved.' })
        return result
      } catch {
        set({ error: SAVE_ERROR_TEXT.storage })
        return refused('storage')
      }
    },

    remove: async (id) => {
      set({ error: '' })
      try {
        const ok = (await window.senti?.macroDelete?.(id)) === true
        if (ok) {
          set((s) => ({ macros: s.macros.filter(m => m.id !== id) }))
        } else if (get().macros.some(m => m.id === id)) {
          set({ error: "Couldn't delete that macro. Try again." })
        }
        return ok
      } catch {
        set({ error: "Couldn't delete that macro. Try again." })
        return false
      }
    },

    run: async (macro, signal) => {
      const result = await runner.run(macro, signal)
      set({ lastRun: { ...result, macroId: macro.id, name: macro.name, at: Date.now() } })
      auditRun(macro, result)
      // Run count and "last run" live in main; mirror what it now says.
      void get().refresh()
      return result
    },

    cancel: () => runner.cancel(),

    clearError: () => set({ error: '' }),
  }
})

/** Look up a stored macro by the name a trigger mentions ("my morning setup" → "Morning setup"). */
export function findMacroByName(name: string): Macro | undefined {
  const wanted = normalizeMacroName(name)
  if (!wanted) return undefined
  return useMacroStore.getState().macros.find(m => normalizeMacroName(m.name) === wanted)
}

