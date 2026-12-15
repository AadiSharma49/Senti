import { lookAtScreen } from './vision'
import { authorizeAction, type ActionSource } from './actionConsent'
import { recordActionAttempt, type ActionAttemptStatus } from '../state/actionLogStore'
import { useEditorContextStore } from '../state/editorContextStore'
import { useSettingsStore } from '../state/settingsStore'
import { clipboardReference } from './clipboardContext'
import {
  EDITOR_CONTEXT_COMMAND,
  EDITOR_MAX_CHARS,
  capText,
  detectEditorWindow,
  editorPreview,
  editorTarget,
  parseEditorBridgeReply,
  type EditorBridgeReply,
  type EditorContext,
  type EditorMode,
  type EditorScope,
  type EditorSource,
  type EditorWindow,
} from '../../../shared/editorTypes'

/**
 * Editor-aware "explain this" / "review this".
 *
 * The request itself decides whether the editor is read — never a timer, never
 * the background watcher. Which editor is focused comes from the same
 * foreground-window probe the rest of Sentinel uses (title bar and process
 * name only). The text then comes from one of two places, in order:
 *
 *   1. the paired VS Code extension, when it is on and connected: the exact
 *      selection, or the file when nothing is selected;
 *   2. otherwise one on-demand look at the screen, transcribed — clearly
 *      marked as a transcription wherever it is used.
 *
 * Neither happens without its permission, and every attempt is recorded in the
 * action log (file name and counts, never the code) with an in-memory preview
 * in Settings — the same trail as clipboard and screen reads.
 */

export type EditorReference = 'code' | 'file' | 'selection' | 'this'
export type EditorUseOutcome = 'prepared' | 'empty' | 'unavailable' | 'no-editor' | 'declined'
export type EditorUnavailableReason = 'no-permission' | 'no-file-open' | 'bridge-offline' | 'screen-failed'

export interface EditorIntent {
  mode: EditorMode
  /** What in the request pointed at the editor. */
  reference: EditorReference
  /** True when the request named code, a file or a selection — not just "this". */
  explicit: boolean
}

export type EditorUse =
  | { kind: 'none' }
  | { kind: 'declined'; text: string }
  | { kind: 'no-editor' }
  | { kind: 'unavailable'; editor: string; reason: EditorUnavailableReason }
  | { kind: 'empty'; editor: string; mode: EditorMode }
  | ({ kind: 'text' } & EditorContext)

const READ_ACTION = 'read_editor_context'
const SOURCE: ActionSource = 'voice'

// --- What in the request points at the editor ----------------------------

const REVIEW =
  /\b(?:review|critique|code review|feedback on|what(?:'s| is) wrong with|find (?:the )?(?:bugs?|issues?|problems?|mistakes?) (?:in|with)|spot (?:the )?(?:bugs?|issues?))\b/i
const EXPLAIN =
  /^(?:please |hey(?: senti)?[,.!]? |senti[,.!]? )*(?:(?:can|could|would|will) you |help me )?(?:explain|walk me through|what does|what do|what is|what's|whats|how does|how do|describe|break down|tell me (?:what|how)|make sense of|understand)\b/i
/** Naming the thing in the editor, rather than pointing at it with "this". */
const NAMED =
  /\b(?:code|function|method|class|component|hook|selection|selected|snippet|script|module|logic|regex|algorithm)\b|\b(?:explain\w*|review\w*|walk me through) (?:this|that|the|my) file\b/i
const DEMONSTRATIVE = /\b(?:this|that|it|these|those)\b/i
/** An instruction to DO something, which is not a request to understand it. */
const ACTING =
  /\b(?:open|close|delete|remove|play|turn off|send|copy|paste|move|rename|kill|quit|stop|start|launch|install|uninstall|save|email|print|share|upload|download|clear|erase|replace)\b/i
const NEGATED =
  /\b(?:do not|don'?t|never|no need to|not|without)\s+(?:\w+\s+){0,3}?(?:explain\w*|review\w*|read\w*|look(?:ing)? at|us(?:e|ing)|touch(?:ing)|access\w*)\b/i

/**
 * Does this request ask Sentinel to explain or review what is in the editor?
 * null means no — and no means the editor is not touched. Pure and
 * synchronous, so the accepted and rejected phrasings can be tested directly.
 */
export function editorIntent(raw: string): EditorIntent | null {
  const text = raw.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  if (!text || NEGATED.test(text) || ACTING.test(text)) return null
  // The clipboard has its own route: "explain the clipboard", "review what I copied".
  const clip = clipboardReference(raw)
  if (clip === 'clipboard' || clip === 'copy') return null

  const mode: EditorMode | null = REVIEW.test(text) ? 'review' : EXPLAIN.test(text) ? 'explain' : null
  if (!mode) return null
  const named = NAMED.test(text)
  if (!named && !DEMONSTRATIVE.test(text)) return null
  const reference: EditorReference = /selection|selected/i.test(text)
    ? 'selection'
    : /file/i.test(text) ? 'file' : named ? 'code' : 'this'
  return { mode, reference, explicit: named }
}

// --- The one read --------------------------------------------------------

/** Asked of the vision model when the extension cannot supply the text. */
export const TRANSCRIBE_QUESTION =
  'Transcribe the code that is visible in the editor on this screen, exactly as written and ' +
  'without commentary. If the file name is visible, start with a line "File: <name>". ' +
  'If no code is readable, reply only with NO_CODE_VISIBLE.'

async function focusedEditor(): Promise<EditorWindow | null> {
  try {
    return detectEditorWindow((await window.senti?.activeWindow?.(false)) ?? null)
  } catch {
    return null
  }
}

/** Apply the desktop cap to a bridge reply and shape it as the context to send. */
function fromBridge(reply: EditorBridgeReply, intent: EditorIntent, editor: string): EditorContext {
  const capped = capText(reply.text)
  return {
    mode: intent.mode,
    editor,
    path: reply.path,
    language: reply.language,
    scope: reply.scope,
    startLine: reply.startLine,
    endLine: reply.endLine,
    // Count from what the editor held, not from what survived two caps.
    chars: Math.max(reply.chars, capped.chars),
    truncated: reply.truncated || capped.truncated,
    text: capped.text,
    source: 'bridge',
  }
}

/** A transcription carries no line numbers and may be wrong; say both. */
function fromScreen(transcript: string, intent: EditorIntent, editor: EditorWindow): EditorContext | null {
  const lines = transcript.trim().split('\n')
  const file = /^file:\s*(.+)$/i.exec(lines[0] ?? '')?.[1]?.trim()
  const body = (file ? lines.slice(1) : lines).join('\n').trim()
  if (!body || /^no_code_visible$/i.test(body)) return null
  const capped = capText(body)
  return {
    mode: intent.mode,
    editor: editor.name,
    path: (file || editor.file).slice(0, 260),
    language: '',
    scope: 'file',
    startLine: null,
    endLine: null,
    chars: capped.chars,
    truncated: capped.truncated,
    text: capped.text,
    source: 'screen',
  }
}

type Unavailable = Extract<EditorUse, { kind: 'unavailable' }>

const unavailable = (editor: string, reason: EditorUnavailableReason): Unavailable => ({ kind: 'unavailable', editor, reason })

/** Read the editor for this request, once, only after authorization. */
export async function editorForRequest(raw: string, signal?: AbortSignal): Promise<EditorUse> {
  const intent = editorIntent(raw)
  if (!intent) return { kind: 'none' }

  const editor = await focusedEditor()
  if (signal?.aborted) return { kind: 'none' }
  // Without an editor in front, a request that named code has an honest
  // answer; a bare "this" may mean something else, so the turn carries on.
  if (!editor) return intent.explicit ? noteNoEditor(raw, intent) : { kind: 'none' }

  const perms = useSettingsStore.getState().permissions
  const target = `${editor.name} (${editor.file || 'no file'})`
  const amount = `send up to ${EDITOR_MAX_CHARS} characters of it to answer`

  // 1. The paired extension: the exact text. Falls through when it cannot.
  if (perms.codeBridge && typeof window.senti?.codeBridgeRequest === 'function') {
    const denied = await authorizeAction({
      action: READ_ACTION, source: SOURCE, target: editor.name, auditTarget: target, signal,
      summary: `Read the selected code — or the visible part of the file — from ${editor.name} and ${amount}?`,
    })
    if (signal?.aborted) return { kind: 'none' }
    if (denied) return { kind: 'declined', text: denied }
    const res = await window.senti.codeBridgeRequest(EDITOR_CONTEXT_COMMAND, {})
    if (signal?.aborted) return { kind: 'none' }
    const reply = res?.ok ? parseEditorBridgeReply(res.text) : null
    if (reply) return prepared(raw, intent, fromBridge(reply, intent, editor.name))
    if (/no active file editor/i.test(res?.text ?? '')) return noteUnavailable(raw, intent, unavailable(editor.name, 'no-file-open'))
  }

  // 2. One look at the screen. Only with the screen permission, and only
  //    when the extension did not answer.
  if (perms.seeScreen && typeof window.senti?.screenshotGrab === 'function') {
    const denied = await authorizeAction({
      action: 'look_at_screen', source: SOURCE, target: 'Screen', auditTarget: target, signal,
      summary: `Look at the screen once to read the code visible in ${editor.name} and ${amount}?`,
    })
    if (signal?.aborted) return { kind: 'none' }
    if (denied) return { kind: 'declined', text: denied }
    const result = await lookAtScreen(TRANSCRIBE_QUESTION, signal)
    if (signal?.aborted) return { kind: 'none' }
    if (result.revoked) return noteUnavailable(raw, intent, unavailable(editor.name, 'no-permission'))
    const context = result.ok ? fromScreen(result.text, intent, editor) : null
    if (context) return prepared(raw, intent, context)
    return noteUnavailable(raw, intent, unavailable(editor.name, 'screen-failed'))
  }

  return noteUnavailable(raw, intent, unavailable(editor.name,
    perms.codeBridge && typeof window.senti?.codeBridgeRequest === 'function' ? 'bridge-offline' : 'no-permission'))
}

// --- What it says, and what is recorded ----------------------------------

/** The local answer when the editor could not be used as context. null means "carry on with the model". */
export function editorReply(use: EditorUse): string | null {
  switch (use.kind) {
    case 'none':
    case 'text':
      return null
    case 'declined':
      return `${use.text} I didn't read your editor or send anything from it.`
    case 'no-editor':
      return "I don't see a code editor focused right now. Click into the file in your editor and ask again."
    case 'empty':
      return use.mode === 'review'
        ? 'That file is empty — there is nothing to review yet.'
        : 'That file is empty — there is nothing to explain yet.'
    case 'unavailable':
      switch (use.reason) {
        case 'no-file-open':
          return `${use.editor} is focused, but no file is open in its editor. Open the file and ask again.`
        case 'bridge-offline':
          return `${use.editor} is focused, but I couldn't read the file from it — the VS Code bridge isn't connected for this workspace. Pair it under Settings → Use the VS Code bridge, or turn on “Look at my screen when I ask”.`
        case 'no-permission':
          return `I can see ${use.editor} is focused, but I'm not allowed to read it. Turn on “Use the VS Code bridge” (and pair this workspace) or “Look at my screen when I ask” in Settings.`
        case 'screen-failed':
          return `I looked at ${use.editor} but couldn't make out the code well enough to answer. Select the code and ask again, or pair the VS Code bridge in Settings.`
      }
  }
}

/** What is sent to the model — only ever for text that was actually read. */
export function editorContext(use: EditorUse): EditorContext | null {
  return use.kind === 'text' ? use : null
}

function note(
  request: string,
  intent: EditorIntent,
  outcome: EditorUseOutcome,
  part: {
    status: ActionAttemptStatus
    editor: string
    /** What the durable audit entry names; never the code itself. */
    target: string
    outcomeText: string
    path?: string
    source?: EditorSource
    scope?: EditorScope
    chars?: number
    truncated?: boolean
    preview?: string
  },
): void {
  const { id, ts, status } = recordActionAttempt({
    action: READ_ACTION,
    label: intent.mode === 'review' ? 'Review editor code' : 'Explain editor code',
    target: part.target,
    source: SOURCE,
    status: part.status,
    outcome: part.outcomeText,
  })
  useEditorContextStore.getState().push({
    id, ts, status,
    mode: intent.mode,
    reference: intent.reference,
    request: request.trim().slice(0, 160),
    editor: part.editor,
    path: part.path ?? '',
    source: part.source ?? null,
    scope: part.scope ?? null,
    outcome,
    chars: part.chars ?? 0,
    truncated: part.truncated ?? false,
    preview: part.preview ?? '',
  })
}

function noteNoEditor(request: string, intent: EditorIntent): EditorUse {
  note(request, intent, 'no-editor', {
    status: 'executed', editor: '', target: 'No editor focused',
    outcomeText: 'Checked the focused window: no code editor. Nothing was read or sent.',
  })
  return { kind: 'no-editor' }
}

function noteUnavailable(request: string, intent: EditorIntent, use: Unavailable): EditorUse {
  const nothing = 'Nothing was sent.'
  const outcomeText = use.reason === 'no-file-open' ? `${use.editor} was focused with no file open. ${nothing}`
    : use.reason === 'bridge-offline' ? `${use.editor} was focused but the VS Code bridge did not answer. ${nothing}`
    : use.reason === 'no-permission' ? `Reading ${use.editor} is not allowed by the current permissions. ${nothing}`
    : `Looked at ${use.editor} but the code could not be read from the screen. ${nothing}`
  note(request, intent, 'unavailable', {
    status: use.reason === 'screen-failed' ? 'failed' : 'executed',
    editor: use.editor, target: use.editor, outcomeText,
  })
  return use
}

/** Text was read: cap it, record what and how much, and hand it to the turn. */
function prepared(request: string, intent: EditorIntent, context: EditorContext): EditorUse {
  const where = `${context.editor}, ${editorTarget(context)}`
  if (!context.text.trim()) {
    note(request, intent, 'empty', {
      status: 'executed', editor: context.editor, target: where,
      outcomeText: `${context.scope === 'selection' ? 'The selection' : 'The file'} was empty. Nothing was sent.`,
    })
    return { kind: 'empty', editor: context.editor, mode: intent.mode }
  }
  const via = context.source === 'bridge' ? 'Read from the editor through the VS Code bridge.' : 'Transcribed from one screenshot of the screen.'
  note(request, intent, 'prepared', {
    status: 'executed', editor: context.editor, target: where,
    outcomeText: context.truncated
      ? `${via} Prepared the first ${EDITOR_MAX_CHARS} of ${context.chars} characters of the ${context.scope} for this request.`
      : `${via} Prepared ${context.chars} character${context.chars === 1 ? '' : 's'} of the ${context.scope} for this request.`,
    path: context.path, source: context.source, scope: context.scope, chars: context.chars,
    truncated: context.truncated, preview: editorPreview(context.text),
  })
  return { kind: 'text', ...context }
}
