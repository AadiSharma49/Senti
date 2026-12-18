import React, { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Macro } from '../../../../shared/macroTypes'
import { ALLOWED_FILE_ROOTS } from '../../../../shared/validation'
import { ACTION_LABELS, isSensitiveAction } from '../../services/actionPermissions'
import {
  CUSTOM_SHORTCUT_LIMITS,
  SHORTCUT_ACTION_NAMES,
  deleteCustomShortcut,
  describeShortcutTarget,
  executeCustomShortcut,
  saveCustomShortcut,
  validateShortcutTarget,
  validateShortcutTrigger,
  type CustomShortcut,
  type ShortcutActionName,
  type ShortcutRecentWindow,
  type ShortcutTarget,
} from '../../services/customShortcuts'
import { useCustomShortcutStore } from '../../state/customShortcutStore'
import { useMacroStore } from '../../state/macroStore'

/**
 * "Custom shortcuts" — user-defined voice & text trigger phrases mapped to
 * existing Sentinel actions or stored macros.
 *
 * Uses the exact same action and macro execution pipeline (`executeCustomShortcut`
 * -> `runActionWithStatus` / `useMacroStore.getState().run`), so permission
 * switches, sensitive-action prompts, macro approval hashes, and the desktop
 * action log apply identically.
 */

type TargetKind = 'action' | 'macro'

type ActionParamKind =
  | 'none'
  | 'app_name'
  | 'file_query'
  | 'folder_root'
  | 'volume_direction'
  | 'power_mode'
  | 'screen_share_on'
  | 'recent_window'
  | 'conversation_query'

function actionParamKind(action: ShortcutActionName): ActionParamKind {
  switch (action) {
    case 'open_app':
    case 'close_app':
    case 'focus_window':
      return 'app_name'
    case 'open_file':
    case 'reveal_in_explorer':
      return 'file_query'
    case 'open_folder':
      return 'folder_root'
    case 'set_volume':
      return 'volume_direction'
    case 'power':
      return 'power_mode'
    case 'screen_share':
      return 'screen_share_on'
    case 'recent_changes':
      return 'recent_window'
    case 'search_conversations':
      return 'conversation_query'
    default:
      return 'none'
  }
}

function defaultParamForAction(action: ShortcutActionName): string {
  switch (actionParamKind(action)) {
    case 'folder_root':
      return 'downloads'
    case 'volume_direction':
      return 'mute'
    case 'power_mode':
      return 'sleep'
    case 'screen_share_on':
      return 'start'
    case 'recent_window':
      return 'today'
    default:
      return ''
  }
}

function extractParamFromTarget(target: ShortcutTarget | undefined): string {
  if (!target || target.kind !== 'action') return ''
  const { action, args } = target
  switch (actionParamKind(action)) {
    case 'app_name':
      return typeof args.name === 'string' ? args.name : ''
    case 'file_query':
      return typeof args.query === 'string'
        ? args.query
        : typeof args.name === 'string'
          ? args.name
          : ''
    case 'folder_root':
      return typeof args.root === 'string' ? args.root : 'downloads'
    case 'volume_direction':
      return typeof args.direction === 'string' ? args.direction : 'mute'
    case 'power_mode':
      return typeof args.mode === 'string' ? args.mode : 'sleep'
    case 'screen_share_on':
      return args.on === false ? 'stop' : 'start'
    case 'recent_window':
      return typeof args.window === 'string' ? args.window : 'today'
    case 'conversation_query':
      return typeof args.query === 'string' ? args.query : ''
    case 'none':
      return ''
  }
}

function buildActionArgs(
  action: ShortcutActionName,
  paramValue: string,
): Record<string, string | boolean> {
  const trimmed = paramValue.trim()
  switch (actionParamKind(action)) {
    case 'app_name':
      return { name: trimmed }
    case 'file_query':
      return { query: trimmed }
    case 'folder_root':
      return { root: trimmed || 'downloads' }
    case 'volume_direction':
      return { direction: trimmed || 'mute' }
    case 'power_mode':
      return { mode: trimmed || 'sleep' }
    case 'screen_share_on':
      return { on: trimmed !== 'stop' }
    case 'recent_window':
      return { window: (trimmed || 'today') as ShortcutRecentWindow }
    case 'conversation_query':
      return { query: trimmed }
    case 'none':
      return {}
  }
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

export function ShortcutEditor({
  initial,
  macros,
  existingShortcuts,
  onSave,
  onCancel,
}: {
  initial?: CustomShortcut
  macros: readonly Macro[]
  existingShortcuts: readonly CustomShortcut[]
  onSave: (draft: { id?: string; phrase: string; target: ShortcutTarget }) => void
  onCancel: () => void
}) {
  const id = useId()
  const phraseInputRef = useRef<HTMLInputElement | null>(null)
  const [phrase, setPhrase] = useState(initial?.phrase ?? '')
  const [targetKind, setTargetKind] = useState<TargetKind>(initial?.target.kind ?? 'action')
  const [actionName, setActionName] = useState<ShortcutActionName>(
    initial?.target.kind === 'action' ? initial.target.action : 'daily_briefing',
  )
  const [paramValue, setParamValue] = useState<string>(() =>
    initial?.target.kind === 'action'
      ? extractParamFromTarget(initial.target)
      : defaultParamForAction('daily_briefing'),
  )
  const [macroId, setMacroId] = useState<string>(() => {
    if (initial?.target.kind === 'macro') return initial.target.macroId
    return macros[0]?.id ?? ''
  })

  useEffect(() => {
    phraseInputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (targetKind === 'macro' && !macroId && macros.length > 0) {
      setMacroId(macros[0].id)
    }
  }, [targetKind, macroId, macros])

  const macroNames = useMemo(() => macros.map((m) => m.name), [macros])

  const phraseCollision = useMemo(() => {
    if (!phrase.trim()) return null
    return validateShortcutTrigger(phrase, {
      existing: existingShortcuts,
      excludeId: initial?.id,
      macroNames,
    })
  }, [phrase, existingShortcuts, initial?.id, macroNames])

  const candidateTarget = useMemo<ShortcutTarget | null>(() => {
    if (targetKind === 'macro') {
      if (!macroId) return null
      const found = macros.find((m) => m.id === macroId)
      const fallbackName =
        initial?.target.kind === 'macro' && initial.target.macroId === macroId
          ? initial.target.macroName
          : ''
      const macroName = found?.name ?? fallbackName
      if (!macroName) return null
      return validateShortcutTarget({ kind: 'macro', macroId, macroName })
    }
    return validateShortcutTarget({
      kind: 'action',
      action: actionName,
      args: buildActionArgs(actionName, paramValue),
    })
  }, [targetKind, macroId, macros, initial?.target, actionName, paramValue])

  const canSave = phrase.trim().length > 0 && phraseCollision === null && candidateTarget !== null
  const paramKind = actionParamKind(actionName)
  const selectedSensitive =
    targetKind === 'action'
      ? isSensitiveAction(actionName)
      : !!candidateTarget && describeShortcutTarget(candidateTarget, macros).sensitive

  const handleActionChange = (nextAction: ShortcutActionName) => {
    setActionName(nextAction)
    setParamValue(defaultParamForAction(nextAction))
  }

  const initialMacroTarget = initial?.target.kind === 'macro' ? initial.target : null

  return (
    <div
      className="ds-well mb-3 space-y-3 p-4"
      data-testid="shortcut-editor"
      data-keep-open-on-escape=""
      role="group"
      aria-label={initial ? `Edit shortcut ${initial.phrase}` : 'New custom shortcut'}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <div>
        <label htmlFor={`${id}-phrase`} className="mb-1 block text-xs font-medium text-secondary">
          Trigger phrase
        </label>
        <input
          id={`${id}-phrase`}
          ref={phraseInputRef}
          type="text"
          value={phrase}
          onChange={(e) => setPhrase(e.target.value)}
          maxLength={CUSTOM_SHORTCUT_LIMITS.phraseMax}
          placeholder="good morning"
          aria-invalid={phraseCollision !== null}
          aria-describedby={`${id}-phrase-hint`}
          data-testid="shortcut-editor-phrase"
          className="ds-input"
        />
        {phraseCollision ? (
          <p
            id={`${id}-phrase-hint`}
            role="alert"
            data-testid="shortcut-collision-error"
            className="mt-1 text-xs text-status-danger-ink"
          >
            {phraseCollision.reason}
          </p>
        ) : (
          <p id={`${id}-phrase-hint`} className="mt-1 text-xs text-muted">
            Say this phrase aloud (with or without &ldquo;Hey Sentinel&rdquo;) or type it in Quick Commands.
          </p>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-kind`} className="mb-1 block text-xs font-medium text-secondary">
            Target type
          </label>
          <select
            id={`${id}-kind`}
            value={targetKind}
            onChange={(e) => {
              const nextKind = e.target.value as TargetKind
              setTargetKind(nextKind)
              if (nextKind === 'macro' && !macroId && macros.length > 0) {
                setMacroId(macros[0].id)
              }
            }}
            data-testid="shortcut-target-kind"
            className="ds-select w-full"
          >
            <option value="action">Existing action</option>
            <option value="macro">Saved macro</option>
          </select>
        </div>

        {targetKind === 'action' ? (
          <div>
            <label htmlFor={`${id}-action`} className="mb-1 block text-xs font-medium text-secondary">
              Action
            </label>
            <select
              id={`${id}-action`}
              value={actionName}
              onChange={(e) => handleActionChange(e.target.value as ShortcutActionName)}
              data-testid="shortcut-action-select"
              className="ds-select w-full"
            >
              {SHORTCUT_ACTION_NAMES.map((name) => (
                <option key={name} value={name}>
                  {ACTION_LABELS[name] ?? name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div>
            <label htmlFor={`${id}-macro`} className="mb-1 block text-xs font-medium text-secondary">
              Macro
            </label>
            {macros.length === 0 && !initialMacroTarget ? (
              <p className="py-2 text-xs text-muted" data-testid="shortcut-no-macros">
                No macros saved yet. Create a macro above first, or pick an existing action.
              </p>
            ) : (
              <select
                id={`${id}-macro`}
                value={macroId}
                onChange={(e) => setMacroId(e.target.value)}
                data-testid="shortcut-macro-select"
                className="ds-select w-full"
              >
                {initialMacroTarget &&
                  !macros.some((m) => m.id === initialMacroTarget.macroId) && (
                    <option value={initialMacroTarget.macroId}>
                      {initialMacroTarget.macroName} (missing)
                    </option>
                  )}
                {macros.map((macro) => (
                  <option key={macro.id} value={macro.id}>
                    {macro.name} ({macro.steps.length} step{macro.steps.length === 1 ? '' : 's'})
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      {targetKind === 'action' && paramKind !== 'none' && (
        <div>
          {paramKind === 'app_name' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Application or window name
              </label>
              <input
                id={`${id}-param`}
                type="text"
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                maxLength={60}
                placeholder="Chrome"
                data-testid="shortcut-arg-input"
                className="ds-input"
              />
            </>
          )}

          {paramKind === 'file_query' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                File or item name
              </label>
              <input
                id={`${id}-param`}
                type="text"
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                maxLength={60}
                placeholder="report.pdf"
                data-testid="shortcut-arg-input"
                className="ds-input"
              />
            </>
          )}

          {paramKind === 'conversation_query' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Topic or keyword to search
              </label>
              <input
                id={`${id}-param`}
                type="text"
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                maxLength={CUSTOM_SHORTCUT_LIMITS.queryMax}
                placeholder="auto-updater"
                data-testid="shortcut-arg-input"
                className="ds-input"
              />
            </>
          )}

          {paramKind === 'folder_root' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Allowed folder
              </label>
              <select
                id={`${id}-param`}
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                data-testid="shortcut-arg-input"
                className="ds-select w-full"
              >
                {ALLOWED_FILE_ROOTS.map((folder) => (
                  <option key={folder} value={folder}>
                    {capitalize(folder)}
                  </option>
                ))}
              </select>
            </>
          )}

          {paramKind === 'volume_direction' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Volume change
              </label>
              <select
                id={`${id}-param`}
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                data-testid="shortcut-arg-input"
                className="ds-select w-full"
              >
                <option value="up">Turn volume up</option>
                <option value="down">Turn volume down</option>
                <option value="mute">Mute or unmute</option>
              </select>
            </>
          )}

          {paramKind === 'power_mode' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Power mode
              </label>
              <select
                id={`${id}-param`}
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                data-testid="shortcut-arg-input"
                className="ds-select w-full"
              >
                <option value="sleep">Sleep</option>
                <option value="restart">Restart</option>
                <option value="shutdown">Shut down</option>
              </select>
            </>
          )}

          {paramKind === 'screen_share_on' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Screen sharing
              </label>
              <select
                id={`${id}-param`}
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                data-testid="shortcut-arg-input"
                className="ds-select w-full"
              >
                <option value="start">Start sharing</option>
                <option value="stop">Stop sharing</option>
              </select>
            </>
          )}

          {paramKind === 'recent_window' && (
            <>
              <label htmlFor={`${id}-param`} className="mb-1 block text-xs font-medium text-secondary">
                Time window
              </label>
              <select
                id={`${id}-param`}
                value={paramValue}
                onChange={(e) => setParamValue(e.target.value)}
                data-testid="shortcut-arg-input"
                className="ds-select w-full"
              >
                <option value="today">Today</option>
                <option value="yesterday">Yesterday</option>
                <option value="week">This week</option>
              </select>
            </>
          )}
        </div>
      )}

      {selectedSensitive && (
        <p className="text-xs text-muted" data-testid="shortcut-sensitive-note">
          Sensitive target: Sentinel will still show its confirmation prompt before running it.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            if (!canSave || !candidateTarget) return
            onSave({
              ...(initial ? { id: initial.id } : {}),
              phrase: phrase.trim(),
              target: candidateTarget,
            })
          }}
          disabled={!canSave}
          data-testid="shortcut-save"
          className="ds-btn ds-btn-primary ds-btn-sm"
        >
          Save
        </button>
        <button
          type="button"
          onClick={onCancel}
          data-testid="shortcut-cancel"
          className="ds-btn ds-btn-secondary ds-btn-sm"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

function CustomShortcutsSection() {
  const shortcuts = useCustomShortcutStore((s) => s.shortcuts)
  const macros = useMacroStore((s) => s.macros)
  const [editing, setEditing] = useState<{ shortcut?: CustomShortcut } | null>(null)
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  const newButtonRef = useRef<HTMLButtonElement | null>(null)
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const returnFocusTargetRef = useRef<string | 'new' | null>(null)

  useEffect(() => {
    void useMacroStore.getState().refresh()
  }, [])

  useEffect(() => {
    if (!confirmingDeleteId) return
    const timer = window.setTimeout(() => setConfirmingDeleteId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmingDeleteId])

  useEffect(() => {
    if (editing !== null) return
    const target = returnFocusTargetRef.current
    if (!target) return
    returnFocusTargetRef.current = null
    if (target === 'new') {
      newButtonRef.current?.focus()
    } else {
      editButtonRefs.current.get(target)?.focus()
    }
  }, [editing])

  const handleSave = (draft: { id?: string; phrase: string; target: ShortcutTarget }) => {
    setError('')
    const result = saveCustomShortcut(draft, {
      macroNames: macros.map((m) => m.name),
    })
    if (!result.ok) {
      setError(result.error.reason)
      return
    }
    setStatus(
      draft.id
        ? `Updated shortcut “${result.shortcut.phrase}”.`
        : `Saved shortcut “${result.shortcut.phrase}”.`,
    )
    returnFocusTargetRef.current = draft.id ? result.shortcut.id : 'new'
    setEditing(null)
  }

  const handleCancel = () => {
    setError('')
    returnFocusTargetRef.current = editing?.shortcut?.id ?? 'new'
    setEditing(null)
  }

  const handleDelete = (shortcut: CustomShortcut) => {
    const removed = deleteCustomShortcut(shortcut.id)
    setConfirmingDeleteId(null)
    if (removed) {
      setStatus(`Deleted shortcut “${shortcut.phrase}”.`)
      if (editing?.shortcut?.id === shortcut.id) {
        setEditing(null)
      }
    }
  }

  const handleRun = async (shortcut: CustomShortcut) => {
    if (runningId !== null) return
    setRunningId(shortcut.id)
    setError('')
    try {
      const outcome = await executeCustomShortcut(shortcut, 'quick')
      setStatus(outcome.text)
    } catch {
      setError('That shortcut could not run just now.')
    } finally {
      setRunningId(null)
    }
  }

  return (
    <section
      aria-labelledby="sentinel-custom-shortcuts-title"
      data-testid="custom-shortcuts-section"
      className="ds-card p-5"
    >
      <div className="mb-3.5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 id="sentinel-custom-shortcuts-title" className="section-title">
            Custom shortcuts
          </h4>
          <p className="section-sub mt-1">
            Map your own voice or text trigger phrases — like &ldquo;good morning&rdquo; for your daily
            briefing or &ldquo;lock it down&rdquo; for a saved macro. Shortcuts run through the exact
            same permissions, confirmation prompts, and action log as the underlying action or macro.
          </p>
        </div>
        <button
          ref={newButtonRef}
          type="button"
          onClick={() => {
            setError('')
            setEditing({})
          }}
          disabled={shortcuts.length >= CUSTOM_SHORTCUT_LIMITS.max}
          data-testid="shortcut-new"
          className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
        >
          New shortcut
        </button>
      </div>

      <div
        role="status"
        aria-live="polite"
        data-testid="shortcut-status"
        className="mb-2.5 min-h-[1.25rem] text-xs text-secondary"
      >
        {status}
      </div>

      {error && (
        <div role="alert" data-testid="shortcut-error" className="mb-2.5 text-xs text-status-danger-ink">
          {error}
          <button
            type="button"
            onClick={() => setError('')}
            aria-label="Dismiss shortcut error"
            className="ml-2 underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {editing && (
        <ShortcutEditor
          key={editing.shortcut?.id ?? 'new'}
          initial={editing.shortcut}
          macros={macros}
          existingShortcuts={shortcuts}
          onSave={handleSave}
          onCancel={handleCancel}
        />
      )}

      {shortcuts.length === 0 && !editing ? (
        <div
          data-testid="shortcuts-empty"
          className="ds-well border-dashed p-4 text-xs leading-relaxed text-secondary"
        >
          No custom shortcuts yet. Click <strong>New shortcut</strong> to map a phrase to an action or macro.
        </div>
      ) : (
        shortcuts.length > 0 && (
          <div className="grid gap-2" data-testid="shortcut-list">
            {shortcuts.map((shortcut) => {
              const desc = describeShortcutTarget(shortcut.target, macros)
              const confirming = confirmingDeleteId === shortcut.id
              const busy = runningId === shortcut.id
              return (
                <div
                  key={shortcut.id}
                  data-testid="shortcut-item"
                  data-shortcut-id={shortcut.id}
                  className="ds-well px-4 py-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-primary" data-testid="shortcut-phrase">
                        &ldquo;{shortcut.phrase}&rdquo;
                      </p>
                      <p className="mt-0.5 text-xs text-secondary" data-testid="shortcut-target">
                        {desc.label}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {desc.sensitive && (
                          <span
                            className="ds-badge ds-badge-neutral mt-1.5 font-mono uppercase tracking-[0.1em]"
                            data-testid="shortcut-always-asks"
                          >
                            Always asks first
                          </span>
                        )}
                        {desc.missingMacro && (
                          <span
                            className="ds-badge ds-badge-warning mt-1.5 font-mono uppercase tracking-[0.1em]"
                            data-testid="shortcut-missing-macro"
                          >
                            Macro missing
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleRun(shortcut)}
                        disabled={runningId !== null}
                        data-testid="shortcut-run"
                        aria-label={`Run shortcut ${shortcut.phrase}`}
                        className="ds-btn ds-btn-accent ds-btn-sm"
                      >
                        {busy ? 'Running…' : 'Run'}
                      </button>
                      <button
                        ref={(el) => {
                          if (el) editButtonRefs.current.set(shortcut.id, el)
                          else editButtonRefs.current.delete(shortcut.id)
                        }}
                        type="button"
                        onClick={() => {
                          setError('')
                          setEditing({ shortcut })
                        }}
                        disabled={runningId !== null}
                        data-testid="shortcut-edit"
                        aria-label={`Edit shortcut ${shortcut.phrase}`}
                        className="ds-btn ds-btn-secondary ds-btn-sm"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          confirming ? handleDelete(shortcut) : setConfirmingDeleteId(shortcut.id)
                        }
                        disabled={busy}
                        data-testid="shortcut-delete"
                        aria-label={
                          confirming
                            ? `Confirm deleting shortcut ${shortcut.phrase}`
                            : `Delete shortcut ${shortcut.phrase}`
                        }
                        className={
                          confirming
                            ? 'ds-btn ds-btn-danger-solid ds-btn-sm'
                            : 'ds-btn ds-btn-secondary ds-btn-sm'
                        }
                      >
                        {confirming ? 'Confirm delete' : 'Delete'}
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )
      )}
    </section>
  )
}

export default memo(CustomShortcutsSection)
