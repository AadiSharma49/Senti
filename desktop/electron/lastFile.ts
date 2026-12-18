import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'
import { writeAtomic } from './backup'
import { isFileRootKey, type FileRootKey } from './pathSafety'
import type { RootDirectoryMap } from './desktopActions'
import { isSafeRelativePath } from '../../shared/validation'

/**
 * The last file Senti opened in its application, so "open last file" has
 * something to mean.
 *
 * It is stored as a root and a path RELATIVE to that root — never a full path
 * — because that is the only form the file layer accepts, and it is the form
 * that is re-checked on the way out: the quick command hands it back to the
 * same `open_file` path, where the allowed-root, traversal, symlink and
 * blocked-type checks all run again. Nothing here can open anything; it only
 * remembers and validates.
 *
 * The file is a convenience and is treated as untrusted when read back: a
 * value that is not a plain file inside an allowlisted root reads as "none".
 */

export interface LastOpenedFile {
  root: FileRootKey
  /** Path relative to the root, with `/` separators. */
  path: string
  label: string
}

/** Our own file is a few dozen bytes; anything much larger is not ours. */
const MAX_FILE_BYTES = 4096
const LABEL_MAX = 255

export class LastFileStore {
  private cached: LastOpenedFile | null | undefined

  constructor(private readonly options: { file: () => string }) {}

  /**
   * Remember the file at `fullPath`, which main has just resolved and opened
   * inside `root`. Best effort: a file that cannot be written is still
   * remembered for this session.
   */
  remember(fullPath: string, root: FileRootKey, roots: RootDirectoryMap): void {
    const base = roots[root]
    if (!base) return
    const rel = relative(base, fullPath)
    if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) return
    const value: LastOpenedFile = { root, path: rel.split(sep).join('/'), label: basename(fullPath) }
    if (!isLastOpenedFile(value)) return
    this.cached = value
    try {
      writeAtomic(this.options.file(), JSON.stringify(value))
    } catch {
      // Kept in memory; the next successful open tries again.
    }
  }

  /** The last file opened, or null when there is none (or the stored one is not valid). */
  current(): LastOpenedFile | null {
    if (this.cached !== undefined) return this.cached
    let value: LastOpenedFile | null = null
    try {
      const file = this.options.file()
      if (statSync(file).size <= MAX_FILE_BYTES) {
        value = asLastOpenedFile(JSON.parse(readFileSync(file, 'utf8')))
      }
    } catch {
      value = null
    }
    this.cached = value
    return value
  }
}

/** True when `raw` is a stored last-file record this build can hand back. */
export function isLastOpenedFile(raw: unknown): raw is LastOpenedFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const value = raw as Record<string, unknown>
  if (typeof value.root !== 'string' || !isFileRootKey(value.root)) return false
  if (typeof value.path !== 'string' || !value.path || value.path.includes(':') || !isSafeRelativePath(value.path)) return false
  if (typeof value.label !== 'string' || !value.label || value.label.length > LABEL_MAX) return false
  // The record must agree with itself: the label is the last segment of the path.
  return value.label === value.path.split('/').pop()
}

export function asLastOpenedFile(raw: unknown): LastOpenedFile | null {
  return isLastOpenedFile(raw) ? { root: raw.root, path: raw.path, label: raw.label } : null
}
