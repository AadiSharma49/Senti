import {
  DOCUMENT_EXTENSIONS,
  DOCUMENT_KIND_LABEL,
  DOCUMENT_MAX_CHARS,
  documentPreview,
  toDocumentContext,
  type DocumentContext,
  type DocumentReadError,
  type DocumentReadResult,
} from '../../../shared/documentTypes'
import { recordActionAttempt, useActionLogStore, type ActionAttemptStatus } from '../state/actionLogStore'
import { useDocumentContextStore, type DocumentUseOutcome } from '../state/documentContextStore'
import { authorizeAction, recheckActionAuthorization, type ActionSource } from './actionConsent'
import { parseReminderCommand } from './reminderParse'

/**
 * "Read this file and tell me what it says."
 *
 * A document is read only when the user asked for THAT file, and only after
 * they have approved that file — every time, whether or not the optional
 * "ask before running desktop actions" setting is on. Nothing is read in the
 * background, and nothing is read twice for one question.
 *
 * The bytes never reach the renderer: main resolves the path inside the folders
 * the user already shares, parses it, and returns one capped chunk. What is
 * sent is capped again on the server, exactly like screen and clipboard
 * context, so a 900-page PDF cannot become a 900-page prompt.
 *
 * Every attempt is recorded in the action log (name, counts, outcome — never
 * the contents) with an in-memory preview in Settings, the same trail as
 * clipboard, editor and screen reads.
 */

export const DOCUMENT_ACTION = 'read_document'

export type DocumentVia = 'voice' | 'drop' | 'picker'

export interface DocumentIntent {
  /** What the user named: a path, a root-relative path, or a file name. */
  target: string
  /** 1-based part; > 1 only when they asked to continue. */
  chunk: number
}

export type DocumentUse =
  | { kind: 'none' }
  /** They asked to read a file but did not say which. */
  | { kind: 'needs-file' }
  | { kind: 'declined'; text: string }
  | { kind: 'unavailable'; error: DocumentReadError; name: string }
  /**
   * The document is nested rather than spread: `DocumentContext.kind` is the
   * file type, and flattening it would overwrite this discriminant.
   */
  | { kind: 'prepared'; context: DocumentContext }

// --- What in the request points at a document ---------------------------

const EXTENSIONS = Object.keys(DOCUMENT_EXTENSIONS).map((ext) => ext.slice(1)).join('|')
const EXTENSION_IN_TEXT = new RegExp(`\\.(?:${EXTENSIONS})\\b`, 'i')

/** Words that end a file name when walking backwards from its extension. */
const NAME_STOP = new Set([
  'a', 'an', 'the', 'my', 'this', 'that', 'these', 'those', 'file', 'files', 'document', 'documents',
  'doc', 'called', 'named', 'read', 'summarize', 'summarise', 'summary', 'explain', 'review', 'describe',
  'in', 'at', 'from', 'of', 'on', 'to', 'and', 'please', 'can', 'could', 'would', 'will', 'you', 'me',
  'what', 'whats', "what's", 'does', 'do', 'say', 'says', 'is', 'are', 'about', 'go', 'through', 'up',
  'for', 'check', 'scan', 'analyse', 'analyze', 'tell', 'look', 'open', 'it', 'its', 'contents',
])

const READ_ASK =
  /^(?:please |hey(?: senti)?[,.!]? |senti[,.!]? )*(?:(?:can|could|would|will) you |help me )?(?:read|summar\w*|explain|review|describe|go through|walk me through|look at|check|analy[sz]e|scan|digest|brief me on|tell me about|what|whats|what's|how)\b/i

/** Another surface's command, or an instruction to DO something with the file. */
const NOT_A_READ =
  /\b(?:clipboard|copied|pasted|screen|screenshot|active file|workspace|git status|diagnostics|remind me|reminder|timer|alarm)\b/i
const ACTING =
  /\b(?:open|launch|run|execute|delete|remove|erase|rename|move|copy|paste|send|email|upload|share|print|save|edit|write|replace|zip|unzip|convert)\b/i
const NEGATED =
  /\b(?:do not|don'?t|never|no need to|not|without)\s+(?:\w+\s+){0,3}?(?:read\w*|summar\w*|open\w*|look(?:ing)? at|us(?:e|ing)|touch(?:ing)|access\w*)\b/i

/** "keep reading", "next part" — only meaningful after a chunked read. */
const CONTINUE =
  /^(?:please )?(?:keep|continue|carry on)(?: reading| going)?(?: the (?:file|document))?$|^(?:read (?:the )?)?next (?:part|chunk|page|section)$|^more of (?:it|that|the (?:file|document))$/i

/**
 * The file name inside an utterance, or null.
 *
 * Walks back from a recognised extension over file-name-shaped words, stopping
 * at "my", "the", "file" and friends, so "summarize my quarterly report.pdf"
 * yields "quarterly report.pdf" and not "summarize my quarterly report.pdf".
 */
export function documentNameIn(raw: string): string | null {
  const text = raw.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  const ext = EXTENSION_IN_TEXT.exec(text)
  if (!ext) return null
  const words = text.slice(0, ext.index).split(' ')
  const parts: string[] = []
  for (let i = words.length - 1; i >= 0 && parts.length < 8; i--) {
    const word = words[i]
    if (!word) continue
    const bare = word.replace(/[.,!?;:]+$/, '')
    if (!bare || NAME_STOP.has(bare.toLowerCase())) break
    if (!/^[\w.\-()[\]/\\]+$/.test(bare)) break
    parts.unshift(bare)
  }
  if (!parts.length) return null
  return `${parts.join(' ')}${ext[0]}`.trim().slice(0, 300)
}

/**
 * Does this request ask for a document to be read? null means no — and no means
 * no file is touched. Pure and synchronous, so the phrasings can be tested
 * directly.
 */
export function documentIntent(raw: string): DocumentIntent | null {
  const text = raw.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  if (!text || NEGATED.test(text) || NOT_A_READ.test(text) || ACTING.test(text)) return null
  // A reminder that happens to mention reading something is still a reminder.
  if (parseReminderCommand(raw)) return null
  if (!READ_ASK.test(text)) return null
  const target = documentNameIn(raw)
  return target ? { target, chunk: 1 } : null
}

/** True when the user asked to read a file but never said which one. */
export function wantsADocument(raw: string): boolean {
  const text = raw.toLowerCase().replace(/\s+/g, ' ').trim()
  if (NEGATED.test(text) || NOT_A_READ.test(text) || ACTING.test(text)) return false
  return /^(?:please )?(?:read|summari[sz]e|summarise|summarize|explain|review) (?:this|that|the|my|a) (?:file|document|pdf|doc|docx)\b/.test(text)
}

/** The last chunked read, so "keep reading" knows what to continue. */
let lastChunked: { target: string; chunk: number; chunks: number } | null = null

export function resetDocumentFollowUp(): void {
  lastChunked = null
}

/** "keep reading" / "next part" → the next part of the last document, if any. */
export function documentFollowUp(raw: string): DocumentIntent | null {
  const text = raw.toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trim()
  if (!CONTINUE.test(text) || !lastChunked) return null
  if (lastChunked.chunk >= lastChunked.chunks) return null
  return { target: lastChunked.target, chunk: lastChunked.chunk + 1 }
}

// --- The one read --------------------------------------------------------

const NOTHING_SENT = 'Nothing was sent.'

/** One plain sentence per way a file cannot be read. Never a stack trace. */
export const DOCUMENT_ERROR_REPLY: Record<DocumentReadError, string> = {
  empty: 'Tell me which file to read — say its name, like "report.pdf", or drop it onto the Control Center.',
  'path-traversal': "I can only read files inside your own folders, and that path points outside them. Nothing was read.",
  'denied-root':
    'I can only read files in your Desktop, Documents, Downloads, Pictures, Videos and Music folders. Move it there and ask again.',
  'not-found': "I couldn't find that file in your folders. Check the name and ask again.",
  'not-file': "That's a folder, not a file. Tell me which file inside it to read.",
  'unsupported-type':
    "I can't read that kind of file yet — I can read PDF, Word (.docx), text, Markdown and source files.",
  'too-large':
    "That file is too big for me to open safely. Split it, or send me the part you want summarized.",
  unreadable: "I couldn't open that file — it may be locked by another program or not allowed to me. Nothing was sent.",
  'empty-file': 'That file is empty, so there is nothing to summarize.',
  corrupt: "That file looks damaged, so I couldn't read it. Try re-saving or re-downloading it.",
  encrypted: 'That file is password-protected, so I can\'t read it. Remove the password and ask again.',
  'no-text':
    "There's no readable text in that file — it looks like scanned pages or images. I can't read text out of pictures yet.",
  binary: "That file isn't text, so there's nothing for me to read out of it.",
}

/** Distinct, specific, and honest about what was not read. */
export function documentReply(use: DocumentUse): string | null {
  switch (use.kind) {
    case 'none':
    case 'prepared':
      return null
    case 'needs-file':
      return DOCUMENT_ERROR_REPLY.empty
    case 'declined':
      return `${use.text} I didn't read the file or send anything from it.`
    case 'unavailable':
      return use.name && use.error === 'not-found'
        ? `I couldn't find "${use.name}" in your folders. Check the name and ask again.`
        : DOCUMENT_ERROR_REPLY[use.error]
  }
}

/** What is sent to the model — only ever text that was actually read. */
export function documentContext(use: DocumentUse): DocumentContext | null {
  return use.kind === 'prepared' ? toDocumentContext(use.context) : null
}

interface ReadOptions {
  request: string
  via: DocumentVia
  target?: unknown
  droppedPath?: unknown
  chunk?: number
  signal?: AbortSignal
  source?: ActionSource
}

/**
 * Consent, then one read, then the audit entry. Shared by the voice path, the
 * drop zone, the file picker and the model tool, so there is exactly one place
 * where a file can be read and exactly one gate in front of it.
 */
export async function readDocumentForTurn(options: ReadOptions): Promise<DocumentUse> {
  const { request, via, signal, source = 'voice' } = options
  const named = typeof options.target === 'string' ? options.target : ''
  const label = named || (via === 'voice' ? 'the file you asked about' : 'the file you chose')

  // ALWAYS per-file, never inherited from a previous approval: reading a
  // document sends its contents off this PC, which is the user's decision each
  // time, not a standing permission.
  const denied = await authorizeAction({
    action: DOCUMENT_ACTION,
    source,
    target: label,
    summary: `Read "${label}" and send up to ${DOCUMENT_MAX_CHARS} characters of it to answer this question?`,
    requireConfirmation: true,
    signal,
  })
  const check = () => recheckActionAuthorization({ action: DOCUMENT_ACTION, source, auditTarget: label, signal })
  const blocked = denied ?? check()
  if (blocked !== null) {
    noteDeclined(request, via, named)
    return { kind: 'declined', text: blocked }
  }

  const bridge = window.senti?.documentRead
  if (typeof bridge !== 'function') {
    return noteFailure(request, via, named, 'unreadable')
  }

  let result: DocumentReadResult | null = null
  try {
    result = await bridge({
      ...(options.target !== undefined ? { target: options.target } : {}),
      ...(options.droppedPath !== undefined ? { droppedPath: options.droppedPath } : {}),
      ...(options.chunk !== undefined ? { chunk: options.chunk } : {}),
    })
  } catch {
    result = null
  }
  // A revoked permission or an ended turn must not use what came back.
  const interrupted = check()
  if (interrupted !== null) {
    noteDeclined(request, via, named)
    return { kind: 'declined', text: interrupted }
  }

  if (!result || typeof result.ok !== 'boolean') return noteFailure(request, via, named, 'unreadable')
  if (!result.ok) return noteFailure(request, via, result.name || named, result.error)

  const context = toDocumentContext(result)
  if (!context) return noteFailure(request, via, result.name, 'empty-file')

  const via_ = via === 'voice' ? 'Asked for by voice.' : via === 'drop' ? 'Dropped onto the Control Center.' : 'Chosen with the file picker.'
  note(request, via, 'prepared', {
    status: 'executed',
    name: context.name,
    kind: context.kind,
    outcomeText: context.truncated
      ? `${via_} Prepared part ${context.chunk} of ${context.chunks} (${context.text.length} of ${context.chars} characters) for this request.`
      : `${via_} Prepared ${context.chars} characters of ${DOCUMENT_KIND_LABEL[context.kind]} for this request.`,
    chars: context.chars,
    chunk: context.chunk,
    chunks: context.chunks,
    truncated: context.truncated,
    preview: documentPreview(context.text),
  })
  // Only a chunked read can be continued, and only by name.
  lastChunked = context.truncated && named ? { target: named, chunk: context.chunk, chunks: context.chunks } : null
  return { kind: 'prepared', context }
}

/** The voice path: match, then read the named file — or say which is missing. */
export async function documentForRequest(raw: string, signal?: AbortSignal): Promise<DocumentUse> {
  const followUp = documentFollowUp(raw)
  if (followUp) {
    return readDocumentForTurn({ request: raw, via: 'voice', target: followUp.target, chunk: followUp.chunk, signal })
  }
  const intent = documentIntent(raw)
  if (intent) {
    return readDocumentForTurn({ request: raw, via: 'voice', target: intent.target, chunk: intent.chunk, signal })
  }
  return wantsADocument(raw) ? { kind: 'needs-file' } : { kind: 'none' }
}

// --- What is recorded ----------------------------------------------------

function note(
  request: string,
  via: DocumentVia,
  outcome: DocumentUseOutcome,
  part: {
    status: ActionAttemptStatus
    name: string
    kind: DocumentUseEntryKind
    outcomeText: string
    chars?: number
    chunk?: number
    chunks?: number
    truncated?: boolean
    preview?: string
  },
): void {
  const { id, ts, status } = recordActionAttempt({
    action: DOCUMENT_ACTION,
    label: 'Read a document',
    // The file name is what the user needs to see; the contents never go here.
    target: part.name.slice(0, 160),
    source: via === 'voice' ? 'voice' : 'local',
    status: part.status,
    outcome: part.outcomeText,
  })
  useDocumentContextStore.getState().push({
    id, ts, status,
    request: request.trim().slice(0, 160),
    name: part.name,
    kind: part.kind,
    outcome,
    via,
    chars: part.chars ?? 0,
    chunk: part.chunk ?? 0,
    chunks: part.chunks ?? 0,
    truncated: part.truncated ?? false,
    preview: part.preview ?? '',
  })
}

type DocumentUseEntryKind = DocumentContext['kind'] | null

/**
 * A refusal is already in the durable log — the consent gate audited it before
 * returning. Link the in-memory history entry to THAT entry instead of writing
 * a second one, so one attempt is never two rows in the action log.
 */
function noteDeclined(request: string, via: DocumentVia, name: string): void {
  const gate = useActionLogStore.getState().entries[0]
  if (!gate) return
  useDocumentContextStore.getState().push({
    id: gate.id,
    ts: gate.ts,
    status: gate.status,
    request: request.trim().slice(0, 160),
    name,
    kind: null,
    outcome: 'declined',
    via,
    chars: 0,
    chunk: 0,
    chunks: 0,
    truncated: false,
    preview: '',
  })
}

function noteFailure(request: string, via: DocumentVia, name: string, error: DocumentReadError): DocumentUse {
  note(request, via, 'failed', {
    status: 'failed',
    name,
    kind: null,
    outcomeText: `${name || 'The file'} could not be read (${error}). ${NOTHING_SENT}`,
  })
  return { kind: 'unavailable', error, name }
}
