import type { DesktopActionLogEntry } from '../state/actionLogStore'
import type { ClipboardUseEntry } from '../state/clipboardContextStore'
import type { EditorUseEntry } from '../state/editorContextStore'
import type { DocumentUseEntry } from '../state/documentContextStore'
import type { ScreenContext } from '../state/screenContextStore'
import { EDITOR_MAX_CHARS } from '../../../shared/editorTypes'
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
 *   editor reads     — the code behind "explain/review this" (10, memory only)
 *   document reads   — files read to answer a question (10, memory only)
 *   screen summaries — what the background watcher saw (40, memory only)
 *   proactive        — automatic suggestions and learned facts (25, on disk)
 *
 * Clearing an entry means clearing it at its source, which is why the
 * detailed sections below keep their own controls.
 */

export type PrivacyLogKind = 'action' | 'clipboard' | 'editor' | 'document' | 'screen' | 'proactive'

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
  /** Omitted by callers that have no editor history to show. */
  editor?: EditorUseEntry[]
  /** Omitted by callers that have no document history to show. */
  documents?: DocumentUseEntry[]
  screen: ScreenContext[]
  proactive: ProactiveLogEntry[]
}

export const PRIVACY_LOG_KIND_LABEL: Record<PrivacyLogKind, string> = {
  action: 'Desktop action',
  clipboard: 'Clipboard read',
  editor: 'Editor read',
  document: 'Document read',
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
export function privacyLogEntries({ actions, clipboard, editor = [], documents = [], screen, proactive }: PrivacyLogSources): PrivacyLogEntry[] {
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

  for (const entry of editor) {
    const what = entry.outcome === 'prepared'
      ? `Read ${entry.path || 'the file'}${entry.scope ? ` (${entry.scope})` : ''} from ${entry.editor} to ${entry.mode === 'review' ? 'review' : 'explain'} it`
      : entry.outcome === 'no-editor' ? `Looked for a code editor to ${entry.mode === 'review' ? 'review' : 'explain'} — none was focused`
      : entry.outcome === 'empty' ? `Found nothing to ${entry.mode === 'review' ? 'review' : 'explain'} in ${entry.editor}`
      : `Could not read ${entry.editor || 'the editor'} to ${entry.mode === 'review' ? 'review' : 'explain'} it`
    entries.push({
      id: `editor:${entry.id}`,
      kind: 'editor',
      at: entry.ts,
      title: `${what} — asked: “${entry.request}”`,
      detail: entry.outcome === 'prepared'
        ? `${entry.source === 'screen' ? 'Transcribed from one screenshot of the screen' : 'Read through the VS Code bridge'}; ${entry.truncated ? `the first ${EDITOR_MAX_CHARS} of ${entry.chars} characters were prepared` : `${entry.chars} character${entry.chars === 1 ? '' : 's'} were prepared`}. ${entry.preview ? `Preview: ${entry.preview}` : ''}`
        : 'Nothing was sent.',
      tone: entry.outcome === 'prepared' ? 'read' : entry.outcome === 'unavailable' ? 'failed' : 'automatic',
    })
  }

  for (const entry of documents) {
    const what = entry.outcome === 'prepared'
      ? `Read ${entry.name || 'a document'} to answer a question`
      : entry.outcome === 'declined'
      ? `Did not read ${entry.name || 'a document'} — it was not approved`
      : `Could not read ${entry.name || 'a document'}`
    entries.push({
      id: `document:${entry.id}`,
      kind: 'document',
      at: entry.ts,
      title: `${what} — asked: “${entry.request}”`,
      detail: entry.outcome === 'prepared'
        ? `${entry.via === 'voice' ? 'Asked for by voice' : entry.via === 'drop' ? 'Dropped onto the Control Center' : 'Chosen with the file picker'}; ${entry.truncated ? `part ${entry.chunk} of ${entry.chunks} of ${entry.chars} characters` : `${entry.chars} characters, the whole file`}. ${entry.preview ? `Preview: ${entry.preview}` : ''}`
        : 'Nothing was sent.',
      tone: entry.outcome === 'prepared' ? 'read' : entry.outcome === 'declined' ? 'blocked' : 'failed',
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
