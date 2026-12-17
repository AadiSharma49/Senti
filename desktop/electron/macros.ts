import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  MACRO_LIMITS,
  isMacro,
  macroStepsHash,
  normalizeMacroInput,
  normalizeMacroSteps,
  type Macro,
  type MacroInput,
  type MacroLastRun,
  type MacroRunStatus,
  type MacroSaveResult,
} from '../../shared/macroTypes'

/**
 * Macros that survive the app: one small JSON file in the user's app-data
 * folder, written through on every change.
 *
 * It lives in the main process on purpose, next to memories and reminders:
 * the file may hold text that was typed into a login box, so it stays on this
 * PC and never crosses a network. The renderer only ever sends a whole macro
 * to save, an id to delete, and a hash to mark "the user approved this exact
 * list" — never a step to run.
 */

export interface MacroStoreOptions {
  file: string
  now?: () => number
  id?: () => string
}

const RUN_STATUSES: readonly MacroRunStatus[] = ['completed', 'cancelled', 'failed', 'denied']

export class MacroStore {
  private cached: Macro[] | null = null
  private readonly now: () => number
  private readonly id: () => string

  constructor(private readonly options: MacroStoreOptions) {
    this.now = options.now ?? Date.now
    this.id = options.id ?? randomUUID
  }

  /** Every macro, newest first. Unreadable content shows as none rather than crashing Settings. */
  list(): Macro[] {
    if (this.cached) return this.cached.map(clone)
    let list: Macro[] = []
    try {
      list = this.read()
    } catch {
      // The next write refuses to overwrite whatever is there; see `write`.
    }
    this.cached = list
    return list.map(clone)
  }

  /** Every macro, or a throw when the file cannot be fully understood — for callers that must not guess. */
  readStrict(): Macro[] {
    return this.read().map(clone)
  }

  /**
   * Replace the whole list in one atomic write (a settings import). Throws
   * rather than store a list the file could not be read back as, and never
   * replaces a file that could not be read in the first place.
   */
  replaceAll(list: readonly Macro[]): void {
    const ids = new Set<string>()
    const names = new Set<string>()
    if (list.length > MACRO_LIMITS.macros) throw new Error('Too many macros')
    for (const macro of list) {
      const name = isMacro(macro) ? macro.name.toLowerCase() : ''
      if (!name || ids.has(macro.id) || names.has(name)) throw new Error('Invalid macro entry')
      ids.add(macro.id)
      names.add(name)
    }
    this.read()
    this.write(list.map(clone))
  }

  /**
   * Create or replace a macro. Replacing keeps the id, creation date and run
   * history, but an edited step list is a different macro as far as approval
   * is concerned: the stored approval is dropped unless the steps are unchanged.
   */
  save(raw: unknown): MacroSaveResult {
    const input = normalizeMacroInput(raw)
    if (!input) return { ok: false, error: 'invalid' }
    let list: Macro[]
    try {
      list = this.read()
    } catch {
      return { ok: false, error: 'storage' }
    }
    const name = input.name.toLowerCase()
    if (list.some(m => m.name.toLowerCase() === name && m.id !== input.id)) return { ok: false, error: 'duplicate-name' }
    const existing = input.id ? list.find(m => m.id === input.id) : undefined
    if (!existing && list.length >= MACRO_LIMITS.macros) return { ok: false, error: 'limit' }

    const hash = macroStepsHash(input.steps)
    const macro: Macro = existing
      ? {
          ...existing,
          name: input.name,
          steps: input.steps,
          approvedStepsHash: existing.approvedStepsHash === hash ? hash : null,
        }
      : {
          id: this.id(),
          name: input.name,
          steps: input.steps,
          createdAt: this.now(),
          approvedStepsHash: null,
          runCount: 0,
          lastRun: null,
        }
    const next = existing ? list.map(m => (m.id === existing.id ? macro : m)) : [macro, ...list]
    try {
      this.write(next)
    } catch {
      return { ok: false, error: 'storage' }
    }
    return { ok: true, macro: clone(macro) }
  }

  delete(rawId: unknown): boolean {
    const id = typeof rawId === 'string' ? rawId : ''
    if (!id) return false
    let list: Macro[]
    try {
      list = this.read()
    } catch {
      return false
    }
    const next = list.filter(m => m.id !== id)
    if (next.length === list.length) return false
    try {
      this.write(next)
    } catch {
      return false
    }
    return true
  }

  /**
   * Record that the user approved running exactly `stepsHash`. A hash that does
   * not match the stored steps is ignored: approval can never be attached to a
   * list the user has not seen.
   */
  approve(rawId: unknown, stepsHash: unknown): Macro | null {
    let list: Macro[]
    try {
      list = this.read()
    } catch {
      return null
    }
    const macro = list.find(m => m.id === rawId)
    if (!macro || typeof stepsHash !== 'string' || stepsHash !== macroStepsHash(macro.steps)) return null
    if (macro.approvedStepsHash === stepsHash) return clone(macro)
    const updated = { ...macro, approvedStepsHash: stepsHash }
    try {
      this.write(list.map(m => (m.id === macro.id ? updated : m)))
    } catch {
      return null
    }
    return clone(updated)
  }

  /** How the last run ended. Step index is clamped to the macro's steps. */
  recordRun(rawId: unknown, run: unknown): Macro | null {
    const result = normalizeRun(run)
    let list: Macro[]
    try {
      list = this.read()
    } catch {
      return null
    }
    const macro = list.find(m => m.id === rawId)
    if (!macro || !result) return null
    const lastRun: MacroLastRun = {
      at: this.now(),
      status: result.status,
      stepIndex: Math.max(0, Math.min(macro.steps.length, result.stepIndex)),
    }
    const updated: Macro = { ...macro, runCount: macro.runCount + 1, lastRun }
    try {
      this.write(list.map(m => (m.id === macro.id ? updated : m)))
    } catch {
      return null
    }
    return clone(updated)
  }

  private read(): Macro[] {
    let text: string
    try {
      text = readFileSync(this.options.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    // Strict on purpose: a file we cannot fully understand must never be
    // replaced by a shorter list that happens to parse.
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) throw new Error('Invalid macros file')
    const ids = new Set<string>()
    for (const m of parsed) {
      if (!isMacro(m) || ids.has(m.id)) throw new Error('Invalid macro entry')
      ids.add(m.id)
    }
    return parsed as Macro[]
  }

  private write(list: Macro[]): void {
    const file = this.options.file
    const tmp = `${file}.tmp`
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(tmp, JSON.stringify(list), 'utf8')
      renameSync(tmp, file)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
      throw err
    }
    this.cached = list.map(clone)
  }
}

function clone(macro: Macro): Macro {
  return { ...macro, steps: macro.steps.map(step => ({ ...step })), lastRun: macro.lastRun ? { ...macro.lastRun } : null }
}

function normalizeRun(run: unknown): { status: MacroRunStatus; stepIndex: number } | null {
  if (!run || typeof run !== 'object') return null
  const { status, stepIndex } = run as { status?: unknown; stepIndex?: unknown }
  if (typeof status !== 'string' || !RUN_STATUSES.includes(status as MacroRunStatus)) return null
  if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0) return null
  return { status: status as MacroRunStatus, stepIndex }
}
