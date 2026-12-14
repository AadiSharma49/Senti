import type { Dirent } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { listRemoteFolder, readRemoteFile } from '../remoteFiles'

const roots = { documents: path.resolve('fixture', 'Documents') }
const documentPath = (...parts: string[]) => path.join(roots.documents, ...parts)
const note = Buffer.from('Meeting notes')

function stats(kind: 'file' | 'directory' | 'link' | 'other', size = 0) {
  return {
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'directory',
    isSymbolicLink: () => kind === 'link',
    size,
    mtimeMs: 123,
  }
}

function entry(name: string, link = false): Dirent {
  return { name, isSymbolicLink: () => link } as Dirent
}

function fixture() {
  const metadata = new Map([
    [documentPath(), stats('directory')],
    [documentPath('Reports'), stats('directory')],
    [documentPath('Reports', 'Notes.txt'), stats('file', note.length)],
  ])
  const io = {
    lstatSync: vi.fn((p: string) => {
      const st = metadata.get(p)
      if (!st) throw new Error('Missing fixture entry')
      return st
    }),
    statSync: vi.fn(() => {
      throw new Error('Following metadata lookup is not expected')
    }),
    realpathSync: vi.fn((p: string) => p),
    readdirSync: vi.fn((_p: string, _opts: { withFileTypes: true }) => [] as Dirent[]),
    readFileSync: vi.fn((_p: string) => note),
  }
  return { io, metadata }
}

describe('remote file access', () => {
  it('reads a regular file at its verified in-root path', () => {
    const { io, metadata } = fixture()
    const requested = documentPath('Reports', 'notes.txt')
    const canonical = documentPath('Reports', 'Notes.txt')
    metadata.set(requested, stats('file', note.length))
    io.realpathSync.mockImplementation((p) => p === requested ? canonical : p)

    expect(readRemoteFile('documents', 'Reports/notes.txt', roots, io)).toEqual({
      name: 'Notes.txt', size: note.length, base64: note.toString('base64'),
    })
    expect(io.readFileSync.mock.calls).toEqual([[canonical]])
  })

  it('lists regular files and folders while skipping linked entries without following metadata', () => {
    const { io, metadata } = fixture()
    metadata.set(documentPath('Index.txt'), stats('file', 100))
    metadata.set(documentPath('New alias'), stats('link'))
    io.readdirSync.mockReturnValue([
      entry('Index.txt'), entry('Reports'), entry('Alias', true), entry('New alias'), entry('.hidden'),
    ])

    expect(listRemoteFolder('documents', '', roots, io)).toEqual({
      root: 'documents', relPath: '', items: [
        { name: 'Reports', dir: true, size: 0, modified: 123 },
        { name: 'Index.txt', dir: false, size: 100, modified: 123 },
      ],
    })
    expect(io.readdirSync.mock.calls).toEqual([[documentPath(), { withFileTypes: true }]])
    expect(io.lstatSync).not.toHaveBeenCalledWith(documentPath('Alias'))
    expect(io.lstatSync).toHaveBeenCalledWith(documentPath('New alias'))
    expect(io.statSync).not.toHaveBeenCalled()
  })

  it('does not list or read when canonical paths are not within the selected root', () => {
    const { io } = fixture()
    const canonicalReports = path.resolve('fixture', 'Documents archive', 'Reports')
    io.realpathSync.mockImplementation((p) => {
      if (p === documentPath('Reports')) return canonicalReports
      if (p === documentPath('Reports', 'Notes.txt')) return path.join(canonicalReports, 'Notes.txt')
      return p
    })

    expect(() => listRemoteFolder('documents', 'Reports', roots, io)).toThrow('Not allowed')
    expect(() => readRemoteFile('documents', 'Reports/Notes.txt', roots, io)).toThrow('Not allowed')
    expect(io.readdirSync).not.toHaveBeenCalled()
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('does not read links, non-regular entries, or oversized files', () => {
    const { io, metadata } = fixture()
    metadata.set(documentPath('Alias.txt'), stats('link'))
    metadata.set(documentPath('Special'), stats('other'))
    metadata.set(documentPath('Large.txt'), stats('file', 15 * 1024 * 1024 + 1))

    expect(() => readRemoteFile('documents', 'Alias.txt', roots, io)).toThrow('Not allowed')
    expect(() => readRemoteFile('documents', 'Special', roots, io)).toThrow('Not allowed')
    expect(() => readRemoteFile('documents', 'Reports', roots, io)).toThrow('Not a file')
    expect(() => readRemoteFile('documents', 'Large.txt', roots, io)).toThrow('15 MB limit')
    expect(io.readFileSync).not.toHaveBeenCalled()
  })
})
