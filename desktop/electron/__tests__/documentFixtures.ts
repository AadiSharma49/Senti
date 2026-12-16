import { deflateRawSync, deflateSync } from 'node:zlib'

/**
 * Real document bytes for tests.
 *
 * A .docx really is a ZIP of WordprocessingML and a PDF really is a container
 * of (usually deflated) content streams, so these builders write those formats
 * rather than handing the parsers a convenient fake. Shared by the parser tests
 * and the reader tests so both exercise the same bytes.
 */

/** A minimal but structurally real ZIP: local headers, central directory, EOCD. */
export function zip(files: { name: string; data: Buffer; store?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const body = file.store ? file.data : deflateRawSync(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(file.store ? 0 : 8, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(file.store ? 0 : 8, 10)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(file.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const directory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, eocd])
}

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A Word document body with one `w:p` per paragraph. */
export function docx(paragraphs: string[], extra: { name: string; data: Buffer }[] = []): Buffer {
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(p)}</w:t></w:r></w:p>`)
    .join('')
  const xml = `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`
  return zip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
    { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
    ...extra,
  ])
}

/** A one-page PDF whose content stream shows `lines`, deflated or plain. */
export function pdf(lines: string[], { flate = true, wrapper = false } = {}): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td\n${lines.map((l) => `(${l.replace(/([()\\])/g, '\\$1')}) Tj T*`).join('\n')}\nET`
  return pdfWithContent(Buffer.from(content, 'latin1'), { flate, wrapper })
}

/** The same PDF around an arbitrary content-stream payload. */
export function pdfWithContent(raw: Buffer, { flate = true, wrapper = false } = {}): Buffer {
  const body = flate ? (wrapper ? deflateSync(raw) : deflateRawSync(raw)) : raw
  const filter = flate ? ' /Filter /FlateDecode' : ''
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
  ]
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
  const offsets: number[] = []
  const push = (text: string) => {
    offsets.push(chunks.reduce((n, c) => n + c.length, 0))
    chunks.push(Buffer.from(text, 'latin1'))
  }
  objects.forEach((dict, i) => push(`${i + 1} 0 obj\n${dict}\nendobj\n`))
  push(`4 0 obj\n<< /Length ${body.length}${filter} >>\nstream\n`)
  chunks.push(body)
  push('\nendstream\nendobj\n')
  push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n')
  const xref = chunks.reduce((n, c) => n + c.length, 0)
  push(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`)
  push('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n')
  push(`${xref}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

/** A PDF that carries only an image — a scanned page, with no text layer. */
export function scannedPdf(): Buffer {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Page /Contents 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Subtype /Image /Width 8 /Height 8 /Length 3 >>\nstream\nabc\nendstream\nendobj\n' +
    'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
    'latin1',
  )
}

/** A PDF whose trailer declares an encryption dictionary. */
export function encryptedPdf(): Buffer {
  const buffer = pdf(['Secret'])
  return Buffer.concat([
    buffer.subarray(0, buffer.length - 8),
    Buffer.from('trailer\n<< /Size 6 /Root 1 0 R /Encrypt 7 0 R >>\n%%EOF\n', 'latin1'),
  ])
}
