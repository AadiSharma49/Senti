/**
 * Crash and error reports — the shape, the limits, and the scrubbing that
 * every copy of a report passes through, wherever it is built or sent.
 *
 * The rule for a report is the same as for everything else Sentinel keeps:
 * it describes WHAT went wrong, never WHO was using the PC or what they were
 * doing. A report is built from an error (its message and stack), the app
 * version and a coarse description of the operating system. It never holds
 * the user's name, home folder, hostname, what they said, what was on the
 * screen, or a file they had open — and because an error message can quote
 * any of those by accident, the scrubber below runs on every string, on the
 * way in (desktop main) and again on the way out (server).
 */

export type CrashReportKind = 'main-uncaught' | 'main-unhandled-rejection' | 'renderer-crash' | 'renderer-error'

export type CrashReportSource = 'main' | 'renderer'

/** What a report may say about the machine: an OS family and a CPU word size. Nothing finer. */
export interface CrashReportEnvironment {
  /** `win32` | `darwin` | `linux` — the platform name, never a product or edition. */
  platform: string
  /** `x64` | `arm64` | `ia32` … */
  arch: string
  /** The Electron/Chromium version, which is what a stack frame actually refers to. */
  runtime: string
}

/**
 * A finished report, as it is stored and as it is shown before sending.
 * There is deliberately no free-text field a person can type into: nothing
 * handwritten can leak by mistake, and the review shows exactly what leaves.
 */
export interface CrashReport {
  id: string
  kind: CrashReportKind
  /** `main` for the Electron main process, `renderer` for the window's React tree. */
  source: CrashReportSource
  at: number
  appVersion: string
  env: CrashReportEnvironment
  /** The error's own words, scrubbed and shortened. */
  message: string
  /** Scrubbed stack frames, one per line, newest first. */
  stack: string[]
  /** False until the person at the PC has looked at it and chosen Send. */
  sent: boolean
  sentAt: number | null
}

export const CRASH_REPORT_LIMITS = {
  /** Reports kept on this PC. The oldest is dropped when a new one arrives. */
  max: 20,
  messageMax: 600,
  /** Frames kept per report; the first frames are the ones that matter. */
  stackFramesMax: 30,
  frameMax: 300,
  platformMax: 20,
  archMax: 20,
  runtimeMax: 40,
  appVersionMax: 40,
} as const

export const CRASH_REPORT_KINDS: readonly CrashReportKind[] = [
  'main-uncaught',
  'main-unhandled-rejection',
  'renderer-crash',
  'renderer-error',
]

export const CRASH_REPORT_SOURCES: readonly CrashReportSource[] = ['main', 'renderer']

const clip = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value)

// --- Scrubbing ------------------------------------------------------------
//
// Everything below is pattern based, on purpose: a report is scrubbed before
// it is written to disk, so the scrubber cannot be given a list of this
// user's details to remove (we would then have to store that list). Instead
// it removes every SHAPE that personal information takes in an error.

/** Anything that can appear in a path except a separator, a quote or a Windows-forbidden character. */
const SEG = String.raw`[^\s\\/"'<>|:*?]+`

/** Source and bundle files a frame under a USER folder may still name, with an optional `:line:column`. */
const USER_CODE_FILE_TAIL_RE = /^[\w.+-]+\.(?:tsx|jsx|mjs|cjs|ts|js|asar|node|wasm)(?::\d+(?::\d+)?)?$/

/**
 * Windows user folders (and their %USERPROFILE%-style spellings) and Unix
 * home folders, with everything beneath them — however the path is spelled
 * (either slash), and including file names with spaces. The run stops at a
 * closing bracket, a quote or the end of the line, which is where a path
 * ends in every shape an error puts one in: `open 'C:\…\x'`, `at f (C:\…\x:1:2)`,
 * or the end of the message. A path written bare inside a sentence takes the
 * rest of that sentence with it — a few lost words, never a leaked name.
 * A packaged Sentinel lives under the user's profile too, so a frame from
 * there keeps ONLY the source file it names.
 */
const USER_PATH_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]${SEG}|/(?:home|Users)/${SEG}|%(?:USERPROFILE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP)%)[^\r\n"'<>|)\]]*`,
  'gi',
)

/**
 * Any other absolute path: drive letters, UNC shares, file:// URLs. A path
 * that ends in a program's own file (source, bundle, executable, library)
 * keeps only that file name — so "...\app.asar\dist\index.js:1:2" keeps
 * index.js, not app.asar. Any other path is removed whole, since a file
 * under a folder we do not recognise may still be the user's own.
 */
const PROGRAM_FILE = String.raw`\.(?:tsx|jsx|json|mjs|cjs|ts|js|asar|node|map|wasm|exe|dll)(?::\d+(?::\d+)?)?`
// The drive letter must start a path, not be the tail of a word ("file:///C:…" is handled as a URL first).
const ABSOLUTE_CODE_PATH_RE = new RegExp(String.raw`(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\\\\)[^\r\n"'<>|()]*${PROGRAM_FILE}`, 'gi')
const ABSOLUTE_PATH_RE = /(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|:]+|file:\/\/\/?[^\s"'<>|]+/g

/** Bare URLs, including ones with embedded credentials or long query/fragment strings. */
const URL_RE = /\b(?:https?|wss?|ftp|file):\/\/[^\s"'<>]+/gi

/** Email addresses. */
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g

/** A bearer credential, whatever header or sentence it sits in. */
const BEARER_RE = /\bBearer\s+[^\s"',;<>()]+/gi
/** Device, pairing and TURN secrets, API keys and passwords, however labelled or quoted. */
const SECRET_RE = /\b(?:token|secret|password|passwd|api[_-]?key|key|auth(?:orization)?|credential)\s*[:=]\s*(?!\[redacted\])(?:"[^"]*"|'[^']*'|[^\s"',;}]+)/gi
/** Long opaque runs that carry no label at all: hex hashes, base64 tokens. */
const OPAQUE_RUN_RE = /\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g

/** Windows SIDs. */
const SID_RE = /\bS-1-[0-9]+-(?:\d+-)*\d{1,10}\b/g

/** IPv4 addresses and bracketed IPv6; localhost is fine to keep. */
const IPV4_RE = /\b(?!(?:127\.|0\.))\d{1,3}(?:\.\d{1,3}){3}\b/g
const IPV6_RE = /\[(?!::1\])[0-9A-Fa-f:]{2,}\]/g

/** Phone numbers, long enough not to be a version, a line number or a timestamp. */
const PHONE_RE = /(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{3}[\s.-]?)?\d{3}[\s.-]?\d{4}(?!\w)/g

/** Control characters, so a report can never smuggle a terminal escape or a NUL into a log. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/** `[user-path]`, or `[user-path]\index.js:1:2` when the path ends in a source file a frame can name. */
function replaceUserPath(match: string): string {
  const tail = match.split(/[\\/]/).pop() ?? ''
  const code = tail.match(USER_CODE_FILE_TAIL_RE)
  return code ? `[user-path]\\${code[0]}` : '[user-path]'
}

/**
 * Remove personal information from any string headed for a report.
 *
 * The order matters: secrets and URLs go first (so a token inside a URL is
 * gone before the URL is shortened to its host), then identifiers, then
 * user folders, then every other absolute path.
 */
export function scrubCrashText(input: string, max: number): string {
  let text = typeof input === 'string' ? input : String(input ?? '')
  text = text.replace(CONTROL_RE, '')
  text = text.replace(BEARER_RE, '[redacted]')
  text = text.replace(SECRET_RE, '[redacted]')
  text = text.replace(SID_RE, '[sid]')
  text = text.replace(OPAQUE_RUN_RE, '[redacted]')
  text = text.replace(URL_RE, (url) => {
    // Keep the shape ("to which host") and nothing else — no path, query or credentials.
    // A file:// URL has no host worth keeping: it is a path, and goes like one.
    if (/^file:/i.test(url)) return '[path]'
    try {
      const { host } = new URL(url)
      return host ? `[url:${host.replace(IPV4_RE, '[ip]').replace(IPV6_RE, '[ip]')}]` : '[url]'
    } catch {
      return '[url]'
    }
  })
  text = text.replace(USER_PATH_RE, replaceUserPath)
  text = text.replace(ABSOLUTE_CODE_PATH_RE, (match) => {
    // Keep the last segment so a frame still says which FILE, just not WHERE;
    // its :line:column stays outside the bracket, where it reads as an address.
    const [name, ...position] = (match.split(/[\\/]/).pop() ?? '').split(':')
    return `[path:${name}]${position.length ? `:${position.join(':')}` : ''}`
  })
  text = text.replace(ABSOLUTE_PATH_RE, '[path]')
  text = text.replace(EMAIL_RE, '[email]')
  text = text.replace(IPV6_RE, '[ip]')
  text = text.replace(IPV4_RE, '[ip]')
  text = text.replace(PHONE_RE, '[number]')
  return clip(text.trim(), max)
}

/** Turn a raw error (and whatever it was given) into scrubbed, bounded report fields. */
export function sanitizeCrashError(error: unknown): Pick<CrashReport, 'message' | 'stack'> {
  const err = error instanceof Error ? error : null
  const rawMessage = err?.message ?? (typeof error === 'string' ? error : error ? String(error) : '')
  const message = scrubCrashText(rawMessage || 'Unknown error', CRASH_REPORT_LIMITS.messageMax)
  const rawStack: string = err?.stack ?? ''
  const firstLine = rawMessage.trim()
  const frames = rawStack
    .split('\n')
    .map((line) => line.trim())
    // The first line of a stack repeats the message, which is kept above.
    .filter((line) => line && !(line.startsWith('Error:') || (firstLine !== '' && line.startsWith(firstLine))))
    .slice(0, CRASH_REPORT_LIMITS.stackFramesMax)
    .map((line) => scrubCrashText(line, CRASH_REPORT_LIMITS.frameMax))
  return { message, stack: frames }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown, max: number): string | null => (typeof value === 'string' && value ? scrubCrashText(value, max) : null)

/**
 * Validate something that claims to be a report. Used when the local file is
 * read back and again on the server, so a hand-edited file or a tampered
 * request can never carry unscrubbed text through to a log.
 */
export function sanitizeCrashReport(value: unknown): CrashReport | null {
  if (!isRecord(value)) return null
  const { id, kind, source, at, appVersion, env, message, stack, sent, sentAt } = value
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) return null
  if (!CRASH_REPORT_KINDS.includes(kind as CrashReportKind)) return null
  if (!CRASH_REPORT_SOURCES.includes(source as CrashReportSource)) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return null
  const version = str(appVersion, CRASH_REPORT_LIMITS.appVersionMax)
  const msg = str(message, CRASH_REPORT_LIMITS.messageMax)
  if (!version || !msg) return null
  if (!isRecord(env)) return null
  const platform = str(env.platform, CRASH_REPORT_LIMITS.platformMax)
  const arch = str(env.arch, CRASH_REPORT_LIMITS.archMax)
  const runtime = str(env.runtime, CRASH_REPORT_LIMITS.runtimeMax)
  if (!platform || !arch || !runtime) return null
  const frames = Array.isArray(stack)
    ? stack.slice(0, CRASH_REPORT_LIMITS.stackFramesMax).map((f) => scrubCrashText(f, CRASH_REPORT_LIMITS.frameMax))
    : []
  return {
    id,
    kind: kind as CrashReportKind,
    source: source as CrashReportSource,
    at: Math.round(at),
    appVersion: version,
    env: { platform, arch, runtime },
    message: msg,
    stack: frames,
    sent: sent === true,
    sentAt: typeof sentAt === 'number' && Number.isFinite(sentAt) ? Math.round(sentAt) : null,
  }
}

/** The wire format: a report without its local bookkeeping. */
export type CrashReportSubmission = Omit<CrashReport, 'sent' | 'sentAt'>

/** What sending one reviewed report came to. */
export type CrashSendResult =
  | { ok: true; report: CrashReport }
  | { ok: false; reason: 'unknown' | 'already-sent' | 'not-sent'; report: CrashReport | null }

export function toCrashSubmission(report: CrashReport): CrashReportSubmission {
  return {
    id: report.id,
    kind: report.kind,
    source: report.source,
    at: report.at,
    appVersion: report.appVersion,
    env: { ...report.env },
    message: report.message,
    stack: [...report.stack],
  }
}
