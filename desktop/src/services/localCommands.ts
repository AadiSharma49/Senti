import { runLocalAppAction } from './actions'
import type { Reply } from './assistantService'
import { deviceLang } from './greetingService'

/**
 * localCommands — the fast path that never reaches the model.
 *
 * Time, date, battery, volume and "open/close app X" are all answerable from
 * this machine alone. Answering them here means a voice turn that needs no
 * brain costs zero network round-trips — which is the whole point on low-end
 * hardware, where the LLM round-trip is measured in seconds and a clock is
 * measured in microseconds.
 *
 * The matcher is the safety-critical half. It is FULL-STRING anchored: an
 * utterance must look like a request for one of these things end to end, so
 * "what time does the bank close", "how much time is left", "it's time for
 * lunch" and "turn the volume up" all fall through to the normal flow instead
 * of being hijacked by a substring match. Anything unmatched — and any app
 * this machine doesn't recognise — returns null and the turn continues into
 * askSenti exactly as before.
 */

export type LocalCommand =
  | { kind: 'time' }
  | { kind: 'date' }
  | { kind: 'battery' }
  | { kind: 'volume' }
  | { kind: 'open_app'; app: string }
  | { kind: 'close_app'; app: string }

/** Lead-ins Whisper keeps and wakeParse deliberately does not strip. */
const LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls)\s+)+/
/** Politeness kept in the command text on purpose — stripped only for matching. */
const POLITE_LEAD = /^(?:(?:can|could|would|will|shall) (?:you|ya|u) |just )(?:please )?/
/** "what time is it, senti" — the address can trail the question too. */
const TRAILING_ADDRESS = /(?:\s+(?:senti|sentinel|buddy|bro|mate|assistant))$/

function normalize(raw: string): string {
  let text = raw.toLowerCase().replace(/[’‘]/g, "'")
  text = text.replace(/\s+/g, ' ').trim()
  text = text.replace(/[.!?…,;:]+$/g, '')
  text = text.replace(LEAD_FILLERS, '')
  text = text.replace(POLITE_LEAD, '')
  text = text.replace(TRAILING_ADDRESS, '')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Each pattern is anchored from end to end. The optional `what's` / `the` /
 * `current` lead-ins cover how people actually ask; the trailing `(?: is it)?`
 * / `(?: today)?` tails are what keeps a genuine follow-on clause ("what time
 * does the flight leave") out of the match.
 */
const TIME_PATTERNS = [
  /^(?:what(?:'s|s| is)? )?(?:the )?(?:current )?time(?: is it)?(?: now)?$/,
  /^(?:tell me|give me) (?:the |what(?:'s|s| is)? )?(?:current )?time(?: it is)?(?: now)?$/,
  /^(?:do|have|did|got|get) (?:you |ya )?(?:please )?(?:have )?(?:got )?(?:the )?time(?: now)?$/,
  /^(?:you|ya) (?:got|have) (?:the )?time(?: now)?$/,
  /^time(?: now| please| it is)?$/,
]

const DATE_PATTERNS = [
  /^(?:what(?:'s|s| is)? )?(?:the )?(?:current )?date(?: is it)?(?: today)?$/,
  /^(?:tell me|give me) (?:the |what(?:'s|s| is)? )?(?:current )?date(?: today)?$/,
  /^what(?:'s|s| is)? (?:todays|today'?s) date$/,
  /^what day (?:is|of the week is) (?:it)?(?: today)?$/,
]

const BATTERY_PATTERNS = [
  /^(?:what(?:'s|s| is)? )?(?:my |the )?(?:current )?battery(?: level| percentage| charge| status| life)?(?: now)?$/,
  /^how'?s (?:my |the )?battery(?: level| charge)?(?: left| like)?(?: now)?$/,
  /^how (?:much|is) (?:my |the )?battery(?: level| charge)?(?: left| like)?(?: now)?$/,
  /^how much battery (?:do i have|is left|is there)(?: now)?$/,
  /^(?:battery|my battery)(?: now| please)?$/,
]

const VOLUME_PATTERNS = [
  /^(?:what(?:'s|s| is)? )?(?:my |the )?(?:current )?volume(?: level| at| set to| like)?(?: now)?$/,
  /^how (?:loud|high) (?:is (?:it|the volume|the sound)|am i)(?: now)?$/,
  /^(?:tell me|give me) (?:the |my )?(?:current )?volume(?: level)?$/,
  /^(?:my |the )?volume(?: level)?(?: now| please)?$/,
]

const OPEN_RE = /^(?:open|launch|start|pull up|bring up) (?:up )?(?:the |my |a |an )?(.+)$/
const CLOSE_RE = /^(?:close|quit|exit|kill) (?:down |out of |the |my |a |an )?(.+)$/

const hits = (patterns: RegExp[], text: string): boolean => patterns.some((p) => p.test(text))

/**
 * Does this transcript ask for one of the local things — purely as text?
 *
 * Pure and synchronous on purpose: no IPC, no clock, no side effects, so the
 * whole table of accepts and rejects can be tested directly.
 */
export function matchLocalCommand(raw: string): LocalCommand | null {
  const text = normalize(raw)
  if (!text) return null

  if (hits(TIME_PATTERNS, text)) return { kind: 'time' }
  if (hits(DATE_PATTERNS, text)) return { kind: 'date' }
  if (hits(BATTERY_PATTERNS, text)) return { kind: 'battery' }
  if (hits(VOLUME_PATTERNS, text)) return { kind: 'volume' }

  // App commands are only ever a PROPOSAL: execution goes through the real
  // permission dial and the real OS resolver, and an app this machine doesn't
  // know (or isn't running) turns into null so the normal flow takes over.
  const open = OPEN_RE.exec(text)
  if (open) return { kind: 'open_app', app: open[1].trim() }
  const close = CLOSE_RE.exec(text)
  if (close) return { kind: 'close_app', app: close[1].trim() }

  return null
}

function localReply(text: string): Reply {
  return { text, audio: null, action: null }
}

/** Local OS reads, one IPC each. Missing bridge = fall through, never guess. */
async function batteryReply(): Promise<Reply | null> {
  const read = window.senti?.battery
  if (typeof read !== 'function') return null
  try {
    const status = await read()
    if (!status || typeof status.percent !== 'number') return null
    const percent = Math.max(0, Math.min(100, Math.round(status.percent)))
    return localReply(
      status.charging
        ? `The battery is at ${percent}%, plugged in and charging.`
        : `The battery is at ${percent}%.`
    )
  } catch {
    return null
  }
}

async function volumeReply(): Promise<Reply | null> {
  const read = window.senti?.volumeLevel
  if (typeof read !== 'function') return null
  try {
    const level = await read()
    if (typeof level !== 'number' || !Number.isFinite(level)) return null
    return localReply(`The volume is at ${Math.max(0, Math.min(100, Math.round(level)))}%.`)
  } catch {
    return null
  }
}

async function appReply(command: Extract<LocalCommand, { kind: 'open_app' | 'close_app' }>): Promise<Reply | null> {
  const target = command.app.trim()
  if (!target) return null
  // No bridge at all (old main process, tests, a different platform): fall
  // through rather than announce a failure that hasn't happened yet.
  const bridge = command.kind === 'open_app' ? window.senti?.openApp : window.senti?.closeApp
  if (typeof bridge !== 'function') return null
  try {
    const result = await runLocalAppAction({ name: command.kind, args: { name: target } }, 'voice')
    if (!result || result.unknown) return null // not an app this machine knows → normal flow
    return localReply(result.text)
  } catch {
    return null
  }
}

/**
 * Answer a transcript locally, or return null to send it on to the model.
 *
 * null is the fall-through contract and it is deliberately generous: missing
 * bridge, unreadable value, unrecognised app, permission denial handled by the
 * real action layer — anything that isn't a clean local answer.
 */
export async function answerLocalCommand(raw: string): Promise<Reply | null> {
  const command = matchLocalCommand(raw)
  if (!command) return null

  switch (command.kind) {
    case 'time': {
      const lang = deviceLang()
      const clock = new Intl.DateTimeFormat(lang, { hour: 'numeric', minute: '2-digit' }).format(new Date())
      return localReply(`It's ${clock}.`)
    }
    case 'date': {
      const lang = deviceLang()
      const today = new Intl.DateTimeFormat(lang, {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date())
      return localReply(`Today is ${today}.`)
    }
    case 'battery':
      return batteryReply()
    case 'volume':
      return volumeReply()
    case 'open_app':
    case 'close_app':
      return appReply(command)
  }
}