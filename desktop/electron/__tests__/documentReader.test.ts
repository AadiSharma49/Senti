import type { Dirent } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DOCUMENT_MAX_BYTES, DOCUMENT_MAX_CHARS } from '../../../shared/documentTypes'
import { readDocument } from '../documentReader'
import { docx, encryptedPdf, pdf, scannedPdf } from './documentFixtures'

/**
 * The reader's job is to be boring about danger: every target goes through the
 * same containment checks as `open_file`, every failure comes back as a code
 * the renderer can turn into one plain sentence, and a huge document is chunked
 * rather than handed over whole.
 */

const roots = { documents: path.resolve('fixture', 'Documents'), downloads: path.resolve('fixture', 'Downloads') }
const docPath = (...parts: string[]) => path.join(roots.documents, ...parts)

function stats(kind: 'file' | 'directory' | 'link', size = 0) {
  return {
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'directory',
    isSymbolicLink: () => kind === 'link',
    size,
  }
}

/** A fake filesystem holding one file, so no test touches the real disk. */
function fixture(files: Record<string, Buffer>, extra: Record<string, ReturnType<typeof stats>> = {}) {
  const metadata = new Map<string, ReturnType<typeof stats>>([
    [roots.documents, stats('directory')],
    [roots.downloads, stats('directory')],
    ...Object.entries(files).map(([p, b]) => [p, stats('file', b.length)] as const),
    ...Object.entries(extra),
  ])
  const io = {
    lstatSync: vi.fn((p: string) => {
      const st = metadata.get(p)
      if (!st) throw new Error('ENOENT')
      return st
    }),
    statSync: vi.fn((p: string) => {
      const st = metadata.get(p)
      if (!st) throw new Error('ENOENT')
      return st
    }),
    realpathSync: vi.fn((p: string) => p),
    readdirSync: vi.fn((_p: string, _opts: { withFileTypes: true }) => [] as Dirent[]),
    readFileSync: vi.fn((p: string) => {
      const body = files[p]
      if (!body) throw new Error('EACCES')
      return body
    }),
  }
  return { io, metadata, files }
}

const NOTES = Buffer.from('Meeting notes\nShip on Friday.\n', 'utf8')

describe('reading a document by path', () => {
  it('reads a text file addressed by root and relative path', () => {
    const { io } = fixture({ [docPath('notes.txt')]: NOTES })
    const result = readDocument({ target: { root: 'documents', path: 'notes.txt' } }, roots, io)
    expect(result).toMatchObject({
      ok: true,
      name: 'notes.txt',
      kind: 'text',
      root: 'documents',
      relPath: 'notes.txt',
      chars: NOTES.length,
      chunk: 1,
      chunks: 1,
      truncated: false,
    })
    expect(result.ok && result.text).toBe('Meeting notes\nShip on Friday.\n')
  })

  it('accepts the spoken form "Documents/work/report.pdf"', () => {
    const { io } = fixture({ [docPath('work', 'report.pdf')]: pdf(['Annual report', 'Revenue up.']) })
    const result = readDocument({ target: 'Documents/work/report.pdf' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'pdf', name: 'report.pdf' })
    expect(result.ok && result.text).toBe('Annual report\nRevenue up.')
  })

  it('finds a file by name inside the shared roots when no folder was named', () => {
    const { io } = fixture({ [docPath('resume.md')]: Buffer.from('# Resume\n', 'utf8') })
    io.readdirSync.mockImplementation(((_dir: string) =>
      _dir === roots.documents
        ? [{ name: 'resume.md', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }]
        : []) as unknown as typeof io.readdirSync)
    const result = readDocument({ target: 'resume.md' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'markdown', name: 'resume.md' })
  })
})

describe('each supported type takes its own parsing path', () => {
  it('reads markdown as written', () => {
    const md = Buffer.from('# Title\n\n- one\n- two\n', 'utf8')
    const { io } = fixture({ [docPath('readme.md')]: md })
    const result = readDocument({ target: 'Documents/readme.md' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'markdown' })
    expect(result.ok && result.text).toBe('# Title\n\n- one\n- two\n')
  })

  it('reads a source file as code', () => {
    const ts = Buffer.from('export const x = 1\n', 'utf8')
    const { io } = fixture({ [docPath('app.ts')]: ts })
    const result = readDocument({ target: 'Documents/app.ts' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'code' })
    expect(result.ok && result.text).toBe('export const x = 1\n')
  })

  it('unzips and reads a Word document', () => {
    const { io } = fixture({ [docPath('contract.docx')]: docx(['Agreement', 'Clause one.']) })
    const result = readDocument({ target: 'Documents/contract.docx' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'docx' })
    expect(result.ok && result.text).toBe('Agreement\nClause one.')
  })

  it('inflates and reads a PDF', () => {
    const { io } = fixture({ [docPath('invoice.pdf')]: pdf(['Invoice 42', 'Total $120']) })
    const result = readDocument({ target: 'Documents/invoice.pdf' }, roots, io)
    expect(result).toMatchObject({ ok: true, kind: 'pdf' })
    expect(result.ok && result.text).toBe('Invoice 42\nTotal $120')
  })
})

describe('containment — the same rules as open_file', () => {
  it.each([
    ['../secrets.txt', 'path-traversal'],
    ['../../Windows/win.ini', 'path-traversal'],
    ['C:/Windows/win.ini', 'path-traversal'],
    ['/etc/passwd', 'path-traversal'],
    ['\\\\server\\share\\file.txt', 'path-traversal'],
    ['notes.txt:secret', 'path-traversal'],
    ['%WINDIR%/win.ini', 'path-traversal'],
    ['', 'empty'],
  ])('refuses %j as %s', (target, error) => {
    const { io } = fixture({ [docPath('notes.txt')]: NOTES })
    expect(readDocument({ target }, roots, io)).toMatchObject({ ok: false, error })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses an unknown root without touching the disk', () => {
    const { io } = fixture({})
    expect(readDocument({ target: { root: 'system32', path: 'win.ini' } }, roots, io)).toMatchObject({
      ok: false, error: 'denied-root',
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses a symlink even when it points inside a root', () => {
    const { io } = fixture({}, { [docPath('link.txt')]: stats('link', 10) })
    expect(readDocument({ target: 'Documents/link.txt' }, roots, io)).toMatchObject({
      ok: false, error: 'path-traversal',
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses a junction escape that only shows up after realpath', () => {
    const { io } = fixture({ [docPath('escape.txt')]: NOTES })
    io.realpathSync.mockImplementation((p: string) =>
      p === docPath('escape.txt') ? path.resolve('fixture', 'Elsewhere', 'escape.txt') : p)
    expect(readDocument({ target: 'Documents/escape.txt' }, roots, io)).toMatchObject({
      ok: false, error: 'path-traversal',
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('reports a missing file as not-found', () => {
    const { io } = fixture({})
    expect(readDocument({ target: 'Documents/absent.txt' }, roots, io)).toMatchObject({ ok: false, error: 'not-found' })
  })

  it('reports a folder as not a file rather than reading it', () => {
    const { io } = fixture({}, { [docPath('Reports')]: stats('directory') })
    expect(readDocument({ target: 'Documents/Reports' }, roots, io)).toMatchObject({ ok: false, error: 'not-file' })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses a type it cannot read instead of guessing at the bytes', () => {
    const { io } = fixture({ [docPath('setup.exe')]: Buffer.from('MZ binary') })
    expect(readDocument({ target: 'Documents/setup.exe' }, roots, io)).toMatchObject({
      ok: false, error: 'unsupported-type', name: 'setup.exe',
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })
})

describe('drag-and-drop paths get no extra privilege', () => {
  it('accepts an absolute path that really is inside a shared root', () => {
    const { io } = fixture({ [docPath('dropped.txt')]: NOTES })
    const result = readDocument({ droppedPath: docPath('dropped.txt') }, roots, io)
    expect(result).toMatchObject({ ok: true, name: 'dropped.txt', root: 'documents', relPath: 'dropped.txt' })
  })

  it('refuses a drop from outside every shared root', () => {
    const outside = path.resolve('fixture', 'Elsewhere', 'secret.txt')
    const { io } = fixture({ [outside]: NOTES })
    expect(readDocument({ droppedPath: outside }, roots, io)).toMatchObject({ ok: false, error: 'denied-root' })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses a dropped symlink', () => {
    const { io } = fixture({}, { [docPath('link.pdf')]: stats('link', 10) })
    expect(readDocument({ droppedPath: docPath('link.pdf') }, roots, io)).toMatchObject({
      ok: false, error: 'path-traversal',
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('refuses a dropped folder', () => {
    const { io } = fixture({}, { [docPath('Reports')]: stats('directory') })
    expect(readDocument({ droppedPath: docPath('Reports') }, roots, io)).toMatchObject({ ok: false, error: 'not-file' })
  })

  it('refuses an empty or control-character drop', () => {
    const { io } = fixture({})
    expect(readDocument({ droppedPath: '   ' }, roots, io)).toMatchObject({ ok: false, error: 'empty' })
    expect(readDocument({ droppedPath: 'C:\\a\u0000b.txt' }, roots, io)).toMatchObject({ ok: false, error: 'empty' })
  })
})

describe('oversized, unreadable and corrupt files fail as a code, never a crash', () => {
  it('refuses a file above the byte ceiling without reading it', () => {
    const { io } = fixture({}, { [docPath('huge.txt')]: stats('file', DOCUMENT_MAX_BYTES + 1) })
    expect(readDocument({ target: 'Documents/huge.txt' }, roots, io)).toMatchObject({
      ok: false, error: 'too-large', name: 'huge.txt', bytes: DOCUMENT_MAX_BYTES + 1,
    })
    expect(io.readFileSync).not.toHaveBeenCalled()
  })

  it('reports an empty file as empty', () => {
    const { io } = fixture({ [docPath('blank.txt')]: Buffer.alloc(0) })
    expect(readDocument({ target: 'Documents/blank.txt' }, roots, io)).toMatchObject({ ok: false, error: 'empty-file' })
  })

  it('reports a file that cannot be opened as unreadable', () => {
    const { io } = fixture({}, { [docPath('locked.txt')]: stats('file', 50) })
    expect(readDocument({ target: 'Documents/locked.txt' }, roots, io)).toMatchObject({ ok: false, error: 'unreadable' })
  })

  it('reports a corrupt PDF as corrupt', () => {
    const { io } = fixture({ [docPath('broken.pdf')]: Buffer.from('not really a pdf', 'utf8') })
    expect(readDocument({ target: 'Documents/broken.pdf' }, roots, io)).toMatchObject({ ok: false, error: 'corrupt' })
  })

  it('reports a renamed text file with a .docx extension as corrupt', () => {
    const { io } = fixture({ [docPath('fake.docx')]: Buffer.from('just text', 'utf8') })
    expect(readDocument({ target: 'Documents/fake.docx' }, roots, io)).toMatchObject({ ok: false, error: 'corrupt' })
  })

  it('reports a password-protected PDF as encrypted', () => {
    const { io } = fixture({ [docPath('locked.pdf')]: encryptedPdf() })
    expect(readDocument({ target: 'Documents/locked.pdf' }, roots, io)).toMatchObject({ ok: false, error: 'encrypted' })
  })

  it('reports a scanned PDF as having no text layer', () => {
    const { io } = fixture({ [docPath('scan.pdf')]: scannedPdf() })
    expect(readDocument({ target: 'Documents/scan.pdf' }, roots, io)).toMatchObject({ ok: false, error: 'no-text' })
  })

  it('reports a binary file with a text extension as binary, not as mojibake', () => {
    const { io } = fixture({ [docPath('image.txt')]: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]) })
    expect(readDocument({ target: 'Documents/image.txt' }, roots, io)).toMatchObject({ ok: false, error: 'binary' })
  })

  it('never lets a parser exception escape as a thrown error', () => {
    const { io } = fixture({ [docPath('bad.pdf')]: Buffer.from('%PDF-1.4\ntruncated', 'latin1') })
    expect(() => readDocument({ target: 'Documents/bad.pdf' }, roots, io)).not.toThrow()
    expect(readDocument({ target: 'Documents/bad.pdf' }, roots, io).ok).toBe(false)
  })
})

describe('size capping — a huge document is chunked, never sent whole', () => {
  const long = Buffer.from(
    Array.from({ length: 1200 }, (_, i) => `Line ${i}: ${'detail '.repeat(12)}`).join('\n'),
    'utf8',
  )

  it('sends at most one capped chunk and reports how many parts there are', () => {
    const { io } = fixture({ [docPath('long.txt')]: long })
    const result = readDocument({ target: 'Documents/long.txt' }, roots, io)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.text.length).toBeLessThanOrEqual(DOCUMENT_MAX_CHARS)
    expect(result.chars).toBe(long.length)
    expect(result.chunks).toBeGreaterThan(1)
    expect(result.chunk).toBe(1)
    expect(result.truncated).toBe(true)
    expect(result.text.startsWith('Line 0:')).toBe(true)
  })

  it('cuts on a line boundary so a chunk does not end mid-sentence', () => {
    const { io } = fixture({ [docPath('long.txt')]: long })
    const result = readDocument({ target: 'Documents/long.txt' }, roots, io)
    expect(result.ok && result.text.endsWith('\n')).toBe(true)
  })

  it('returns a later part when asked, and it is different text', () => {
    const { io } = fixture({ [docPath('long.txt')]: long })
    const first = readDocument({ target: 'Documents/long.txt', chunk: 1 }, roots, io)
    const second = readDocument({ target: 'Documents/long.txt', chunk: 2 }, roots, io)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.chunk).toBe(2)
    expect(second.text).not.toBe(first.text)
    expect(first.text + second.text).toContain('Line 0:')
    expect(second.chunks).toBe(first.chunks)
  })

  it('clamps an out-of-range part instead of returning nothing', () => {
    const { io } = fixture({ [docPath('long.txt')]: long })
    const high = readDocument({ target: 'Documents/long.txt', chunk: 9999 }, roots, io)
    const low = readDocument({ target: 'Documents/long.txt', chunk: 0 }, roots, io)
    expect(high.ok && high.chunk).toBe(high.ok ? high.chunks : 0)
    expect(low.ok && low.chunk).toBe(1)
  })

  it('ignores a nonsense part number rather than throwing', () => {
    const { io } = fixture({ [docPath('long.txt')]: long })
    for (const chunk of ['two', null, NaN, {}, -5]) {
      const result = readDocument({ target: 'Documents/long.txt', chunk }, roots, io)
      expect(result.ok).toBe(true)
      expect(result.ok && result.chunk).toBe(1)
    }
  })

  it('leaves a short document whole and untruncated', () => {
    const { io } = fixture({ [docPath('notes.txt')]: NOTES })
    const result = readDocument({ target: 'Documents/notes.txt' }, roots, io)
    expect(result).toMatchObject({ ok: true, chunks: 1, chunk: 1, truncated: false })
  })
})
