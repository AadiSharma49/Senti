import { inflateRawSync, inflateSync } from 'node:zlib'

/**
 * Turning a document's bytes into text, without a parser dependency.
 *
 * Kept pure (only `node:zlib`) and separate from the reader that touches the
 * filesystem, so every awkward case can be exercised on real bytes in a unit
 * test: a Word file is a ZIP of XML, a PDF is a container of possibly-deflated
 * content streams, and both are formats people hand us corrupted.
 *
 * The rule throughout: NEVER throw a raw parser exception at the caller and
 * never return half-decoded garbage as if it were the document. Every failure
 * is a `DocumentTextError` with a stable code, which the reader turns into one
 * plain sentence. A scanned PDF with no text layer says so instead of handing
 * the model a page of mojibake to confidently summarise.
 */

export type DocumentTextErrorCode =
  | 'corrupt'
  | 'encrypted'
  | 'no-text'
  | 'binary'
  | 'too-large'

export class DocumentTextError extends Error {
  constructor(readonly code: DocumentTextErrorCode, message: string) {
    super(message)
    this.name = 'DocumentTextError'
  }
}

/**
 * A decompression ceiling, applied as `maxOutputLength` so a zip bomb is
 * stopped by zlib mid-inflate rather than after it has filled memory.
 */
const MAX_INFLATE_BYTES = 32 * 1024 * 1024
/** How many container entries / PDF objects we are willing to walk. */
const MAX_ENTRIES = 4000
/** Total decoded text we will accumulate before stopping. */
const MAX_TEXT_CHARS = 4 * 1024 * 1024

// --- Plain text, markdown and source ------------------------------------

/**
 * Bytes that mean "this is not text". A NUL is decisive; a sprinkling of other
 * C0 controls is normal in a .txt with odd line endings, so only a real
 * proportion of them counts.
 */
function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  if (sample.includes(0)) return true
  let odd = 0
  for (const byte of sample) {
    if (byte < 9 || (byte > 13 && byte < 32)) odd++
  }
  return sample.length > 0 && odd / sample.length > 0.02
}

/** UTF-8 (with or without BOM), normalised to \n. UTF-16 files are honoured too. */
export function plainText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return normalizeLines(buf.subarray(2).toString('utf16le'))
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return normalizeLines(Buffer.from(buf.subarray(2)).swap16().toString('utf16le'))
  }
  if (looksBinary(buf)) {
    throw new DocumentTextError('binary', 'That file is not text, so there is nothing to read out of it.')
  }
  const text = buf.toString('utf8')
  return normalizeLines(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}

function normalizeLines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

// --- DOCX: a ZIP holding WordprocessingML --------------------------------

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

/**
 * Read the central directory rather than trusting local headers: the directory
 * is the authoritative list, and a file whose local headers lie about their
 * sizes is exactly the kind of thing we should refuse instead of over-reading.
 */
function zipEntries(buf: Buffer): ZipEntry[] {
  // EOCD lives in the last 22 bytes + up to 65535 bytes of comment.
  const floor = Math.max(0, buf.length - (22 + 0xffff))
  let eocd = -1
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new DocumentTextError('corrupt', 'That Word file is damaged — it is not a readable document container.')

  const count = buf.readUInt16LE(eocd + 10)
  let at = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || at === 0xffffffff) {
    throw new DocumentTextError('corrupt', 'That Word file uses a container format this version cannot read.')
  }

  const entries: ZipEntry[] = []
  for (let i = 0; i < Math.min(count, MAX_ENTRIES); i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL_SIG) break
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const commentLen = buf.readUInt16LE(at + 32)
    entries.push({
      method: buf.readUInt16LE(at + 10),
      compressedSize: buf.readUInt32LE(at + 20),
      uncompressedSize: buf.readUInt32LE(at + 24),
      localOffset: buf.readUInt32LE(at + 42),
      name: buf.subarray(at + 46, at + 46 + nameLen).toString('utf8'),
    })
    at += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function unzip(buf: Buffer, entry: ZipEntry): Buffer {
  const at = entry.localOffset
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL_SIG) {
    throw new DocumentTextError('corrupt', 'That Word file is damaged — its contents could not be located.')
  }
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28)
  const data = buf.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(data)
  if (entry.method !== 8) {
    throw new DocumentTextError('corrupt', 'That Word file uses a compression method this version cannot read.')
  }
  if (entry.uncompressedSize > MAX_INFLATE_BYTES) {
    throw new DocumentTextError('too-large', 'That Word file expands to more text than can be read safely.')
  }
  try {
    return inflateRawSync(data, { maxOutputLength: MAX_INFLATE_BYTES })
  } catch {
    throw new DocumentTextError('corrupt', 'That Word file is damaged — its contents could not be decompressed.')
  }
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      // Surrogates and out-of-range points are not characters; drop the escape.
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return ''
      try {
        return String.fromCodePoint(code)
      } catch {
        return ''
      }
    }
    return XML_ENTITIES[body] ?? whole
  })
}

/**
 * WordprocessingML → text. Only `w:t` runs are content; paragraph ends, breaks
 * and tabs become whitespace so the model sees the document's shape rather
 * than one enormous line.
 */
export function docxText(buf: Buffer): string {
  if (buf.length < 4 || buf.readUInt32LE(0) !== LOCAL_SIG) {
    throw new DocumentTextError('corrupt', 'That is not a Word (.docx) document — it may be an older .doc file or renamed.')
  }
  const entries = zipEntries(buf)
  const main = entries.find((e) => e.name === 'word/document.xml')
  if (!main) {
    throw new DocumentTextError('corrupt', 'That .docx has no document body — it may not be a Word document.')
  }
  const xml = unzip(buf, main).toString('utf8')

  const parts: string[] = []
  const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<\/w:p>|<w:br\s*\/>|<w:cr\s*\/>|<w:tab\s*\/>/g
  let match: RegExpExecArray | null
  let chars = 0
  while ((match = token.exec(xml)) !== null) {
    const piece =
      match[1] !== undefined ? decodeEntities(match[1])
      : match[0] === '<w:tab/>' ? '\t'
      : '\n'
    parts.push(piece)
    chars += piece.length
    if (chars > MAX_TEXT_CHARS) break
  }
  const text = normalizeLines(parts.join('')).replace(/\n{3,}/g, '\n\n').trim()
  if (!text) throw new DocumentTextError('no-text', 'That Word document has no readable text in it.')
  return text
}

// --- PDF ----------------------------------------------------------------

/** Literal-string escapes, including octal and a line continuation. */
function readLiteralString(src: string, start: number): { value: string; next: number } {
  let out = ''
  let depth = 1
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      const esc = src[i + 1]
      if (esc === undefined) break
      if (esc >= '0' && esc <= '7') {
        let oct = ''
        let j = i + 1
        while (j < src.length && oct.length < 3 && src[j] >= '0' && src[j] <= '7') oct += src[j++]
        out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff)
        i = j
        continue
      }
      if (esc === '\n') { i += 2; continue } // line continuation
      if (esc === '\r') { i += src[i + 2] === '\n' ? 3 : 2; continue }
      out += ({ n: '\n', r: '\n', t: '\t', b: '', f: '\n', '(': '(', ')': ')', '\\': '\\' } as Record<string, string>)[esc] ?? esc
      i += 2
      continue
    }
    if (ch === '(') depth++
    if (ch === ')') {
      depth--
      if (depth === 0) return { value: out, next: i + 1 }
    }
    out += ch
    i++
  }
  return { value: out, next: i }
}

/** `<48656C6C6F>` — a hex string, possibly UTF-16BE. */
function readHexString(src: string, start: number): { value: string; next: number } {
  const end = src.indexOf('>', start)
  const body = src.slice(start + 1, end < 0 ? src.length : end).replace(/[^0-9a-fA-F]/g, '')
  const bytes: number[] = []
  for (let i = 0; i + 1 < body.length; i += 2) bytes.push(Number.parseInt(body.slice(i, i + 2), 16))
  if (body.length % 2 === 1) bytes.push(Number.parseInt(`${body[body.length - 1]}0`, 16))
  const buf = Buffer.from(bytes)
  const value = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff
    ? Buffer.from(buf.subarray(2)).swap16().toString('utf16le')
    : buf.toString('latin1')
  return { value, next: end < 0 ? src.length : end + 1 }
}

/**
 * Text-showing operators out of one content stream.
 *
 * `Tj`/`TJ`/`'`/`"` carry the strings; the positioning operators (`Td`, `TD`,
 * `T*`, `Tm`) are what tell us a new line started, so a page does not arrive as
 * one unbroken run of characters. Inside a `TJ` array a large negative kern is
 * a word gap — without that heuristic "Hello world" arrives as "Helloworld".
 *
 * Consecutive shows with no positioning between them really are on the same
 * line, so they are concatenated rather than being given invented newlines.
 */
function contentStreamText(src: string): string {
  const out: string[] = []
  let pending: string[] = []
  let inArray = false
  let i = 0
  let chars = 0

  const flushLine = () => {
    if (pending.length) {
      out.push(pending.join(''))
      pending = []
    }
  }

  while (i < src.length && chars < MAX_TEXT_CHARS) {
    const ch = src[i]
    if (ch === '(') {
      const { value, next } = readLiteralString(src, i)
      pending.push(value)
      chars += value.length
      i = next
      continue
    }
    if (ch === '<' && src[i + 1] !== '<') {
      const { value, next } = readHexString(src, i)
      pending.push(value)
      chars += value.length
      i = next
      continue
    }
    if (ch === '[') {
      inArray = true
      i++
      continue
    }
    if (ch === ']') {
      inArray = false
      i++
      continue
    }
    if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) {
      const num = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(src.slice(i, i + 24))
      if (num) {
        // A kern of more than ~0.1em backwards is a space, not letter spacing.
        if (inArray && Number.parseFloat(num[0]) <= -100) pending.push(' ')
        i += num[0].length
        continue
      }
      i++
      continue
    }
    const word = /^[A-Za-z*'"]+[A-Za-z0-9]*/.exec(src.slice(i, i + 24))
    if (word) {
      const op = word[0]
      if (op === "'" || op === '"') flushLine()
      else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'Tm' || op === 'ET' || op === 'BT') flushLine()
      i += op.length
      continue
    }
    i++
  }
  flushLine()
  return out.join('\n')
}

/**
 * Every `stream … endstream` payload with its dictionary, in file order.
 *
 * The dictionary is found by walking back from the `stream` keyword and
 * balancing `<<`/`>>`, because a content stream's dictionary often nests
 * (`/Resources << /Font << … >> >>`) and a non-greedy regex would stop at the
 * first inner `>>` and mislabel the stream.
 */
function pdfStreams(buf: Buffer): { dict: string; data: Buffer }[] {
  const latin = buf.toString('latin1')
  const found: { dict: string; data: Buffer }[] = []
  const keyword = /stream\r?\n/g
  let match: RegExpExecArray | null
  while ((match = keyword.exec(latin)) !== null && found.length < MAX_ENTRIES) {
    // "endstream" also contains "stream"; only a standalone keyword counts.
    if (latin.slice(Math.max(0, match.index - 3), match.index) === 'end') continue
    const start = match.index + match[0].length
    const end = latin.indexOf('endstream', start)
    if (end < 0) break

    let depth = 0
    let dictStart = -1
    for (let i = match.index - 2; i >= 1; i--) {
      if (latin[i] === '>' && latin[i - 1] === '>') depth++
      else if (latin[i] === '<' && latin[i - 1] === '<') {
        depth--
        if (depth === 0) {
          dictStart = i - 1
          break
        }
      }
    }
    found.push({ dict: dictStart >= 0 ? latin.slice(dictStart, match.index) : '', data: buf.subarray(start, end) })
    keyword.lastIndex = end + 9
  }
  return found
}

function inflatePdf(data: Buffer): Buffer | null {
  // Trim the EOL that belongs to the container, not the deflate payload.
  let end = data.length
  while (end > 0 && (data[end - 1] === 0x0a || data[end - 1] === 0x0d)) end--
  for (const attempt of [data.subarray(0, end), data]) {
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        return inflate(attempt, { maxOutputLength: MAX_INFLATE_BYTES })
      } catch {
        // Not this framing — try the next.
      }
    }
  }
  return null
}

/**
 * PDF → text, best effort and honest about it.
 *
 * This reads the text layer of a digital PDF. It does not do OCR, and it does
 * not resolve custom font encodings without a ToUnicode map — so when what
 * comes out is not readable text, it reports `no-text` rather than pretending.
 */
export function pdfText(buf: Buffer): string {
  const head = buf.subarray(0, 1024).toString('latin1')
  if (!head.includes('%PDF-')) {
    throw new DocumentTextError('corrupt', 'That file is not a readable PDF — its header is missing or damaged.')
  }
  const tail = buf.subarray(Math.max(0, buf.length - 4096)).toString('latin1')
  if (/\/Encrypt\b/.test(tail) || /\/Encrypt\b/.test(head)) {
    throw new DocumentTextError('encrypted', 'That PDF is password-protected, so it cannot be read.')
  }

  const pages: string[] = []
  let total = 0
  for (const { dict, data } of pdfStreams(buf)) {
    // Images and font programs are not text, and inflating them is wasted work.
    if (/\/Subtype\s*\/(Image|Type1C|CIDFontType0C|OpenType)/.test(dict) || /\/FontFile\d?/.test(dict)) continue
    let payload: Buffer | null = data
    if (/\/Filter\s*(\/FlateDecode|\[\s*\/FlateDecode)/.test(dict)) {
      payload = inflatePdf(data)
      if (!payload) continue
    } else if (/\/Filter/.test(dict)) {
      continue // DCT/JPX/LZW/ASCII85 etc. — not a text stream we can read here.
    }
    const src = payload.toString('latin1')
    if (!/(BT|Tj|TJ)/.test(src)) continue
    const text = contentStreamText(src).trim()
    if (!text) continue
    pages.push(text)
    total += text.length
    if (total > MAX_TEXT_CHARS) break
  }

  const text = normalizeLines(pages.join('\n\n')).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!text) {
    throw new DocumentTextError('no-text', 'That PDF has no text layer — it looks like scanned pages or images.')
  }
  // A page of control characters means a font encoding we cannot resolve.
  const readable = [...text].filter((c) => c === '\n' || c === '\t' || (c >= ' ' && c !== '\u007f')).length
  if (readable / text.length < 0.85) {
    throw new DocumentTextError('no-text', 'That PDF uses a font encoding this version cannot turn into readable text.')
  }
  return text
}
