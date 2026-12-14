import { runAction } from './actions'
import type { Reply } from './assistantService'
import { normalizeCommand } from './localCommands'

/**
 * offlineActions — the desktop actions Sentinel can still carry out when the
 * model cannot be reached.
 *
 * Online, the model reads "turn it up a bit" or "lock my PC" and picks the
 * action. With no model, that understanding has to come from the words alone —
 * so this is a small, strict phrase table over the SAME allowlist the model
 * chooses from (`ACTION_PERMISSIONS`), and nothing else. It adds no new
 * abilities and skips no gates: every match is handed to `runAction`, so the
 * permission switch, the confirmation prompt, the action log and main's own
 * path and app allowlists apply exactly as they do online.
 *
 * It is consulted ONLY when Sentinel is offline or degraded, or when a model
 * call has just failed. With a working connection these phrases still go to
 * the model, which copes with far more ways of saying them.
 *
 * Like the fast path, every pattern is anchored end to end: "turn the volume
 * up" matches, "how do I turn the volume up on my TV" does not. An utterance
 * that is not unmistakably one of these gets the honest answer instead —
 * "I'm offline right now" — rather than a guess at what it might have meant.
 *
 * Left out on purpose: looking at the screen and sharing it (both need the
 * network), and the VS Code bridge (its requests are composed by the model).
 */

export interface OfflineAction {
  name: string
  args: Record<string, unknown>
}

const PC = '(?:pc|computer|laptop|machine)'
const MY = '(?:my |the |this )?'
const SOUND = '(?:volume|sound|audio)'
const A_BIT = '(?: a (?:bit|little|touch|tad))?'

const VOLUME_UP = [
  new RegExp(`^(?:turn|crank|bring|put|push) ${MY}${SOUND} up${A_BIT}$`),
  new RegExp(`^(?:turn|crank) up ${MY}${SOUND}${A_BIT}$`),
  new RegExp(`^(?:turn|crank) (?:it|that|this) up${A_BIT}$`),
  new RegExp(`^(?:raise|increase|boost) ${MY}${SOUND}${A_BIT}$`),
  new RegExp(`^${SOUND} up${A_BIT}$`),
  /^(?:make (?:it|that|this) )?(?:a (?:bit|little|touch|tad) )?louder$/,
]

const VOLUME_DOWN = [
  new RegExp(`^(?:turn|bring|put) ${MY}${SOUND} down${A_BIT}$`),
  new RegExp(`^turn down ${MY}${SOUND}${A_BIT}$`),
  new RegExp(`^turn (?:it|that|this) down${A_BIT}$`),
  new RegExp(`^(?:lower|decrease|reduce) ${MY}${SOUND}${A_BIT}$`),
  new RegExp(`^${SOUND} down${A_BIT}$`),
  /^(?:make (?:it|that|this) )?(?:a (?:bit|little|touch|tad) )?(?:quieter|softer)$/,
]

// The mute key is a toggle on Windows, so "unmute" is the same press.
const MUTE = [
  new RegExp(`^(?:mute|unmute)(?: (?:it|everything|${MY}(?:${SOUND}|${PC}|speakers?)))?$`),
  new RegExp(`^silence ${MY}(?:${SOUND}|${PC}|speakers?)$`),
]

const LOCK = [
  new RegExp(`^lock ${MY}(?:${PC}|screen|workstation)$`),
  new RegExp(`^lock (?:it|this) up$`),
]

const SHOW_DESKTOP = [
  /^(?:show|go to|take me to|back to) (?:me )?(?:my |the )?desktop$/,
  /^minimi[sz]e (?:everything|all|all (?:my |the )?windows|(?:my |the )?windows)$/,
  /^hide (?:everything|all (?:my |the )?windows)$/,
]

const CLOSE_CURRENT = [
  /^close (?:this|that|it)$/,
  /^close (?:this|that|the|the current|the active|my current) (?:window|app|application|program|tab)$/,
]

const POWER: [mode: 'sleep' | 'restart' | 'shutdown', patterns: RegExp[]][] = [
  ['sleep', [
    new RegExp(`^(?:put|send) ${MY}${PC} to sleep$`),
    new RegExp(`^sleep ${MY}${PC}$`),
  ]],
  ['restart', [
    new RegExp(`^(?:restart|reboot) ${MY}${PC}$`),
  ]],
  ['shutdown', [
    new RegExp(`^(?:shut ?down|turn off|power off|power down|switch off) ${MY}${PC}$`),
    new RegExp(`^(?:shut|turn|power|switch) ${MY}${PC} (?:down|off)$`),
  ]],
]

const CLEAN_TEMP = [
  /^(?:clean(?: up)?|clear(?: out)?|delete|remove|get rid of) (?:my |the |all |all (?:my |the ))?(?:temp|temporary|junk) files$/,
]

const EMPTY_BIN = [
  /^(?:empty|clear(?: out)?) (?:my |the )?(?:recycle bin|recycling bin|trash|bin)$/,
]

/** The six folders main will open, by every name it already accepts for them. */
const FOLDER_ROOTS: Record<string, string> = {
  desktop: 'desktop',
  documents: 'documents',
  docs: 'documents',
  downloads: 'downloads',
  pictures: 'pictures',
  photos: 'pictures',
  images: 'pictures',
  videos: 'videos',
  movies: 'videos',
  music: 'music',
}
const FOLDER_NAMES = Object.keys(FOLDER_ROOTS).join('|')
const OPEN_FOLDER = [
  new RegExp(`^(?:open|pull up|bring up|show(?: me)?|go to) (?:up )?(?:my |the )?(${FOLDER_NAMES}) (?:folder|directory)$`),
  // "open my downloads" — but not "show my desktop", which means minimise everything.
  new RegExp(`^(?:open|pull up|bring up) (?:up )?(?:my |the )?(${FOLDER_NAMES})$`),
]

const OPEN_FILE = /^(?:open|find) (?:my |the |a )?file (?:called |named )?(.+)$/
const REVEAL = /^(?:show|reveal|find) (?:me )?(?:my |the )?(.+?) in (?:file |windows )?explorer$/
const FOCUS = /^switch (?:over |back )?to (?:my |the )?(.+?)(?: window| app)?$/
/** Taken from what was actually said, so the fact keeps its own capitals and spelling. */
const REMEMBER = /^\s*(?:(?:hey|ok|okay|please|and|so)[,\s]+)*(?:can you |could you |please )*remember that\s+(.+?)[\s.!]*$/i

const hits = (patterns: RegExp[], text: string) => patterns.some((p) => p.test(text))

/**
 * Is this, word for word, a request for one allowlisted desktop action?
 * Pure and synchronous: no IPC, no clock, nothing happens.
 */
export function matchOfflineAction(raw: string): OfflineAction | null {
  const remember = REMEMBER.exec(raw)
  if (remember) {
    const fact = remember[1].replace(/\s+/g, ' ').trim().slice(0, 300)
    return fact.length >= 3 ? { name: 'remember', args: { fact } } : null
  }

  // Speech-to-text punctuates: "Turn the volume up, please." is the same request.
  const text = normalizeCommand(raw)
    .replace(/[,;]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ (?:please|pls|for me|now|right now)$/, '')
    .trim()
  if (!text) return null

  if (hits(VOLUME_UP, text)) return { name: 'set_volume', args: { direction: 'up' } }
  if (hits(VOLUME_DOWN, text)) return { name: 'set_volume', args: { direction: 'down' } }
  if (hits(MUTE, text)) return { name: 'set_volume', args: { direction: 'mute' } }
  if (hits(LOCK, text)) return { name: 'lock_workstation', args: {} }
  if (hits(SHOW_DESKTOP, text)) return { name: 'show_desktop', args: {} }
  if (hits(CLOSE_CURRENT, text)) return { name: 'close_current', args: {} }
  for (const [mode, patterns] of POWER) {
    if (hits(patterns, text)) return { name: 'power', args: { mode } }
  }
  if (hits(CLEAN_TEMP, text)) return { name: 'clean_temp', args: {} }
  if (hits(EMPTY_BIN, text)) return { name: 'empty_recycle_bin', args: {} }

  for (const pattern of OPEN_FOLDER) {
    const folder = pattern.exec(text)
    if (folder) return { name: 'open_folder', args: { root: FOLDER_ROOTS[folder[1]] } }
  }
  const file = OPEN_FILE.exec(text)
  if (file) return { name: 'open_file', args: { query: file[1].trim().slice(0, 80) } }
  const reveal = REVEAL.exec(text)
  if (reveal) return { name: 'reveal_in_explorer', args: { query: reveal[1].trim().slice(0, 80) } }
  const focus = FOCUS.exec(text)
  if (focus) return { name: 'focus_window', args: { name: focus[1].trim().slice(0, 60) } }

  return null
}

/**
 * Carry out the action a transcript unmistakably asks for, and say what
 * happened — or null when it is not one of these, so the caller can say that
 * the model is unavailable instead.
 */
export async function answerOfflineAction(raw: string, signal?: AbortSignal): Promise<Reply | null> {
  if (signal?.aborted) return null
  const action = matchOfflineAction(raw)
  if (!action) return null
  let outcome: string | null
  try {
    outcome = await runAction(action, 'voice', signal)
  } catch {
    outcome = "That didn't work just now."
  }
  // `remember` writes to Sentinel's own memory file and has nothing to report.
  const text = outcome ?? (action.name === 'remember' ? "Got it — I'll remember that." : 'Done.')
  return { text, audio: null, action: null, ...(action.name === 'remember' ? { private: true } : {}) }
}
