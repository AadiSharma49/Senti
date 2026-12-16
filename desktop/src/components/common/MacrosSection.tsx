import React, { memo, useEffect, useId, useState } from 'react'
import {
  MACRO_LIMITS,
  MACRO_STEP_TYPE_LABELS,
  MACRO_STEP_TYPES,
  describeMacroStep,
  normalizeMacroStep,
  type Macro,
  type MacroStep,
  type MacroRunStatus,
  type MacroStepType,
} from '../../../../shared/macroTypes'
import { COMMAND_ACTIONS } from '../../../../shared/validation'
import { ACTION_LABELS } from '../../services/actionPermissions'
import { useMacroStore } from '../../state/macroStore'
import { useSettingsStore } from '../../state/settingsStore'

/**
 * "Macros" — record a routine once, run it with one click or one phrase.
 *
 * Every macro is listed with its steps, can be edited and reordered, run or
 * stopped from here, and deleted with a second confirming click. Running from
 * this button is the same as saying "run my …": the first-run and
 * sensitive-step confirmation, each step's own permission switch and the
 * action log all apply exactly as they do by voice.
 */

const STEP_TYPE_OPTIONS: Record<MacroStepType, string> = MACRO_STEP_TYPE_LABELS

const RUN_STATUS_TEXT: Record<MacroRunStatus, string> = {
  completed: 'completed',
  cancelled: 'stopped',
  failed: 'failed',
  denied: 'was not allowed',
}

export function lastRunLine(macro: Macro, now: number): string {
  if (!macro.lastRun) return 'Never run'
  const ago = Math.max(0, Math.round((now - macro.lastRun.at) / 60_000))
  const when = ago < 1 ? 'just now' : ago < 60 ? `${ago} min ago` : `${Math.round(ago / 60)} h ago`
  const status = RUN_STATUS_TEXT[macro.lastRun.status]
  return macro.lastRun.status === 'completed'
    ? `Last run ${when}: ${status}`
    : `Last run ${when}: ${status} at step ${Math.min(macro.lastRun.stepIndex + 1, macro.steps.length)} of ${macro.steps.length}`
}

/** The fields for one step being added, before it is validated into the list. */
interface Draft {
  type: MacroStepType
  app: string
  text: string
  waitSeconds: string
  command: string
  commandArg: string
}

const EMPTY_DRAFT: Draft = { type: 'open_app', app: '', text: '', waitSeconds: '1', command: 'set_volume', commandArg: '' }

/** Every command a step may run: the shared allowlist, shown with its own label. */
const COMMAND_OPTIONS = [...COMMAND_ACTIONS]

/**
 * Which argument a command needs, for the one control shown next to it.
 * Everything else on the allowlist takes no argument at all.
 */
export type CommandArgKind = 'name' | 'direction' | 'mode' | 'on' | 'none'
export function commandArgKind(command: string): CommandArgKind {
  if (command === 'open_app' || command === 'focus_window' || command === 'close_app') return 'name'
  if (command === 'open_folder' || command === 'open_file' || command === 'reveal_in_explorer') return 'name'
  if (command === 'set_volume') return 'direction'
  if (command === 'power') return 'mode'
  if (command === 'screen_share') return 'on'
  return 'none'
}

const COMMAND_ARG_OPTIONS: Record<string, readonly string[]> = {
  direction: ['up', 'down', 'mute'],
  mode: ['sleep', 'restart', 'shutdown'],
  on: ['start', 'stop'],
}

/** The validated arguments for a command, given what the one control holds. */
export function commandArgs(kind: CommandArgKind, value: string): Record<string, string | boolean> {
  if (kind === 'name') return { name: value }
  if (kind === 'direction' || kind === 'mode') return { [kind]: value }
  if (kind === 'on') return { on: value !== 'stop' }
  return {}
}

/** The step the draft stands for, or null while it is incomplete or invalid. */
export function draftStep(draft: Draft): MacroStep | null {
  const seconds = Number(draft.waitSeconds)
  switch (draft.type) {
    case 'open_app': return normalizeMacroStep({ type: 'open_app', app: draft.app })
    case 'type_text': return normalizeMacroStep({ type: 'type_text', text: draft.text })
    case 'wait': return normalizeMacroStep({ type: 'wait', ms: Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000) })
    case 'take_screenshot': return normalizeMacroStep({ type: 'take_screenshot' })
    case 'run_command': {
      return normalizeMacroStep({ type: 'run_command', action: draft.command, args: commandArgs(commandArgKind(draft.command), draft.commandArg) })
    }
  }
}

export function MacrosList({ macros, now, runningMacroId, onRun, onStop, onEdit, onDelete }: {
  macros: Macro[]
  now: number
  runningMacroId: string | null
  onRun: (id: string) => void
  onStop: () => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const [confirming, setConfirming] = useState<string | null>(null)
  useEffect(() => {
    if (!confirming) return
    const timer = window.setTimeout(() => setConfirming(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirming])

  return (
    <div className="grid gap-2" data-testid="macro-list">
      {macros.map((macro) => {
        const running = runningMacroId === macro.id
        return (
          <div key={macro.id} data-testid="macro-item" data-macro-id={macro.id} className="ds-well px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-primary" data-testid="macro-name">{macro.name}</p>
                <p className="mt-0.5 font-mono text-xs tabular-nums text-muted" data-testid="macro-meta">
                  {macro.steps.length} step{macro.steps.length === 1 ? '' : 's'} · run {macro.runCount} time{macro.runCount === 1 ? '' : 's'} · {lastRunLine(macro, now)}
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {running ? (
                  <button type="button" onClick={onStop} data-testid="macro-stop" className="ds-btn ds-btn-danger ds-btn-sm">
                    Stop
                  </button>
                ) : (
                  <button type="button" onClick={() => onRun(macro.id)} data-testid="macro-run" disabled={runningMacroId !== null}
                    aria-label={`Run ${macro.name}`} className="ds-btn ds-btn-accent ds-btn-sm">
                    Run
                  </button>
                )}
                <button type="button" onClick={() => onEdit(macro.id)} data-testid="macro-edit" disabled={runningMacroId !== null}
                  aria-label={`Edit ${macro.name}`} className="ds-btn ds-btn-secondary ds-btn-sm">
                  Edit
                </button>
                <button type="button" onClick={() => (confirming === macro.id ? onDelete(macro.id) : setConfirming(macro.id))}
                  data-testid="macro-delete" disabled={running}
                  aria-label={confirming === macro.id ? `Confirm deleting ${macro.name}` : `Delete ${macro.name}`}
                  className={confirming === macro.id ? 'ds-btn ds-btn-danger-solid ds-btn-sm' : 'ds-btn ds-btn-secondary ds-btn-sm'}>
                  {confirming === macro.id ? 'Confirm delete' : 'Delete'}
                </button>
              </div>
            </div>
            <ol className="mt-2 grid gap-1 text-xs text-secondary" aria-label={`Steps of ${macro.name}`} data-testid="macro-steps">
              {macro.steps.map((step, i) => (
                <li key={i} className="flex gap-2">
                  <span className="w-4 shrink-0 text-right font-mono tabular-nums text-muted">{i + 1}.</span>
                  <span>{describeMacroStep(step, ACTION_LABELS)}</span>
                </li>
              ))}
            </ol>
          </div>
        )
      })}
    </div>
  )
}

export function MacroEditor({ initial, onSave, onCancel, existingNames }: {
  initial?: Macro
  onSave: (draft: { id?: string; name: string; steps: MacroStep[] }) => void
  onCancel: () => void
  existingNames: readonly string[]
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [steps, setSteps] = useState<MacroStep[]>(() => initial?.steps.map(s => ({ ...s })) ?? [])
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const id = useId()
  const stepToAdd = draftStep(draft)
  const nameTaken = existingNames.some(n => n !== initial?.name && n.toLowerCase() === name.trim().toLowerCase())
  const canSave = !!name.trim() && name.trim().length <= MACRO_LIMITS.name && !nameTaken && steps.length > 0

  const move = (from: number, to: number) => {
    if (to < 0 || to >= steps.length) return
    const next = [...steps]
    ;[next[from], next[to]] = [next[to], next[from]]
    setSteps(next)
  }
  const remove = (at: number) => setSteps(steps.filter((_, i) => i !== at))
  const add = () => {
    if (!stepToAdd) return
    setSteps([...steps, stepToAdd])
    setDraft({ ...EMPTY_DRAFT, type: draft.type, waitSeconds: draft.waitSeconds, command: draft.command })
  }

  const argKind = commandArgKind(draft.command)
  const argOptions = COMMAND_ARG_OPTIONS[argKind]

  return (
    <div className="ds-well space-y-3 p-4" data-testid="macro-editor" role="group" aria-label={initial ? `Edit ${initial.name}` : 'New macro'}>
      <div>
        <label htmlFor={`${id}-name`} className="mb-1 block text-xs font-medium text-secondary">Name</label>
        <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={MACRO_LIMITS.name}
          placeholder="Morning setup" aria-invalid={nameTaken} data-testid="macro-editor-name" className="ds-input" />
        <p className="mt-1 text-xs text-muted">
          {nameTaken
            ? 'Another macro already uses that name.'
            : 'Say "run my …" with this name to start it by voice.'}
        </p>
      </div>

      <div>
        <p className="mb-1 text-xs font-medium text-secondary">Steps</p>
        {steps.length === 0 ? (
          <p className="text-xs text-muted" data-testid="macro-editor-empty">No steps yet — add the first one below.</p>
        ) : (
          <ol className="grid gap-1.5" data-testid="macro-editor-steps">
            {steps.map((step, i) => (
              <li key={i} className="flex items-center gap-2 text-xs text-primary" data-testid="macro-editor-step">
                <span className="w-4 shrink-0 text-right font-mono tabular-nums text-muted">{i + 1}.</span>
                <span className="min-w-0 flex-1 truncate">{describeMacroStep(step, ACTION_LABELS)}</span>
                <button type="button" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move step ${i + 1} up`}
                  data-testid="macro-step-up" className="ds-btn ds-btn-secondary ds-btn-sm px-2">↑</button>
                <button type="button" onClick={() => move(i, i + 1)} disabled={i === steps.length - 1} aria-label={`Move step ${i + 1} down`}
                  data-testid="macro-step-down" className="ds-btn ds-btn-secondary ds-btn-sm px-2">↓</button>
                <button type="button" onClick={() => remove(i)} aria-label={`Remove step ${i + 1}`}
                  data-testid="macro-step-remove" className="ds-btn ds-btn-danger ds-btn-sm px-2">✕</button>
              </li>
            ))}
          </ol>
        )}
      </div>

      {steps.length < MACRO_LIMITS.steps && (
        <div className="grid gap-1.5 sm:grid-cols-[auto_1fr_auto] sm:items-end" data-testid="macro-add-step">
          <div>
            <label htmlFor={`${id}-type`} className="mb-1 block text-xs font-medium text-secondary">Add a step</label>
            <select id={`${id}-type`} value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as MacroStepType })}
              data-testid="macro-step-type" className="ds-select min-w-[9rem]">
              {MACRO_STEP_TYPES.map((type) => <option key={type} value={type}>{STEP_TYPE_OPTIONS[type]}</option>)}
            </select>
          </div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {draft.type === 'open_app' && (
              <input aria-label="App to open" value={draft.app} onChange={(e) => setDraft({ ...draft, app: e.target.value })}
                placeholder="App name, e.g. Chrome" maxLength={MACRO_LIMITS.app} className="ds-input" />
            )}
            {draft.type === 'type_text' && (
              <textarea aria-label="Text to type" value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                placeholder="Text to type into the focused window" maxLength={MACRO_LIMITS.text} rows={1}
                className="ds-input resize-y sm:col-span-2" />
            )}
            {draft.type === 'wait' && (
              <input aria-label="Seconds to wait" type="number" min={MACRO_LIMITS.waitMsMin / 1000} max={MACRO_LIMITS.waitMsMax / 1000}
                step={0.1} value={draft.waitSeconds} onChange={(e) => setDraft({ ...draft, waitSeconds: e.target.value })} className="ds-input" />
            )}
            {draft.type === 'run_command' && (
              <>
                <select aria-label="Command to run" value={draft.command} onChange={(e) => setDraft({ ...draft, command: e.target.value, commandArg: '' })}
                  className="ds-select">
                  {COMMAND_OPTIONS.map((command) => (
                    <option key={command} value={command}>{ACTION_LABELS[command] ?? command}</option>
                  ))}
                </select>
                {argKind === 'name' && <input aria-label="Name for the command" value={draft.commandArg} onChange={(e) => setDraft({ ...draft, commandArg: e.target.value })}
                  placeholder="App, folder or file name" maxLength={MACRO_LIMITS.app} className="ds-input" />}
                {argOptions && (
                  <select aria-label="Command option" value={draft.commandArg} onChange={(e) => setDraft({ ...draft, commandArg: e.target.value })}
                    className="ds-select">
                    <option value="">Choose…</option>
                    {argOptions.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                )}
              </>
            )}
            {draft.type === 'take_screenshot' && <p className="text-xs text-muted sm:col-span-2">Saves to your Sentinel Screenshots folder.</p>}
          </div>
          <button type="button" onClick={add} disabled={!stepToAdd} data-testid="macro-add-step-button" className="ds-btn ds-btn-secondary ds-btn-sm">
            Add
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => canSave && onSave({ ...(initial ? { id: initial.id } : {}), name: name.trim(), steps })}
          disabled={!canSave} data-testid="macro-save" className="ds-btn ds-btn-primary ds-btn-sm">
          Save
        </button>
        <button type="button" onClick={onCancel} data-testid="macro-cancel" className="ds-btn ds-btn-secondary ds-btn-sm">
          Cancel
        </button>
      </div>
    </div>
  )
}

function MacrosSection() {
  const macros = useMacroStore((s) => s.macros)
  const loaded = useMacroStore((s) => s.loaded)
  const running = useMacroStore((s) => s.running)
  const lastRun = useMacroStore((s) => s.lastRun)
  const error = useMacroStore((s) => s.error)
  const typeTextAllowed = useSettingsStore((s) => s.permissions.typeText)
  const [editing, setEditing] = useState<{ macro?: Macro } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    void useMacroStore.getState().refresh()
  }, [])

  useEffect(() => {
    if (!lastRun) return
    const timer = window.setTimeout(() => setNow(Date.now()), 0)
    return () => window.clearTimeout(timer)
  }, [lastRun])

  const store = useMacroStore.getState
  const run = (id: string) => {
    const macro = store().macros.find((m) => m.id === id)
    if (macro) void store().run(macro)
  }

  const save = (draft: { id?: string; name: string; steps: MacroStep[] }) => {
    void store().save(draft).then((result) => {
      if (result.ok) setEditing(null)
    })
  }

  const status = running
    ? running.waitingForWindow
      ? `Running "${running.name}" — click the window to type into…`
      : `Running "${running.name}" — step ${running.stepIndex + 1} of ${running.total}: ${running.stepLabel}`
    : lastRun?.text ?? ''

  return (
    <section aria-labelledby="sentinel-macros-title" data-testid="macros-section" className="ds-card p-5">
      <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 id="sentinel-macros-title" className="section-title">Macros</h4>
          <p className="section-sub mt-1">
            Record a routine — open apps, type text, run an allowed command, wait, take a screenshot — and replay it
            with one click or by saying &ldquo;run my …&rdquo;. The first run, any run after you edit the steps, and
            every run with a sensitive step asks first. Each step still follows your permission switches.
          </p>
        </div>
        <button type="button" onClick={() => setEditing({})} disabled={running !== null || macros.length >= MACRO_LIMITS.macros}
          data-testid="macro-new" className="ds-btn ds-btn-secondary ds-btn-sm shrink-0">
          New macro
        </button>
      </div>

      <div role="status" aria-live="polite" data-testid="macro-status" className="mb-2.5 min-h-[1.25rem] text-xs text-secondary">
        {status}
      </div>

      {error && (
        <div role="alert" data-testid="macro-error" className="mb-2.5 text-xs text-status-danger-ink">
          {error}
          <button type="button" onClick={() => store().clearError()} aria-label="Dismiss error" className="ml-2 underline">Dismiss</button>
        </div>
      )}

      {editing && (
        <div className="mb-3">
          <MacroEditor
            key={editing.macro?.id ?? 'new'}
            initial={editing.macro}
            onSave={save}
            onCancel={() => { store().clearError(); setEditing(null) }}
            existingNames={macros.map((m) => m.name)}
          />
          {!typeTextAllowed && (
            <p className="mt-2 text-xs text-muted" data-testid="macro-typing-note">
              Typing text into other windows is switched off. A macro with a type step will say so when it reaches that step until
              you turn on <strong>Type text into other windows</strong> in the permissions list.
            </p>
          )}
        </div>
      )}

      {running && (
        <button type="button" onClick={() => store().cancel()} data-testid="macro-stop-all" className="ds-btn ds-btn-danger ds-btn-sm mb-2.5">
          Stop &ldquo;{running.name}&rdquo;
        </button>
      )}

      {!loaded ? (
        <p className="text-xs text-muted">Loading…</p>
      ) : macros.length === 0 && !editing ? (
        <div data-testid="macros-empty" className="ds-well border-dashed p-4 text-xs leading-relaxed text-secondary">
          No macros yet. Click <strong>New macro</strong> to record a routine, then run it from here or by name.
        </div>
      ) : (
        <MacrosList
          macros={macros}
          now={now}
          runningMacroId={running?.macroId ?? null}
          onRun={run}
          onStop={() => store().cancel()}
          onEdit={(id) => setEditing({ macro: store().macros.find((m) => m.id === id) })}
          onDelete={(id) => void store().remove(id)}
        />
      )}
    </section>
  )
}

export default memo(MacrosSection)
