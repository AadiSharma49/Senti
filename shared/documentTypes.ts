/**
 * A local document, as context for exactly ONE answer.
 *
 * The shape follows the screen-context and clipboard prompt builders, and for
 * the same reason: what reaches the model is capped FIELD BY FIELD here, on
 * both sides of the wire, so a 900-page PDF cannot quietly become a 900-page
 * prompt and a token bill nobody agreed to.
 *
 * Three rules:
 *
 *   1. A file is read only when the user asked for THAT file and approved it.
 *      Never in the background, never on a timer, never "to keep context warm".
 *   2. Long documents are CHUNKED on line boundaries, and the chunk says which
 *      part of how many it is. The model is told what it did not receive, so it
 *      cannot invent the rest of a contract it never saw.
 *   3. Nothing is guessed. A file that cannot be read is reported by a stable
 *      code and answered with one plain sentence, not a confident summary.
 */

export type DocumentKind = 'pdf' | 'docx' | 'text' | 'markdown' | 'code'

/** How much of a document is ever allowed into one prompt. ~2000 tokens. */
export const DOCUMENT_MAX_CHARS = 8000
/** How much is shown back in Settings as "what was used". */
export const DOCUMENT_PREVIEW_CHARS = 200
/**
 * The largest file we will even open. Parsing a container needs the whole
 * thing in memory, so above this the honest answer is "too big", not a crash.
 */
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024

/** Extensions read out of the box, mapped to how they are parsed. */
export const DOCUMENT_EXTENSIONS: Record<string, DocumentKind> = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.txt': 'text',
  '.text': 'text',
  '.log': 'text',
  '.csv': 'text',
  '.tsv': 'text',
  '.rtf': 'text',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.ts': 'code',
  '.tsx': 'code',
  '.js': 'code',
  '.jsx': 'code',
  '.mjs': 'code',
  '.cjs': 'code',
  '.py': 'code',
  '.rb': 'code',
  '.go': 'code',
  '.rs': 'code',
  '.java': 'code',
  '.kt': 'code',
  '.c': 'code',
  '.h': 'code',
  '.cpp': 'code',
  '.hpp': 'code',
  '.cs': 'code',
  '.php': 'code',
  '.swift': 'code',
  '.sh': 'code',
  '.sql': 'code',
  '.json': 'code',
  '.yaml': 'code',
  '.yml': 'code',
  '.toml': 'code',
  '.xml': 'code',
  '.html': 'code',
  '.css': 'code',
  '.scss': 'code',
}

/** Plain-language name for a kind, for prompts and for what is said out loud. */
export const DOCUMENT_KIND_LABEL: Record<DocumentKind, string> = {
  pdf: 'PDF',
  docx: 'Word document',
  text: 'text file',
  markdown: 'Markdown file',
  code: 'source file',
}

export function documentKindOf(fileName: string): DocumentKind | null {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return null
  const ext = fileName.slice(dot).toLowerCase()
  return Object.prototype.hasOwnProperty.call(DOCUMENT_EXTENSIONS, ext) ? DOCUMENT_EXTENSIONS[ext] : null
}

/** What is actually sent, and what it was cut down from. */
export interface DocumentContext {
  /** File name only — never the full path, which is nobody's business but this PC's. */
  name: string
  kind: DocumentKind
  /** The capped chunk, ready to send. */
  text: string
  /** Characters in the whole document, before chunking. */
  chars: number
  /** Size of the file on disk. */
  bytes: number
  /** 1-based index of this chunk. */
  chunk: number
  /** How many chunks the whole document came to. */
  chunks: number
  /** True when this request does not carry the whole document. */
  truncated: boolean
}

/**
 * What the main process is asked to read, and what it answers.
 *
 * These live here rather than in `electron/` because the renderer, the preload
 * bridge and the server all need the same shape — the house rule for a payload
 * that crosses the wire.
 */
export interface DocumentReadRequest {
  /** `{ root, path }`, `'Documents/report.pdf'`, or a plain file name to find. */
  target?: unknown
  /** An absolute path from a drag-and-drop, accepted only inside a shared root. */
  droppedPath?: unknown
  /** 1-based part to return; out-of-range values are clamped, never guessed at. */
  chunk?: unknown
}

/** Stable failure codes. Each one has exactly one plain sentence in the UI. */
export type DocumentReadError =
  | 'empty'
  | 'path-traversal'
  | 'denied-root'
  | 'not-found'
  | 'not-file'
  | 'unsupported-type'
  | 'too-large'
  | 'unreadable'
  | 'empty-file'
  | 'corrupt'
  | 'encrypted'
  | 'no-text'
  | 'binary'

export type DocumentReadResult =
  | {
      ok: true
      name: string
      kind: DocumentKind
      /** Root key + relative path: enough to name the file, without a full path. */
      root: string
      relPath: string
      bytes: number
      chars: number
      text: string
      chunk: number
      chunks: number
      truncated: boolean
    }
  | { ok: false; error: DocumentReadError; name?: string; bytes?: number }

/** Single-line, short enough to show a person at a glance. */
export function documentPreview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > DOCUMENT_PREVIEW_CHARS ? `${line.slice(0, DOCUMENT_PREVIEW_CHARS - 1)}…` : line
}

/**
 * Split on line boundaries so a chunk never ends mid-sentence when it can help
 * it. A single line longer than the budget is the one case that must be cut
 * mid-line; that is reported by `truncated` like any other cut.
 */
export function chunkDocumentText(text: string, size = DOCUMENT_MAX_CHARS): string[] {
  if (text.length <= size) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > size) {
    const window = rest.slice(0, size)
    const lastBreak = window.lastIndexOf('\n')
    // Only honour a break that leaves a useful chunk; otherwise cut hard.
    const cut = lastBreak > size * 0.5 ? lastBreak + 1 : size
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) chunks.push(rest)
  return chunks
}

/**
 * Re-apply the cap and the shape to whatever a client says it read. The server
 * never trusts a client's idea of a bound: `text` is sliced again here, and a
 * payload with no usable text is refused rather than turned into a prompt.
 */
export function toDocumentContext(value: unknown): DocumentContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.text !== 'string' || !raw.text.trim()) return null
  const kind = typeof raw.kind === 'string' && Object.prototype.hasOwnProperty.call(DOCUMENT_KIND_LABEL, raw.kind)
    ? (raw.kind as DocumentKind)
    : null
  if (!kind) return null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : 'document'

  const text = raw.text.slice(0, DOCUMENT_MAX_CHARS)
  const positive = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback
  const chars = Math.max(text.length, positive(raw.chars, text.length))
  const bytes = positive(raw.bytes, 0)
  const chunks = positive(raw.chunks, 1)
  const chunk = Math.min(positive(raw.chunk, 1), chunks)
  return { name, kind, text, chars, bytes, chunk, chunks, truncated: chunks > 1 || chars > text.length }
}

/**
 * What goes into the prompt, notice first — the same convention as the screen
 * and clipboard blocks. A model that can see it holds part 2 of 9 will not
 * invent the conclusion of a report it was never shown.
 */
export function documentPromptBlock(ctx: DocumentContext): string {
  const label = DOCUMENT_KIND_LABEL[ctx.kind]
  const head = ctx.truncated
    ? `[The user's ${label} "${ctx.name}" — part ${ctx.chunk} of ${ctx.chunks}, ` +
      `${ctx.text.length} of ${ctx.chars} characters. The rest was NOT sent; never assume what it said. ` +
      'If the answer needs a part you cannot see, say so and tell them to ask for the next part.]'
    : `[The user's ${label} "${ctx.name}" — ${ctx.chars} characters, the whole file]`
  return `${head}\n${ctx.text}`
}
