/**
 * The clipboard, as context for exactly ONE answer.
 *
 * Two rules shape this contract and everything built on it:
 *
 *   1. It is read at the moment of a request that references it — never in
 *      the background, never on a timer, never to "keep context fresh".
 *   2. What is read is shown back to the user, and what is sent is capped, so
 *      a 4000-line copy-paste cannot quietly become a 4000-line prompt.
 *
 * The snapshot is classified in the main process, so an image or a file is
 * reported by kind alone — the renderer never receives bytes it cannot use,
 * and the user is told plainly rather than being sent garbage.
 */

export type ClipboardSnapshot =
  | { kind: 'text'; text: string }
  | { kind: 'image' }
  | { kind: 'file' }
  | { kind: 'other' }
  | { kind: 'empty' }
  | { kind: 'unavailable' }

/** How much of the clipboard is ever allowed into a prompt. ~1000 tokens. */
export const CLIPBOARD_MAX_CHARS = 4000
/** How much of it is shown back in Settings as "what was used". */
export const CLIPBOARD_PREVIEW_CHARS = 200

/** The part of the clipboard that is actually sent, and what it was cut down from. */
export interface ClipboardContext {
  /** Capped, ready to send. */
  text: string
  /** How many characters were on the clipboard before the cap. */
  chars: number
  /** True when something was dropped by the cap. */
  truncated: boolean
}

/** Single-line, short enough to show a person at a glance. */
export function clipboardPreview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > CLIPBOARD_PREVIEW_CHARS ? `${line.slice(0, CLIPBOARD_PREVIEW_CHARS - 1)}…` : line
}

/**
 * What goes into the prompt, notice first. The notice is part of the block on
 * purpose: a model that can see it was truncated will not invent the rest of a
 * stack trace it never received.
 */
export function clipboardPromptBlock(ctx: ClipboardContext): string {
  const head = ctx.truncated
    ? `[The user's clipboard — first ${CLIPBOARD_MAX_CHARS} of ${ctx.chars} characters. The rest was cut; never assume what it said.]`
    : `[The user's clipboard — ${ctx.chars} characters]`
  return `${head}\n${ctx.text}`
}

/** Re-apply the cap and the notice to whatever a client says it read. */
export function toClipboardContext(value: unknown): ClipboardContext | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { text?: unknown; chars?: unknown; truncated?: unknown }
  if (typeof raw.text !== 'string' || !raw.text) return null
  const chars = typeof raw.chars === 'number' && raw.chars >= raw.text.length ? Math.floor(raw.chars) : raw.text.length
  const text = raw.text.slice(0, CLIPBOARD_MAX_CHARS)
  const truncated = raw.truncated === true || chars > text.length
  return { text, chars, truncated }
}