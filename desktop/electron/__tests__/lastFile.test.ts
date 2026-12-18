import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LastFileStore, isLastOpenedFile } from '../lastFile'

/**
 * What "open last file" remembers. The question is not "did it write a file"
 * but "can anything come out of it that the file layer would not have let in":
 * the store only ever hands back an allowlisted folder and a path inside it.
 */

let dir: string
let roots: { documents: string; downloads: string }
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'senti-last-file-'))
  roots = { documents: join(dir, 'Documents'), downloads: join(dir, 'Downloads') }
  file = join(dir, 'userData', 'last-file.json')
  mkdirSync(dirname(file), { recursive: true })
  for (const folder of Object.values(roots)) mkdirSync(folder, { recursive: true })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('starts with no file, and reads as none when the record is missing or unreadable', () => {
  expect(new LastFileStore({ file: () => file }).current()).toBeNull()
  writeFileSync(file, '{not json')
  expect(new LastFileStore({ file: () => file }).current()).toBeNull()
})

it('remembers a file opened inside an allowlisted root, as that root plus a path relative to it', () => {
  const store = new LastFileStore({ file: () => file })
  store.remember(join(roots.documents, 'work', 'report.pdf'), 'documents', roots)
  expect(store.current()).toEqual({ root: 'documents', path: 'work/report.pdf', label: 'report.pdf' })
  // It survives the store, so it is there after a restart.
  expect(new LastFileStore({ file: () => file }).current()).toEqual({ root: 'documents', path: 'work/report.pdf', label: 'report.pdf' })
  expect(JSON.parse(readFileSync(file, 'utf8'))).not.toContain(roots.documents)
})

it('replaces the previous file, so "last" means last', () => {
  const store = new LastFileStore({ file: () => file })
  store.remember(join(roots.documents, 'a.txt'), 'documents', roots)
  store.remember(join(roots.downloads, 'b.txt'), 'downloads', roots)
  expect(store.current()).toMatchObject({ root: 'downloads', path: 'b.txt' })
})

it('ignores a path that is not inside the root it is claimed to be in', () => {
  const store = new LastFileStore({ file: () => file })
  store.remember(join(dir, 'elsewhere', 'secret.txt'), 'documents', roots)
  store.remember(roots.documents, 'documents', roots)
  expect(store.current()).toBeNull()
  expect(() => readFileSync(file)).toThrow()
})

it('still remembers for this session when the file cannot be written, and never throws', () => {
  // A file sits where a folder is needed, so creating the record fails.
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'occupied')
  const store = new LastFileStore({ file: () => join(blocker, 'last-file.json') })
  store.remember(join(roots.downloads, 'b.txt'), 'downloads', roots)
  expect(store.current()).toMatchObject({ root: 'downloads', path: 'b.txt' })
})

it('reads a stored record back only when it is a plain file inside an allowlisted root', () => {
  const record = (value: unknown) => writeFileSync(file, JSON.stringify(value))
  const store = () => new LastFileStore({ file: () => file }).current()
  const good = { root: 'documents', path: 'work/report.pdf', label: 'report.pdf' }
  record(good)
  expect(store()).toEqual(good)

  // A field this version does not know is dropped, not trusted.
  record({ ...good, fullPath: 'C:/Users/me/Documents/work/report.pdf' })
  expect(store()).toEqual(good)

  // Every other way a hand-edited record could try to point somewhere else.
  for (const bad of [
    { ...good, root: 'c' },
    { ...good, root: 'desktop', path: '../../Windows/System32/config/SAM', label: 'SAM' },
    { ...good, path: 'C:/Users/me/Documents/x.txt', label: 'x.txt' },
    { ...good, path: '\\\\server\\share\\x.txt', label: 'x.txt' },
    { ...good, path: '' },
    { ...good, label: 'something-else.pdf' },
    ['documents', 'report.pdf'],
    'report.pdf',
    null,
  ]) {
    expect(isLastOpenedFile(bad), JSON.stringify(bad)).toBe(false)
    record(bad)
    expect(store(), JSON.stringify(bad)).toBeNull()
  }
})

it('refuses a record file that is far larger than anything it writes', () => {
  writeFileSync(file, JSON.stringify({ root: 'documents', path: 'a.txt', label: 'a.txt', padding: 'x'.repeat(5000) }))
  expect(new LastFileStore({ file: () => file }).current()).toBeNull()
})
