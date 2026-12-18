import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useCustomShortcutStore } from '../../state/customShortcutStore'
import { useMacroStore } from '../../state/macroStore'
import { useQuickCommandStore } from '../../state/quickCommandStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'
import {
  describeShortcutTarget,
  executeCustomShortcut,
  filterCustomShortcutsForPalette,
  type CustomShortcut,
} from '../../services/customShortcuts'
import { filterQuickCommands, loadQuickCommandConfig, quickCommandLabel, runQuickCommand, syncQuickCommandHotkey, type QuickCommand } from '../../services/quickCommands'

/**
 * The quick-command palette: a small list of things Sentinel can do at once,
 * opened by the hotkey or by saying "quick command".
 *
 * It is a way IN, not a way around. Choosing an entry closes the palette and
 * hands the action to the normal action layer, where the permission switch
 * and — for a sensitive action, always — the Allow / Deny prompt still stand
 * between the choice and the PC. The palette is gone by then, so the prompt
 * is the only thing on screen and nothing can be clicked through it.
 *
 * Escape closes it and runs nothing.
 */

/** How long the result line stays up after the palette closes. */
const NOTICE_MS = 2600

/**
 * Connect the palette to the outside world, once: the global hotkey, and the
 * saved choice of commands. Pressing the hotkey only opens the palette — it
 * never runs anything — and does nothing until first-run setup is complete.
 */
export function useQuickCommandTriggers(): void {
  useEffect(() => {
    const off = window.senti?.onQuickCommand?.(() => {
      if (useSettingsStore.getState().setupCompleted) useQuickCommandStore.getState().setOpen(true)
    })
    // Outside Electron (e.g. Vite browser preview), let Ctrl+Shift+. open the palette directly.
    const onBrowserKeyDown = (event: KeyboardEvent) => {
      if (typeof window.senti?.onQuickCommand === 'function') return
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return
      if (event.code !== 'Period' && event.key !== '.' && event.key !== '>') return
      if (!useQuickCommandStore.getState().config.hotkey) return
      if (!useSettingsStore.getState().setupCompleted) return
      event.preventDefault()
      useQuickCommandStore.getState().setOpen(true)
    }
    window.addEventListener('keydown', onBrowserKeyDown)
    // Which commands are offered is saved here in the window; the main
    // process is told which key combinations it should own.
    const config = loadQuickCommandConfig()
    useQuickCommandStore.getState().setConfig(config)
    useCustomShortcutStore.getState().refresh()
    void syncQuickCommandHotkey(config.hotkey)
    return () => {
      window.removeEventListener('keydown', onBrowserKeyDown)
      off?.()
    }
  }, [])
}

type PaletteEntry =
  | {
      kind: 'quick'
      key: string
      dataCommand: string
      label: string
      detail: string
      command: QuickCommand
    }
  | {
      kind: 'shortcut'
      key: string
      dataCommand: string
      label: string
      detail: string
      shortcut: CustomShortcut
    }

export default function QuickCommandPalette() {
  useQuickCommandTriggers()
  const open = useQuickCommandStore((s) => s.open)
  const notice = useQuickCommandStore((s) => s.notice)
  const noticeSeq = useQuickCommandStore((s) => s.noticeSeq)
  const config = useQuickCommandStore((s) => s.config)
  const shortcuts = useCustomShortcutStore((s) => s.shortcuts)
  const macros = useMacroStore((s) => s.macros)
  const confirmQueue = useActionConfirmStore((s) => s.queueLength)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const running = useRef(false)
  /** True while this palette has made the HUD window clickable; it is given back when the palette closes. */
  const madeInteractive = useRef(false)
  const listId = useId()
  const titleId = useId()

  const entries = useMemo<PaletteEntry[]>(() => {
    const builtIn: PaletteEntry[] = filterQuickCommands(config, query).map((command) => ({
      kind: 'quick',
      key: command.id,
      dataCommand: command.id,
      label: quickCommandLabel(command),
      detail: command.detail,
      command,
    }))
    if (shortcuts.length === 0) return builtIn

    const { shortcuts: matchedShortcuts, exactMatchId } = filterCustomShortcutsForPalette(shortcuts, query, macros)
    const customEntries: PaletteEntry[] = matchedShortcuts.map((shortcut) => {
      const desc = describeShortcutTarget(shortcut.target, macros)
      const suffix = desc.missingMacro
        ? ' · Macro missing'
        : desc.sensitive
          ? ' · Always asks first'
          : ''
      return {
        kind: 'shortcut',
        key: `shortcut:${shortcut.id}`,
        dataCommand: `shortcut:${shortcut.id}`,
        label: shortcut.phrase,
        detail: `Custom shortcut · ${desc.label}${suffix}`,
        shortcut,
      }
    })

    if (!exactMatchId) return [...builtIn, ...customEntries]
    const exactEntry = customEntries.find((item) => item.kind === 'shortcut' && item.shortcut.id === exactMatchId)
    if (!exactEntry) return [...builtIn, ...customEntries]
    return [exactEntry, ...builtIn, ...customEntries.filter((item) => item !== exactEntry)]
  }, [config, query, shortcuts, macros])

  // Opening: show the window if it was hidden, and make the orb's window big
  // enough and clickable, because in HUD mode it is normally a 132px
  // click-through corner. The same call the confirmation prompt relies on.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setActive(0)
    const wake = useWakeStore.getState()
    if (wake.hidden) {
      useWakeStore.setState({ hidden: false })
      void window.senti?.restoreWindow?.()
    }
    try {
      // Every time, not only when the orb is dormant: this is what makes the
      // window accept keys and clicks, and closing below always undoes it.
      void window.senti?.setHudInteractive?.(true)
    } catch {
      // Outside the desktop app.
    }
    madeInteractive.current = true
    inputRef.current?.focus()
  }, [open])

  // Closing: give the window back — unless a confirmation prompt is now using
  // it — and shrink the orb again if the palette was what grew it.
  useEffect(() => {
    if (open || useActionConfirmStore.getState().queueLength > 0) return
    if (!madeInteractive.current) return
    madeInteractive.current = false
    try {
      void window.senti?.setHudInteractive?.(false)
      // Only the small, dormant orb shrinks; an open conversation keeps its place.
      if (useWakeStore.getState().state === 'listening') void window.senti?.hudHide?.()
    } catch {
      // Outside the desktop app.
    }
  }, [open, confirmQueue])

  // The result line goes away on its own.
  useEffect(() => {
    if (notice === null) return
    const timer = window.setTimeout(() => useQuickCommandStore.getState().clearNotice(), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [notice, noticeSeq])

  const choose = (entry: PaletteEntry) => {
    if (running.current) return
    running.current = true
    // Close first, then run: a prompt that follows must not sit under the
    // palette, and a second Enter must not start a second action.
    useQuickCommandStore.getState().setOpen(false)
    const runPromise =
      entry.kind === 'quick'
        ? runQuickCommand(entry.command.id, useQuickCommandStore.getState().config)
        : executeCustomShortcut(entry.shortcut, 'quick')
    void runPromise
      .then((outcome) => useQuickCommandStore.getState().showNotice(outcome.text))
      .catch(() => useQuickCommandStore.getState().showNotice('That command did not run.'))
      .finally(() => {
        running.current = false
      })
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      useQuickCommandStore.getState().setOpen(false)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (entries.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index + step + entries.length) % entries.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const entry = entries[active]
      if (entry) choose(entry)
      return
    }
    // One control, so Tab has nowhere useful to go: not into the Control
    // Center behind it, and not out to the desktop.
    if (event.key === 'Tab') event.preventDefault()
  }

  if (!open) {
    // The status region stays mounted while empty: one that appears together
    // with its text is not announced reliably.
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-5 flex justify-center px-4" data-testid="quick-command-notice">
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={`max-w-full truncate rounded-full border border-line-strong bg-bg-panel px-3.5 py-1.5 text-xs font-medium text-primary shadow-ds-elevated backdrop-blur-md ${notice ? '' : 'border-transparent bg-transparent px-0 py-0 shadow-none'}`}
        >
          {notice ?? ''}
        </div>
      </div>
    )
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="quick-command-palette"
      data-keep-open-on-escape
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm"
    >
      <div className="ds-shell w-full max-w-[384px] p-3 text-primary">
        <h2 id={titleId} className="sr-only">
          Quick commands
        </h2>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={entries.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={entries[active] ? `${listId}-${active}` : undefined}
          aria-label="Search quick commands"
          placeholder="Type a command…"
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete="off"
          data-testid="quick-command-input"
          className="w-full rounded-ds-md border border-line-strong bg-bg-ambient px-3 py-2 text-sm text-primary placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
        />
        <ul role="listbox" id={listId} aria-label="Commands" className="mt-2 max-h-[268px] overflow-y-auto">
          {entries.map((entry, index) => {
            const selected = index === active
            return (
              <li
                key={entry.key}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={selected}
                data-testid="quick-command-option"
                data-command={entry.dataCommand}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => choose(entry)}
                className={`cursor-pointer rounded-ds-md px-3 py-1.5 ${selected ? 'bg-bg-elevated' : ''}`}
              >
                <span className="block text-sm font-medium">{entry.label}</span>
                <span className="block truncate text-xs text-muted">{entry.detail}</span>
              </li>
            )
          })}
          {entries.length === 0 && (
            <li className="px-3 py-3 text-xs text-secondary">
              {query.trim() ? 'No quick command matches.' : 'No quick commands are switched on. Add some in Settings.'}
            </li>
          )}
        </ul>
        <p className="mt-2 border-t border-line pt-2 font-mono text-[0.6875rem] text-muted">
          ↑↓ choose · Enter run · Esc close
        </p>
      </div>
    </div>
  )
}
