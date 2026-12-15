/**
 * Code from the user's VS Code editor, as context for exactly ONE answer.
 *
 * Three rules shape this contract and everything built on it:
 *
 *   1. It is read at the moment of a request that points at the editor — never
 *      in the background, never on a timer, never to "keep context fresh".
 *   2. What is sent is capped, and the cap is never applied by slicing code:
 *      a payload that is too large is replaced by a STRUCTURAL summary
 *      (declaration lines only), never by a body cut off mid-function.
 *   3. Nothing is invented. A payload with neither usable code nor usable
 *      structure is refused, so the caller can say plainly that it has no
 *      editor context instead of answering from a guess.
 */

export type EditorContextScope = 'selection' | 'file'

/** How much real code is ever allowed into a prompt. ~1500 tokens. */
export const EDITOR_CODE_MAX_CHARS = 6000
/** How much structure is ever allowed into a prompt. */
export const EDITOR_OUTLINE_MAX_CHARS = 6000

/** The part of the editor that is actually sent, and what it was cut down from. */
export interface EditorContext {
  scope: EditorContextScope
  /** Workspace-relative path of the file the code came from. */
  path: string
  languageId?: string
  /** 1-based, inclusive. */
  startLine: number
  endLine: number
  lines: number
  /** How many characters the real code had before any cap. */
  chars: number
  /** The real code. Present only when all of it fitted the cap — never a slice. */
  code?: string
  /** Declaration-only structure. Present only when the code was too large to send. */
  outline?: string
  /** True when structure was sent instead of code. */
  structured: boolean
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * Re-apply the cap and the shape rules to whatever a client (or the paired
 * extension) says it read. Over-cap code is DROPPED, not truncated: the result
 * carries structure instead, and `null` means "nothing usable was supplied".
 */
export function toEditorContext(value: unknown): EditorContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.v !== 1) return null
  const scope: EditorContextScope | null = raw.scope === 'selection' || raw.scope === 'file' ? raw.scope : null
  if (!scope) return null
  if (typeof raw.path !== 'string' || !raw.path.trim()) return null
  const path = raw.path.trim().slice(0, 400)

  const startLine = positiveInt(raw.startLine, 1)
  const endLine = Math.max(startLine, positiveInt(raw.endLine, startLine))
  const lines = positiveInt(raw.lines, endLine - startLine + 1)
  const code = typeof raw.code === 'string' ? raw.code : undefined
  const outline = typeof raw.outline === 'string' ? raw.outline : undefined
  const chars = typeof raw.chars === 'number' && Number.isFinite(raw.chars) && raw.chars >= 0
    ? Math.floor(raw.chars)
    : code?.length ?? 0

  const base = {
    scope,
    path,
    ...(typeof raw.languageId === 'string' && raw.languageId.trim() ? { languageId: raw.languageId.trim().slice(0, 40) } : {}),
    startLine,
    endLine,
    lines,
    chars,
  }

  // Real code, and all of it — a slice cut mid-function is never sent.
  if (code !== undefined && code.length > 0 && code.length <= EDITOR_CODE_MAX_CHARS) {
    return { ...base, code, structured: false }
  }
  // Too large: structure only, still capped.
  if (outline !== undefined && outline.trim().length > 0 && outline.length <= EDITOR_OUTLINE_MAX_CHARS) {
    return { ...base, outline, structured: true }
  }
  return null
}

/**
 * What goes into the prompt, notice first. The notice is part of the block on
 * purpose: a model that can see it was given structure rather than code will
 * not invent the bodies it was never shown.
 */
export function editorContextPromptBlock(ctx: EditorContext): string {
  const where = ctx.scope === 'selection'
    ? `the user's selection in ${ctx.path}, lines ${ctx.startLine}–${ctx.endLine}`
    : `the file ${ctx.path} open in the user's editor, lines ${ctx.startLine}–${ctx.endLine}`
  const head = `[Real code from the user's VS Code editor — ${where}, ${ctx.chars} characters${ctx.languageId ? `, ${ctx.languageId}` : ''}]`
  if (ctx.structured) {
    return (
      `${head}\n` +
      '[Too large to send in full, so this is its STRUCTURE: declaration lines only, no bodies. ' +
      'Say so if they ask about something you cannot see, and never invent code you were not shown.]\n' +
      ctx.outline
    )
  }
  return `${head}\n${ctx.code}`
}
