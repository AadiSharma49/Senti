import {
  CLIPBOARD_MAX_CHARS,
  clipboardPreview,
  type ClipboardContext,
  type ClipboardSnapshot,
} from '../../../shared/clipboardTypes'
import { recordActionAttempt, type ActionAttemptStatus } from '../state/actionLogStore'
import { useClipboardContextStore } from '../state/clipboardContextStore'
import { authorizeAction, recheckActionAuthorization } from './actionConsent'

/**
 * Clipboard-aware quick context: "I just copied this error — what's wrong?"
 *
 * Only the current request can trigger a read. An explicit request for
 * clipboard contents provides intent; an ambiguous "this" always needs
 * confirmation. There's no background read and only one route to the bridge.
 *
 * The action log records the outcome without private content; Settings shows
 * an in-memory preview linked to the same audit entry.
 */

/** What in the request pointed at the clipboard. */
export type ClipboardReference = 'clipboard' | 'copy' | 'this'

type ClipboardRead =
  | ({ kind: 'text'; reference: ClipboardReference } & ClipboardContext)
  | { kind: 'empty' | 'image' | 'file' | 'other' | 'unavailable'; reference: ClipboardReference }

export type ClipboardUse =
  | { kind: 'none' }
  | { kind: 'declined'; reference: ClipboardReference }
  | ClipboardRead

const CLIPBOARD_ACTION = 'use_clipboard'

// --- What in the request points at the clipboard ------------------------

/**
 * Talking about clipboard SYNC rather than its contents — "sync my clipboard",
 * "is my clipboard on". Those are settings talk, not a request for content.
 */
const NOT_A_CONTENT_REQUEST =
  /\b(?:sync|syncing|synchroni[sz](?:e|ed|ing)|sharing|share|between (?:my|the) devices|password|permission|settings?|toggle|turn (?:it |that )?(?:on|off)|enable|disable)\b/i

const CLIPBOARD_WORD = /\bclipboard\b/i
const CLIPBOARD_CONTENT = /^(?:(?:please|(?:can|could|would|will) you) )?(?:(?:read|inspect|check|use|explain|review|summari[sz]e|translat(?:e)|analy[sz]e) (?:the (?:contents|text) (?:of|in) )?(?:my|the) clipboard(?: for [^?!;.]+)?|(?:show|tell) me (?:what(?: is|'s) in |the (?:contents|text) (?:of|in) )?(?:my|the) clipboard|what(?: is|'s) (?:currently |now )?(?:in|on) (?:my|the) clipboard|what does (?:my|the) clipboard (?:say|contain))(?: please)?[.!?]*$/i

// An opt-out wins over a mention, and over the fallback to a bare "this".
// Tie negation to reading/using content so "why isn't this working?" can still ask.
const NEGATED_USE =
  /\b(?:do not|don'?t|never|no|not|without|avoid|stop)\s+(?:\w+\s+){0,4}?(?:read(?:ing)?|us(?:e|ing)|access(?:ing)?|look(?:ing)? at|inspect(?:ing)?|check(?:ing)?|touch(?:ing)?|send(?:ing)?|past(?:e|ing)|includ(?:e|ing)|explain(?:ing)?|summari[sz](?:e|ing)|analy[sz](?:e|ing)|translat(?:e|ing))\b/i
const OMIT_CLIPBOARD =
  /\b(?:no|not|without|not from|instead of|ignore|skip|omit|leave out|exclude)\s+(?:(?:my|the|this|that) )?(?:clipboard|(?:copied|pasted) (?:text|content)|what(?:ever)? (?:i|we|you) (?:just )?(?:copied|cut|pasted))\b|\bleave (?:my |the )?clipboard (?:alone|untouched)\b/i

/**
 * "What I just copied" and its cousins. Each pattern needs a copy verb AND
 * something pointing at the copied thing — so "I copied the file yesterday" (a
 * statement) and "what should I copy next?" (a request for instructions) do
 * not read anything.
 */
const COPY_MENTIONS = [
  // what I just copied · what did you paste
  /\b(?:what|which|whatever)\b[^?!.]{0,40}?\b(?:i|you|we)\s+(?:just\s+)?(?:copied|cut|pasted)\b/i,
  // what did I copy · what have we pasted
  /\b(?:what|which)\s+(?:did|have|was)\s+(?:i|you|we)\s+(?:just\s+)?(?:copy|copied|paste|pasted|cut|cutting)\b/i,
  // the error I copied · that link I just copied · something we pasted
  /\b(?:what|which|this|that|these|those|the|my|something|anything|stuff)\s+(?:\w+\s+){0,3}?(?:i|we|you)\s+(?:just\s+)?(?:copied|cut|pasted)\b/i,
]

/** Pointing at something without naming it: "explain this", "what's that?". */
const DEMONSTRATIVE = /\b(?:this|that|these|those)\b/i

/** An attempt to understand it. The utterance has to OPEN like one. */
const ASKING =
  /^(?:what|why|how|where|when|who|which|is|are|was|were|does|do|did|can|could|would|should|will|explain|describe|tell(?: me)?|show(?: me)?|help(?: me)?|look(?: at)?|translate|summar\w*|review|check|fix|debug|understand|decode|analyse|analyze|figure out|i\s+(?:do\s+)?n['o]t\s+understand)\b/i

/** "This is broken", "that doesn't work" — asking about it, stated as much. */
const OBSERVED = /^(?:this|that)\s+(?:is|has|doesn|won|can|keeps|looks|seems|stopped|failed)\b/i

/**
 * A demonstrative aimed at something on screen or on disk rather than at a
 * copy: "summarise this document", "what is this file". Those are questions
 * about the machine, and there is nothing here to read. Named things that were
 * copied are still caught above — "this document I copied" is a copy mention.
 */
const ON_SCREEN =
  /\b(?:this|that|these|those)\s+(?:computer|pc|laptop|document|file|folder|page|window|screen|tab|app|application|website|site|email|repo|project|drive|browser|desktop|editor|image|photo|picture|video)\b/i

/**
 * An instruction to DO something, which is not a request for content. Any
 * where in the utterance: "can you close this window" must not read anything,
 * and neither must "explain this then open it" (the second half is a task).
 */
const ACTING =
  /\b(?:open|close|delete|remove|play|turn off|send|copy|paste|move|rename|kill|quit|stop|start|launch|install|uninstall|save|email|print|share|upload|download|clear|erase|replace)\b/i

/**
 * Does this request reference the clipboard? null means no — and no means the
 * clipboard is not touched. Pure and synchronous, so the whole table of
 * accepted and rejected phrasings can be tested directly.
 */
export function clipboardReference(raw: string): ClipboardReference | null {
  const text = raw.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  if (!text) return null
  if (NOT_A_CONTENT_REQUEST.test(text) || NEGATED_USE.test(text) || OMIT_CLIPBOARD.test(text)) return null
  if (CLIPBOARD_WORD.test(text)) return CLIPBOARD_CONTENT.test(text) ? 'clipboard' : null
  if (COPY_MENTIONS.some((pattern) => pattern.test(text))) return 'copy'
  if (DEMONSTRATIVE.test(text) && !ON_SCREEN.test(text) && !ACTING.test(text) && (ASKING.test(text) || OBSERVED.test(text)))
    return 'this'
  return null
}

// --- The one read ------------------------------------------------------

async function readSnapshot(): Promise<ClipboardSnapshot> {
  try {
    const inspect = window.senti?.clipboardInspect
    if (typeof inspect !== 'function') return { kind: 'unavailable' }
    const snapshot = await inspect()
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.kind !== 'string') return { kind: 'unavailable' }
    return snapshot
  } catch {
    return { kind: 'unavailable' }
  }
}

function cap(text: string, reference: ClipboardReference): Extract<ClipboardRead, { kind: 'text' }> {
  const chars = text.length
  const truncated = chars > CLIPBOARD_MAX_CHARS
  return { kind: 'text', reference, text: truncated ? text.slice(0, CLIPBOARD_MAX_CHARS) : text, chars, truncated }
}

/** Read the clipboard for this request, once, only after authorization. */
export async function clipboardForRequest(raw: string, signal?: AbortSignal): Promise<ClipboardUse> {
  const reference = clipboardReference(raw)
  if (!reference) return { kind: 'none' }

  const rejection = await authorizeAction({
    action: CLIPBOARD_ACTION,
    source: 'voice',
    target: 'Clipboard',
    summary: `Read the clipboard and allow up to ${CLIPBOARD_MAX_CHARS} characters of text to be sent with this request?`,
    requireConfirmation: reference === 'this',
    signal,
  })
  const check = () => recheckActionAuthorization({ action: CLIPBOARD_ACTION, source: 'voice', auditTarget: 'Clipboard', signal })
  if (rejection !== null || check()) return { kind: 'declined', reference }

  const snapshot = await readSnapshot()
  if (signal?.aborted && check()) return { kind: 'declined', reference }
  const use: ClipboardRead = snapshot.kind === 'text' ? cap(snapshot.text, reference) : { kind: snapshot.kind, reference }

  note(raw, use)
  return use
}

// --- What it says, and what is recorded --------------------------------

export const EMPTY_CLIPBOARD_REPLY = 'Your clipboard is empty — copy something and ask me again.'

/**
 * The local answer when the clipboard could not be used as context. null
 * means "carry on with the model", which is right for text (it becomes
 * context) and for an empty clipboard behind a bare "this" — there the honest
 * answer is about the screen, not about an empty clipboard.
 */
export function clipboardReply(use: ClipboardUse): string | null {
  switch (use.kind) {
    case 'none':
    case 'text':
      return null
    case 'declined':
      return "I didn't read your clipboard or send anything from it."
    case 'empty':
      return use.reference === 'this' ? null : EMPTY_CLIPBOARD_REPLY
    case 'image':
      return "I can't read that from the clipboard yet — I can only use text you've copied, not images."
    case 'file':
      return "I can't read a file from the clipboard yet — copy its text and ask me again."
    case 'other':
      return "I can't read what's on the clipboard right now — it isn't text."
    case 'unavailable':
      return "I couldn't read your clipboard just now."
  }
}

/** What is sent to the model — only ever for text that was actually read. */
export function clipboardContext(use: ClipboardUse): ClipboardContext | null {
  if (use.kind !== 'text') return null
  return { text: use.text, chars: use.chars, truncated: use.truncated }
}

function target(use: ClipboardRead): string {
  switch (use.kind) {
    case 'text':
      return `${use.chars} character${use.chars === 1 ? '' : 's'} of text`
    case 'empty':
      return 'Empty clipboard'
    case 'image':
      return 'Image (not read)'
    case 'file':
      return 'File (not read)'
    case 'other':
      return 'Non-text (not read)'
    case 'unavailable':
      return 'Clipboard (not read)'
  }
}

function outcome(use: ClipboardRead): string {
  switch (use.kind) {
    case 'text':
      return use.truncated
        ? `Prepared the first ${CLIPBOARD_MAX_CHARS} of ${use.chars} characters of clipboard text as context for this request.`
        : `Prepared ${use.chars} characters of clipboard text as context for this request.`
    case 'empty':
      return 'Read the clipboard for this answer — it was empty, so nothing was used.'
    case 'image':
      return 'An image was on the clipboard. Only text can be used; nothing was sent.'
    case 'file':
      return 'A file was on the clipboard. Only text can be used; nothing was sent.'
    case 'other':
      return 'The clipboard held something that is not text. Nothing was sent.'
    case 'unavailable':
      return 'The clipboard could not be read. Nothing was sent.'
  }
}

/** Empty is a successful inspection; unreadable or unsupported content isn't usable. */
function statusFor(use: ClipboardRead): ActionAttemptStatus {
  switch (use.kind) {
    case 'text':
    case 'empty':
      return 'executed'
    default:
      return 'failed'
  }
}

/**
 * The visible half: an audit entry in the action log (what happened, how much,
 * never the content) and the full preview in the Settings history, which holds
 * it in memory only and can be cleared.
 */
function note(request: string, use: ClipboardRead): void {
  const { id, ts, status } = recordActionAttempt({
    action: CLIPBOARD_ACTION,
    label: 'Use clipboard',
    target: target(use),
    source: 'voice',
    status: statusFor(use),
    outcome: outcome(use),
  })

  useClipboardContextStore.getState().push({
    id,
    ts,
    status,
    reference: use.reference,
    request: request.trim().slice(0, 160),
    outcome: use.kind === 'text' ? 'prepared' : use.kind,
    chars: use.kind === 'text' ? use.chars : 0,
    truncated: use.kind === 'text' ? use.truncated : false,
    preview: use.kind === 'text' ? clipboardPreview(use.text) : '',
  })
}