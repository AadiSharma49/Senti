import { isSensitiveAction } from './actionPermissions'
import { runActionWithStatus } from './actions'
import { validateShortcutTarget, type CustomShortcut } from './shortcutMatcher'
import { useMacroStore } from '../state/macroStore'

/**
 * Shared execution pipeline for custom shortcuts.
 *
 * Reuses Sentinel's existing action dispatcher (`runActionWithStatus`) and
 * macro runner (`useMacroStore.getState().run`) directly — never a second
 * command router — so every permission switch, confirmation prompt, sensitive-
 * action gate, and desktop action log entry applies identically.
 */

const PRIVATE_SHORTCUT_ACTIONS = new Set<string>([
  'daily_briefing',
  'recent_changes',
  'search_conversations',
  'look_at_screen',
  'remember',
  'set_reminder',
  'read_document',
])

export interface CustomShortcutOutcome {
  text: string
  ran: boolean
  /** True when the reply contains personal local context and must stay out of LLM history. */
  private?: boolean
}

export async function executeCustomShortcut(
  shortcut: CustomShortcut,
  source: 'voice' | 'quick' = 'voice',
  signal?: AbortSignal,
): Promise<CustomShortcutOutcome> {
  const target = validateShortcutTarget(shortcut?.target)
  if (!target) {
    return {
      text: 'That shortcut points to an action Sentinel is not allowed to run.',
      ran: false,
    }
  }

  if (target.kind === 'macro') {
    let store = useMacroStore.getState()
    let macro = store.macros.find((m) => m.id === target.macroId)
    if (!macro && !store.loaded && typeof globalThis.window?.senti?.macroList === 'function') {
      await store.refresh()
      store = useMacroStore.getState()
      macro = store.macros.find((m) => m.id === target.macroId)
    }
    if (!macro) {
      return {
        text: `The macro "${target.macroName}" for this shortcut no longer exists. Update or delete the shortcut in Settings.`,
        ran: false,
      }
    }
    const result = await useMacroStore.getState().run(macro, signal)
    return {
      text: result.text,
      ran: result.status === 'completed',
    }
  }

  const { text, status } = await runActionWithStatus(
    { name: target.action, args: { ...target.args } },
    source,
    signal,
    source === 'quick' ? { requireConfirmation: isSensitiveAction(target.action) } : undefined,
  )

  return {
    text: text ?? 'That command is not available in this version of Sentinel.',
    ran: status === 'executed',
    ...(PRIVATE_SHORTCUT_ACTIONS.has(target.action) ? { private: true } : {}),
  }
}
