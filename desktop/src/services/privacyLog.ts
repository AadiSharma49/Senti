import type { DesktopActionLogEntry } from '../state/actionLogStore'
import type { ClipboardUseEntry } from '../state/clipboardContextStore'
import type { ScreenContext } from '../state/screenContextStore'
import type { ProactiveLogEntry } from '../../../shared/proactiveTypes'

/**
 * The privacy log — one chronological answer to "what did Sentinel read, run,
 * or decide on this PC?".
 *
 * It invents no new records and keeps nothing of its own. It merges the
 * local records that already exist, each with the retention it already has:
 *
 *   desktop actions  — the durable audit (25 entries, on disk)
 *   clipboard reads  — request, outcome and a short preview (10, memory only)
 *   screen summaries — what the background watcher saw (40, memory only)
 *   proactive        — automatic suggestions and learned facts (25, on disk)
 *
 * Clearing an entry means clearing it at its source, which is why the
 * detailed sections below keep their own controls.
 */

export type PrivacyLogKind = 'action' | 'clipboard' | 'screen' | 'proactive'

export type PrivacyLogTone = 'ok' | 'read' | 'blocked' | 'failed' | 'automatic'

export interface PrivacyLogEntry {
  /** Stable across renders: `<kind>:<source id>`. */
  id: string
  kind: PrivacyLogKind
  at: number
  /** One line saying what this was. */
  title: string
  /** The outcome, preview or reason. */
  detail: string
  tone: PrivacyLogTone
}

export interface PrivacyLogSources {
  actions: DesktopActionLogEntry[]
  clipboard: ClipboardUseEntry[]
  screen: ScreenContext[]
  proactive: ProactiveLogEntry[]
}

export const PRIVACY_LOG_KIND_LABEL: Record<PrivacyLogKind, string> = {
  action: 'Desktop action',
  clipboard: 'Clipboard read',
  screen: 'Screen read',
  proactive: 'Automatic',
}

const TONE: Record<PrivacyLogTone, { badge: string; dot: string }> = {
  ok: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  read: { badge: 'ds-badge-accent', dot: 'bg-accent' },
  blocked: { badge: 'ds-badge-danger', dot: 'bg-status-danger' },
  failed: { badge: 'ds-badge-warning', dot: 'bg-status-warning' },
  automatic: { badge: 'ds-badge-neutral', dot: 'bg-line-strong' },
}

export const privacyLogToneClass = (tone: PrivacyLogTone) => TONE[tone]

const CLIPBOARD_OUTCOME: Record<ClipboardUseEntry['outcome'], string> = {
  prepared: 'Text prepared as context for that request.',
  empty: 'The clipboard was empty — nothing was used.',
  image: 'An image — only text can be used, so nothing was.',
  file: 'A file — only text can be used, so nothing was.',
  other: 'Not usable text — nothing was used.',
  unavailable: 'The clipboard could not be read.',
}

const quote = (text: string) => `“${text.trim()}”`

/** Merge every local record into one list, newest first. */
export function privacyLogEntries({ actions, clipboard, screen, proactive }: PrivacyLogSources): PrivacyLogEntry[] {
  const entries: PrivacyLogEntry[] = []

  for (const entry of actions) {
    const target = entry.target.trim()
    entries.push({
      id: `action:${entry.id}`,
      kind: 'action',
      at: entry.ts,
      title: `${entry.label}${target ? ` — ${target}` : ''}`,
      detail: entry.outcome,
      tone: entry.status === 'executed' ? 'ok' : entry.status === 'rejected' ? 'blocked' : 'failed',
    })
  }

  for (const entry of clipboard) {
    entries.push({
      id: `clipboard:${entry.id}`,
      kind: 'clipboard',
      at: entry.ts,
      title: `Read the clipboard for ${quote(entry.request)}`,
      detail: `${CLIPBOARD_OUTCOME[entry.outcome] ?? CLIPBOARD_OUTCOME.other}${entry.preview ? ` Preview: ${entry.preview}` : ''}`,
      tone: 'read',
    })
  }

  // Screen observations carry no id; the timestamp plus position is stable
  // for as long as the observation is in the rolling window.
  screen.forEach((ctx, index) => {
    entries.push({
      id: `screen:${ctx.ts}:${index}`,
      kind: 'screen',
      at: ctx.ts,
      title: `Read the screen${ctx.label ? ` — ${ctx.label}` : ''}`,
      detail: [ctx.summary, ctx.apps.length ? `Apps: ${ctx.apps.join(', ')}` : ''].filter(Boolean).join(' '),
      tone: 'read',
    })
  })

  for (const entry of proactive) {
    entries.push({
      id: `proactive:${entry.id}`,
      kind: 'proactive',
      at: entry.at,
      title: entry.text,
      detail: entry.reason,
      tone: 'automatic',
    })
  }

  // Newest first; equal timestamps keep a stable source order.
  return entries.sort((a, b) => b.at - a.at)
}
