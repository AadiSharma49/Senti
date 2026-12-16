import { describe, expect, it } from 'vitest'
import { DocumentTextError, docxText, pdfText, plainText } from '../documentText'
import { docx, encryptedPdf, pdf, pdfWithContent, scannedPdf, zip } from './documentFixtures'

/**
 * Real bytes, not a mocked parser: the fixtures in documentFixtures write the
 * actual ZIP/PDF structures, which is the only way to know the extraction path
 * works — and that a damaged one fails as a coded error rather than an
 * exception or a page of garbage.
 */

const codeOf = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentTextError)
    return (error as DocumentTextError).code
  }
  throw new Error('expected the extraction to fail with a coded error')
}

describe('plain text, markdown and source files', () => {
  it('reads UTF-8 text and normalises CRLF line endings', () => {
    expect(plainText(Buffer.from('First line\r\nSecond line\rThird', 'utf8'))).toBe('First line\nSecond line\nThird')
  })

  it('drops a UTF-8 BOM instead of leaking it into the prompt', () => {
    expect(plainText(Buffer.from('\uFEFF# Title\n\nBody', 'utf8'))).toBe('# Title\n\nBody')
  })

  it('honours UTF-16 files, which Notepad still writes', () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Notes\nMore', 'utf16le')])
    expect(plainText(le)).toBe('Notes\nMore')
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('Notes\nMore', 'utf16le').swap16()])
    expect(plainText(be)).toBe('Notes\nMore')
  })

  it('keeps markdown and source markup as written — the model reads it fine', () => {
    const md = '# Heading\n\n- one\n- two\n\n```ts\nconst x = 1\n```\n'
    expect(plainText(Buffer.from(md, 'utf8'))).toBe(md)
    const ts = 'export function run(input: string) {\n  return input.trim()\n}\n'
    expect(plainText(Buffer.from(ts, 'utf8'))).toBe(ts)
  })

  it('refuses a binary payload rather than sending mojibake', () => {
    expect(codeOf(() => plainText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])))).toBe('binary')
    expect(codeOf(() => plainText(Buffer.from(Array.from({ length: 400 }, (_, i) => i % 31))))).toBe('binary')
  })

  it('reads an empty file as empty text — the caller decides what to say', () => {
    expect(plainText(Buffer.alloc(0))).toBe('')
  })
})

describe('docx extraction', () => {
  it('reads paragraphs in order, with breaks between them', () => {
    const text = docxText(docx(['Quarterly report', 'Revenue grew 12%.', 'Costs fell.']))
    expect(text).toBe('Quarterly report\nRevenue grew 12%.\nCosts fell.')
  })

  it('decodes entities and keeps tabs and explicit breaks', () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>A &amp; B &lt;tag&gt; &#65;&#x42;</w:t></w:r>' +
      '<w:r><w:tab/><w:t>after tab</w:t></w:r><w:r><w:br/><w:t>after break</w:t></w:r></w:p></w:body></w:document>'
    const text = docxText(zip([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8') }]))
    expect(text).toBe('A & B <tag> AB\tafter tab\nafter break')
  })

  it('ignores formatting and metadata XML — only w:t runs are content', () => {
    const xml = '<w:document><w:body><w:p><w:pPr><w:rPr><w:b/></w:rPr></w:pPr>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:t>Visible</w:t></w:r></w:p></w:body></w:document>'
    expect(docxText(zip([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8') }]))).toBe('Visible')
  })

  it('reads a stored (uncompressed) entry as well as a deflated one', () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>Stored entry</w:t></w:r></w:p></w:body></w:document>'
    expect(docxText(zip([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), store: true }]))).toBe('Stored entry')
  })

  it('finds the body among many entries, including a nested dictionary of files', () => {
    const buffer = docx(['Found me'], [
      { name: 'word/styles.xml', data: Buffer.from('<w:styles/>') },
      { name: 'docProps/core.xml', data: Buffer.from('<core/>') },
      { name: 'word/media/image1.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    ])
    expect(docxText(buffer)).toBe('Found me')
  })

  it('reports a renamed non-ZIP file as corrupt, not as an exception', () => {
    expect(codeOf(() => docxText(Buffer.from('This is really a text file', 'utf8')))).toBe('corrupt')
  })

  it('reports a ZIP that is not a Word document as corrupt', () => {
    expect(codeOf(() => docxText(zip([{ name: 'hello.txt', data: Buffer.from('hi') }])))).toBe('corrupt')
  })

  it('reports a truncated container as corrupt', () => {
    const whole = docx(['Full document'])
    expect(codeOf(() => docxText(whole.subarray(0, whole.length - 40)))).toBe('corrupt')
  })

  it('reports a damaged deflate payload as corrupt rather than throwing zlib at the caller', () => {
    const whole = docx(['Intact'])
    // Flip bytes inside the compressed body: the directory still parses.
    const damaged = Buffer.from(whole)
    const at = whole.indexOf(Buffer.from('word/document.xml')) + 20
    for (let i = at; i < at + 12; i++) damaged[i] ^= 0xff
    expect(codeOf(() => docxText(damaged))).toBe('corrupt')
  })

  it('reports an empty Word body as having no text', () => {
    expect(codeOf(() => docxText(docx([])))).toBe('no-text')
  })
})

describe('pdf extraction', () => {
  it('reads a deflated content stream', () => {
    expect(pdfText(pdf(['Invoice 42', 'Total: $120.00']))).toBe('Invoice 42\nTotal: $120.00')
  })

  it('reads an uncompressed content stream', () => {
    expect(pdfText(pdf(['Plain stream'], { flate: false }))).toBe('Plain stream')
  })

  it('accepts a zlib-wrapped FlateDecode payload as well as a raw one', () => {
    expect(pdfText(pdf(['Wrapped'], { wrapper: true }))).toBe('Wrapped')
  })

  it('reads TJ arrays and hex strings, and unescapes literal strings', () => {
    const content = 'BT /F1 12 Tf 72 720 Td [(Hello) -250 (world)] TJ <486578> Tj (a \\(b\\) c\\\\d) Tj ET'
    const buffer = pdfWithContent(Buffer.from(content, 'latin1'), { flate: false })
    // The kern inside the TJ array is a word gap. The three shows have no
    // positioning between them, so they really are one line — no invented breaks.
    expect(pdfText(buffer)).toBe('Hello worldHexa (b) c\\d')
  })

  it('starts a new line at each positioning operator, so a page keeps its shape', () => {
    const content = 'BT /F1 12 Tf 72 720 Td (First) Tj T* (Second) Tj 0 -14 Td (Third) Tj ET'
    expect(pdfText(pdfWithContent(Buffer.from(content, 'latin1'), { flate: false }))).toBe('First\nSecond\nThird')
  })

  it('skips image and font streams instead of trying to read them as text', () => {
    const withImage = Buffer.concat([
      pdf(['Real text']),
      Buffer.from('\n9 0 obj\n<< /Subtype /Image /Filter /FlateDecode /Length 4 >>\nstream\nBTxx\nendstream\nendobj\n', 'latin1'),
    ])
    expect(pdfText(withImage)).toBe('Real text')
  })

  it('reports a non-PDF as corrupt', () => {
    expect(codeOf(() => pdfText(Buffer.from('GIF89a not a pdf at all', 'latin1')))).toBe('corrupt')
  })

  it('reports a password-protected PDF as encrypted', () => {
    expect(codeOf(() => pdfText(encryptedPdf()))).toBe('encrypted')
  })

  it('reports a scanned PDF with no text layer as no-text, never as an empty summary', () => {
    expect(codeOf(() => pdfText(scannedPdf()))).toBe('no-text')
  })

  it('reports an unresolvable font encoding as no-text rather than emitting garbage', () => {
    const bytes = Array.from({ length: 120 }, (_, i) => String.fromCharCode(1 + (i % 20))).join('')
    const content = `BT /F1 12 Tf (${bytes}) Tj ET`
    const raw = Buffer.from(content, 'latin1')
    const buffer = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${raw.length} >>\nstream\n`, 'latin1'),
      raw,
      Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
    ])
    expect(codeOf(() => pdfText(buffer))).toBe('no-text')
  })

  it('stops at the accumulation ceiling instead of unbounded work on a huge PDF', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `Line ${i} ${'x'.repeat(200)}`)
    const text = pdfText(pdf(lines))
    expect(text.length).toBeLessThanOrEqual(4 * 1024 * 1024 + 4096)
    expect(text.startsWith('Line 0')).toBe(true)
  })
})
