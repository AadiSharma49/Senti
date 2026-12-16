import * as fs from 'node:fs'
import path from 'node:path'
import {
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MAX_CHARS,
  chunkDocumentText,
  documentKindOf,
  type DocumentKind,
  type DocumentReadError,
  type DocumentReadRequest,
  type DocumentReadResult,
} from '../../shared/documentTypes'
import { verifyRealPathInside, resolveRevealTarget, type FsAdapter, type RootDirectoryMap } from './desktopActions'
import { FILE_ROOT_KEYS } from './pathSafety'
import { DocumentTextError, docxText, pdfText, plainText } from './documentText'

/**
 * Reading ONE local document the user asked about, inside the folders they
 * already share with Sentinel.
 *
 * Path safety is not re-implemented here: every target goes through the same
 * `resolveRevealTarget` / `verifyRealPathInside` pair that `open_file` and the
 * remote file host use, so traversal, absolute paths, UNC shares, unknown roots
 * and symlink escapes are refused by code that is already tested. What this
 * adds is the document-specific part: a type allowlist, a byte ceiling, parsing
 * that fails as a code rather than an exception, and chunking.
 *
 * Consent is NOT here. Main is told to read only after the renderer has asked
 * the user about this specific file — see services/documentContext.ts.
 */

export type { DocumentReadError, DocumentReadRequest, DocumentReadResult } from '../../shared/documentTypes'

interface DocumentFs extends FsAdapter {
  lstatSync(p: string): ReturnType<FsAdapter['lstatSync']> & { size: number }
  readFileSync(p: string): Buffer
}

const fail = (error: DocumentReadError, extra: { name?: string; bytes?: number } = {}): DocumentReadResult =>
  ({ ok: false, error, ...extra })

/**
 * A dropped file arrives as an absolute path, which the voice path deliberately
 * refuses. It is accepted here ONLY by proving it lives inside one of the
 * shared roots and then re-entering the normal relative-path check, so a drop
 * can never widen what Sentinel is allowed to read.
 */
function resolveDropped(
  raw: unknown,
  roots: RootDirectoryMap,
  io: DocumentFs,
): { root: string; relPath: string; fullPath: string } | DocumentReadError {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 400 || /[\u0000-\u001F\u007F]/.test(raw)) return 'empty'
  const dropped = path.resolve(raw.trim())
  if (!path.isAbsolute(dropped)) return 'empty'

  let real: string
  try {
    // Do not follow a link to decide containment; the leaf must be a real file.
    if (io.lstatSync(dropped).isSymbolicLink()) return 'path-traversal'
    real = path.resolve(io.realpathSync(dropped))
  } catch {
    return 'not-found'
  }

  for (const key of FILE_ROOT_KEYS) {
    const base = roots[key]
    if (!base) continue
    let realBase: string
    try {
      realBase = path.resolve(io.realpathSync(base))
    } catch {
      continue
    }
    const withSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep
    if (!real.startsWith(withSep)) continue
    const relPath = path.relative(realBase, real)
    const checked = verifyRealPathInside(base, relPath, io)
    if (typeof checked === 'string') return checked === 'not-found' ? 'not-found' : 'path-traversal'
    if (checked.kind !== 'file') return 'not-file'
    return { root: key, relPath: relPath.split(path.sep).join('/'), fullPath: checked.fullPath }
  }
  return 'denied-root'
}

/** Bytes → text for one kind. Every parser failure is a coded error. */
function extract(buf: Buffer, kind: DocumentKind): string {
  switch (kind) {
    case 'pdf':
      return pdfText(buf)
    case 'docx':
      return docxText(buf)
    default:
      return plainText(buf)
  }
}

export function readDocument(
  request: DocumentReadRequest,
  roots: RootDirectoryMap,
  io: DocumentFs = fs as unknown as DocumentFs,
): DocumentReadResult {
  let located: { root: string; relPath: string; fullPath: string }
  let name: string

  try {
    if (request.droppedPath !== undefined) {
      const dropped = resolveDropped(request.droppedPath, roots, io)
      if (typeof dropped === 'string') return fail(dropped)
      located = dropped
      name = path.basename(dropped.fullPath)
    } else {
      const resolved = resolveRevealTarget(request.target, roots, io)
      if (!resolved.ok) {
        // `not-directory` is the folder resolver's word for the same thing, and
        // `blocked-type` is its word for a type we will not read.
        return fail(
          resolved.error === 'not-directory' ? 'not-file'
          : resolved.error === 'blocked-type' ? 'unsupported-type'
          : resolved.error,
        )
      }
      if (resolved.kind !== 'file') return fail('not-file', { name: resolved.label })
      const base = roots[resolved.root]
      located = {
        root: resolved.root,
        relPath: base ? path.relative(base, resolved.fullPath).split(path.sep).join('/') : resolved.label,
        fullPath: resolved.fullPath,
      }
      name = path.basename(resolved.fullPath)
    }
  } catch {
    return fail('unreadable')
  }

  const kind = documentKindOf(name)
  if (!kind) return fail('unsupported-type', { name })

  let bytes: number
  let buf: Buffer
  try {
    const st = io.lstatSync(located.fullPath)
    if (st.isSymbolicLink() || !st.isFile()) return fail('not-file', { name })
    bytes = st.size
    if (bytes > DOCUMENT_MAX_BYTES) return fail('too-large', { name, bytes })
    if (bytes === 0) return fail('empty-file', { name, bytes })
    buf = io.readFileSync(located.fullPath)
  } catch {
    return fail('unreadable', { name })
  }

  let text: string
  try {
    text = extract(buf, kind)
  } catch (error) {
    if (error instanceof DocumentTextError) {
      // A decompression bomb is an oversized file, whatever its size on disk.
      return fail(error.code === 'too-large' ? 'too-large' : error.code, { name, bytes })
    }
    return fail('unreadable', { name, bytes })
  }
  if (!text.trim()) return fail('empty-file', { name, bytes })

  const parts = chunkDocumentText(text, DOCUMENT_MAX_CHARS)
  const asked = typeof request.chunk === 'number' && Number.isFinite(request.chunk) ? Math.floor(request.chunk) : 1
  const chunk = Math.min(Math.max(asked, 1), parts.length)
  return {
    ok: true,
    name,
    kind,
    root: located.root,
    relPath: located.relPath,
    bytes,
    chars: text.length,
    text: parts[chunk - 1],
    chunk,
    chunks: parts.length,
    truncated: parts.length > 1,
  }
}
