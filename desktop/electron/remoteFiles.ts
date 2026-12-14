import * as fs from 'node:fs'
import path from 'node:path'
import { verifyRealPathInside, type FsAdapter, type RootDirectoryMap } from './desktopActions'
import { isFileRootKey } from './pathSafety'

const MAX_LIST_ITEMS = 500
/** Bigger files need chunking, which this deliberately doesn't do yet. */
const MAX_SERVE_BYTES = 15 * 1024 * 1024

interface RemoteFileFs extends FsAdapter {
  lstatSync(p: string): ReturnType<FsAdapter['lstatSync']> & { size: number; mtimeMs: number }
  readFileSync(p: string): Buffer
}

function safeResolve(rootKey: string, relPath: string, roots: RootDirectoryMap, io: RemoteFileFs) {
  const base = isFileRootKey(rootKey) ? roots[rootKey] : undefined
  if (!base) throw new Error('Not allowed')

  const resolved = verifyRealPathInside(base, relPath, io)
  if (typeof resolved === 'string') throw new Error('Not allowed')
  return resolved
}

export function listRemoteFolder(rootKey: string, relPath: string, roots: RootDirectoryMap, io: RemoteFileFs = fs) {
  const resolved = safeResolve(rootKey, relPath, roots, io)
  if (resolved.kind !== 'directory') throw new Error('Not a folder')

  const entries = io.readdirSync(resolved.fullPath, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
    .slice(0, MAX_LIST_ITEMS)
  const items: { name: string; dir: boolean; size: number; modified: number }[] = []
  for (const entry of entries) {
    try {
      // Do not follow a link for metadata, even if the directory entry looked regular.
      const st = io.lstatSync(path.join(resolved.fullPath, entry.name))
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) continue
      items.push({ name: entry.name, dir: st.isDirectory(), size: st.size, modified: st.mtimeMs })
    } catch {
      // Removed or unreadable entry — skip.
    }
  }
  items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
  return { root: rootKey, relPath, items }
}

export function readRemoteFile(rootKey: string, relPath: string, roots: RootDirectoryMap, io: RemoteFileFs = fs) {
  const resolved = safeResolve(rootKey, relPath, roots, io)
  if (resolved.kind !== 'file') throw new Error('Not a file')

  const st = io.lstatSync(resolved.fullPath)
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('Not a file')
  if (st.size > MAX_SERVE_BYTES) throw new Error('File is too large to send (15 MB limit)')
  const data = io.readFileSync(resolved.fullPath)
  return { name: path.basename(resolved.fullPath), size: st.size, base64: data.toString('base64') }
}
