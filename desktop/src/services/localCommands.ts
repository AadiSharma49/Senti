import { runAction, runLocalAppAction } from './actions'
import type { Reply } from './assistantService'
import { parseConversationSearchQuery } from './conversationSearch'
import { isDailyBriefingQuery } from './dailyBriefing'
import { deviceLang } from './greetingService'
import {
  getRecentChangesFollowUpWindow,
  hasRecentChangesBridge,
  isRecentChangesFollowUpList,
  parseRecentChangesQuery,
  type RecentTimeWindow,
} from './recentChanges'
import { parseReminderCommand, type ReminderCommand } from './reminderParse'
import { answerReminderCommand } from './reminders'
import { executeCustomShortcut } from './shortcutExecution'
import { matchCustomShortcut, type CustomShortcut } from './shortcutMatcher'
import { useCustomShortcutStore } from '../state/customShortcutStore'
import { findMacroByName, useMacroStore } from '../state/macroStore'
import { useQuickCommandStore } from '../state/quickCommandStore'

/**
 * localCommands — the fast path that never reaches the model.
 *
 * Time, date, battery, volume and "open/close app X" are all answerable from
 * this machine alone, as are "take a screenshot", a one-line "thanks", and
 * reminders and timers. Answering them here means a voice turn that needs no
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
  | { kind: 'screenshot' }
  /** Open the quick-command palette. The choosing and the running happen there, still without the model. */
  | { kind: 'quick_command' }
  /** Set, list or cancel a reminder, timer or alarm — or one whose time was not understood. */
  | { kind: 'reminder'; command: ReminderCommand }
  /** Read-only plain-language summary of recent additions to memories, macros, and reminders. */
  | { kind: 'recent_changes'; window: RecentTimeWindow; fullList: boolean }
  /** On-demand spoken/text daily briefing ("give me my briefing"). */
  | { kind: 'daily_briefing' }
  /** Search past conversations by keyword or rough meaning ("find when I asked about the auto-updater"). */
  | { kind: 'search_conversations'; query: string }
  /** A one-line remark that needs a one-line answer, not a task. */
  | { kind: 'casual'; mood: CasualMood }
  | { kind: 'open_app'; app: string }
  | { kind: 'close_app'; app: string }
  /** Replay a stored macro by name — only ever one that exists, so "run my tests" stays unmatched. */
  | { kind: 'run_macro'; name: string }
  /** User-defined custom voice/text trigger phrase mapped to an action or macro. */
  | { kind: 'custom_shortcut'; shortcut: CustomShortcut }

export type CasualMood = 'thanks' | 'praise' | 'laugh'

/** Lead-ins Whisper keeps and wakeParse deliberately does not strip. */
const LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls)\s+)+/
/** Politeness kept in the command text on purpose — stripped only for matching. */
const POLITE_LEAD = /^(?:(?:can|could|would|will|shall) (?:you|ya|u) |just )(?:please )?/
/** "what time is it, senti" — the address can trail the question too. */
const TRAILING_ADDRESS = /(?:\s+(?:senti|sentinel|buddy|bro|mate|assistant))$/

/** A transcript reduced to what was asked: lowercase, no lead-in, no politeness, no trailing address. */
export function normalizeCommand(raw: string): string {
  return normalize(raw)
}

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

/**
 * "run my morning setup", "start the backup routine", "do my macro". The name is only a
 * proposal: it counts when a stored macro has that name, with or without a
 * trailing "routine" / "macro", and never otherwise — so "run my tests" is still
 * left to the model unless you happened to record a macro called "tests".
 */
const MACRO_TRIGGER_RE = /^(?:run|start|do|play|execute)(?: my| the)? (.+?)(?: routine| macro)?$/

export function matchMacroTrigger(text: string, names: readonly string[]): string | null {
  const match = MACRO_TRIGGER_RE.exec(text)
  if (!match) return null
  const base = match[1].trim()
  const wanted = names.map(normalizeName)
  const candidate = [base, `${base} routine`, `${base} macro`].find(name => wanted.includes(normalizeName(name)))
  return candidate ?? null
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

const OPEN_RE = /^(?:open|launch|start|pull up|bring up) (?:up )?(?:the |my |a |an )?(.+)$/ 
const CLOSE_RE = /^(?:close|quit|exit|kill) (?:down |out of |the |my |a |an )?(.+)$/

/**
 * Known built-in applications (mirroring main's `SAFE_APP_ALLOWLIST`, blocked
 * shells, and Sentinel itself) so built-in "open Chrome" / "close Slack"
 * phrases are recognized as reserved built-in app triggers while natural
 * non-app phrases like "start my day" remain available for custom shortcuts.
 */
const BUILT_IN_KNOWN_APPS: ReadonlySet<string> = new Set([
  'chrome', 'google chrome', 'edge', 'microsoft edge', 'firefox', 'brave',
  'notepad', 'wordpad', 'calculator', 'calc', 'explorer', 'files', 'file explorer',
  'task manager', 'settings', 'paint', 'snipping tool',
  'spotify', 'discord', 'steam', 'code', 'vs code', 'vscode', 'visual studio code',
  'slack', 'teams', 'zoom', 'vlc', 'obs', 'obs studio', 'notion', 'obsidian',
  'figma', 'word', 'excel', 'powerpoint', 'outlook',
  'youtube', 'google', 'gmail', 'github', 'chatgpt', 'whatsapp', 'maps',
  'cmd', 'command prompt', 'powershell', 'windows powershell', 'pwsh',
  'bash', 'git bash', 'sh', 'wsl', 'terminal', 'windows terminal', 'wt',
  'regedit', 'registry editor', 'wscript', 'cscript', 'mshta', 'taskkill',
  'senti', 'sentinel', 'control center',
])

function isBuiltInAppTarget(rawApp: string): boolean {
  const cleaned = rawApp
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ (?:app|application)$/, '')
    .trim()
  if (!cleaned) return false
  if (BUILT_IN_KNOWN_APPS.has(cleaned)) return true
  const compact = cleaned.replace(/[^a-z0-9]/g, '')
  for (const known of BUILT_IN_KNOWN_APPS) {
    if (known.replace(/[^a-z0-9]/g, '') === compact) return true
  }
  return false
}

/**
 * Screenshot requests, in the phrasing people actually use: "take a
 * screenshot", "grab my screen", "screenshot this". Like every pattern here
 * each one is anchored end to end, so "how do I take a screenshot", "my
 * screen is frozen" and "take a screenshot and email it" are NOT captures —
 * they go to the model like any other question.
 */
const SS_ART = '(?:a |an |the |my |this |that )'
const SS_SCREEN = '(?:screens?|displays?|monitors?|desktop)'
const SS_PICTURE = `(?:screenshots?|screen ?shots?|screen ?captures?|screen ?grabs?|snapshots?|snaps?|pics?|pictures?|photos?)`
const SCREENSHOT_PATTERNS = [
  // "take a screenshot", "grab a screenshot of my screen", "save a screen capture"
  new RegExp(`^(?:take|grab|snap|capture|save|get|shoot|make) (?:${SS_ART})?(?:quick |quickly )?${SS_PICTURE}(?: of (?:the |my |this |that )?${SS_SCREEN})?$`),
  // "grab my screen", "capture the screen", "take a snapshot of the display" is the line above
  new RegExp(`^(?:take|grab|snap|capture|shoot|save) (?:${SS_ART})?(?:current |entire |whole |full )?${SS_SCREEN}$`),
  // "screenshot", "a screenshot", "a quick screen capture"
  new RegExp(`^(?:${SS_ART})?(?:quick |quickly )?(?:screenshots?|screen ?shots?|screen ?captures?|screen ?grabs?)(?: again)?$`),
  // "screenshot this", "screenshot it", "screenshot my screen"
  new RegExp(`^(?:screenshots?|screen ?shots?|screen ?captures?)(?: (?:this|it|that|everything))?(?: (?:the |my |this |that )?(?:screen|display|monitor|desktop))?(?: again)?$`),
]
/** "take a screenshot, please" — the trailing politeness is not part of the request. */
const withoutPoliteTail = (text: string) => text.replace(/[,.!?;]+$/, '').replace(/ (?:please|pls)$/, '').replace(/[,.!?;]+$/, '')

const hits = (patterns: RegExp[], text: string): boolean => patterns.some((p) => p.test(text))

/**
 * "quick command", "quick commands", "open the command palette". Anchored
 * like everything here, and matched before the open/close app patterns, so
 * "open quick commands" opens the palette rather than an app of that name.
 */
const QUICK_COMMAND_PATTERNS = [
  /^(?:quick|quickly) commands?$/,
  /^(?:open|show|bring up) (?:the |my )?(?:quick )?commands?$/,
  /^(?:open|show|bring up) (?:the |my )?command palette$/,
  /^command palette$/,
]

/**
 * One-line remarks that are conversation, not a task: thanks, a compliment, a
 * laugh. Each entry is the WHOLE utterance, so "thanks for the help, now open
 * Chrome" is still a real request and reaches the model.
 */
const CASUAL_THANKS = /^(?:(?:thanks|thank you|thx|ty|cheers)(?: (?:a lot|a million|so much|very much|again|lots|man|dude|pal|buddy|bro|mate|girl))*|many thanks|much (?:appreciated|obliged)|(?:i (?:really |so )?appreciate (?:it|that|this|you)|appreciate (?:it|that|this|you))|(?:that|this) (?:was|is|'s) (?:very |really )?(?:helpful|useful|kind|generous)|that helps|you (?:saved me|are a lifesaver|'re a lifesaver))(?: (?:very|so) much)?$/
const CASUAL_PRAISE = /^(?:(?:very |so |really )?(?:nice|good|great|cool|sweet|lovely|impressive)|nice (?:one|work|job)|good (?:job|work|one|stuff)|great (?:job|work|stuff)|well done|brilliant|excellent|awesome|amazing|fantastic|superb|stellar|perfect|job well done|(?:i )?love (?:it|this)|you (?:rock|are (?:the best|a star|a legend|a lifesaver|amazing|a genius)|'re (?:the best|a star|a legend|a lifesaver|amazing|a genius))|(?:that|it)(?:'s| is| was) (?:great|awesome|amazing|perfect|brilliant|excellent|fantastic|cool|sweet|just (?:great|perfect)|exactly (?:what i (?:needed|wanted|asked for)|it)|just what i (?:needed|wanted)|very (?:helpful|useful)|really (?:helpful|useful))|(?:it|that) (?:worked|works|did (?:the trick|it)|fixed it|was easy)|worked (?:perfectly|like a charm|a treat)|exactly what i (?:needed|wanted|asked for)|just what i (?:needed|wanted)|just (?:great|perfect))$/
const CASUAL_LAUGH = /^(?:ha(?:ha)*|he(?:he)*|hee(?:hee)*|lol(?:z)?(?: lol)*|lmao|lmfao|rofl)(?: (?:ha(?:ha)*|lol|thanks|thank you|nice|nice one|good job|great))*$/

/**
 * Match only built-in exact local commands (excluding tentative open/close
 * proposals for arbitrary unknown app names and excluding custom shortcuts).
 */
export function matchBuiltInExactCommand(
  raw: string,
  macroNames: readonly string[] = [],
): Exclude<LocalCommand, { kind: 'open_app' | 'close_app' | 'custom_shortcut' }> | null {
  // "Well done" is a phrase of its own — not the filler "well" in front of
  // some other word, which the normalizer below would otherwise strip.
  if (/^[\s'"“]*well done[.!,;?]*$/i.test(raw)) return { kind: 'casual', mood: 'praise' }
  const text = normalize(raw)
  if (!text) return null

  if (hits(TIME_PATTERNS, text)) return { kind: 'time' }
  if (hits(DATE_PATTERNS, text)) return { kind: 'date' }
  if (hits(BATTERY_PATTERNS, text)) return { kind: 'battery' }
  if (hits(VOLUME_PATTERNS, text)) return { kind: 'volume' }
  if (hits(QUICK_COMMAND_PATTERNS, withoutPoliteTail(text))) return { kind: 'quick_command' }

  const shot = withoutPoliteTail(text)
  if (hits(SCREENSHOT_PATTERNS, shot)) return { kind: 'screenshot' }

  // Reminders and timers keep the speaker's own words for the task, so they
  // are read from the transcript as it was said rather than the lowered copy.
  const reminder = parseReminderCommand(raw)
  if (reminder) return { kind: 'reminder', command: reminder }

  const recent = parseRecentChangesQuery(raw)
  if (recent) return { kind: 'recent_changes', window: recent.window, fullList: recent.fullList }

  if (isDailyBriefingQuery(raw)) return { kind: 'daily_briefing' }

  const conversationSearch = parseConversationSearchQuery(raw)
  if (conversationSearch) return { kind: 'search_conversations', query: conversationSearch.query }

  const macro = matchMacroTrigger(text, macroNames)
  if (macro) return { kind: 'run_macro', name: macro }

  const casual = matchCasual(text)
  if (casual) return casual

  return null
}

/** Match built-in open/close commands targeting a known allowlisted or reserved application. */
export function matchBuiltInKnownAppCommand(
  raw: string,
): Extract<LocalCommand, { kind: 'open_app' | 'close_app' }> | null {
  const text = withoutPoliteTail(normalize(raw))
  if (!text) return null
  const open = OPEN_RE.exec(text)
  if (open) {
    const app = open[1].trim()
    if (isBuiltInAppTarget(app)) return { kind: 'open_app', app }
  }
  const close = CLOSE_RE.exec(text)
  if (close) {
    const app = close[1].trim()
    if (isBuiltInAppTarget(app)) return { kind: 'close_app', app }
  }
  return null
}

/**
 * Does this transcript ask for one of the local things — purely as text?
 *
 * Pure and synchronous on purpose: no IPC, no clock, no side effects, so the
 * whole table of accepts and rejects can be tested directly.
 */
export function matchLocalCommand(
  raw: string,
  macroNames: readonly string[] = [],
  customShortcuts: readonly CustomShortcut[] = useCustomShortcutStore.getState().shortcuts,
): LocalCommand | null {
  const exact = matchBuiltInExactCommand(raw, macroNames)
  if (exact) return exact

  const knownApp = matchBuiltInKnownAppCommand(raw)
  if (knownApp) return knownApp

  const shortcut = matchCustomShortcut(raw, customShortcuts)
  if (shortcut) return { kind: 'custom_shortcut', shortcut }

  const text = normalize(raw)
  if (!text) return null

  // App commands are only ever a PROPOSAL: execution goes through the real
  // permission dial and the real OS resolver, and an app this machine doesn't
  // know (or isn't running) turns into null so the normal flow takes over.
  const open = OPEN_RE.exec(text)
  if (open) return { kind: 'open_app', app: open[1].trim() }
  const close = CLOSE_RE.exec(text)
  if (close) return { kind: 'close_app', app: close[1].trim() }

  return null
}

/**
 * Short replies to short remarks. Every one is a handful of words on purpose:
 * the failure this fixes is "thanks" being sent to the model and coming back
 * as a paragraph.
 */
export const CASUAL_REPLIES: Record<CasualMood, readonly string[]> = {
  thanks: ['Anytime.', "You're welcome.", 'No worries.', 'Happy to help.', 'Sure thing.'],
  praise: ['Thanks!', 'Glad it helped.', 'Glad it worked.', 'Happy to help.', 'Nice.'],
  laugh: ['Haha.', 'Ha!', 'Heh.'],
}

function matchCasual(text: string): Extract<LocalCommand, { kind: 'casual' }> | null {
  if (CASUAL_THANKS.test(text)) return { kind: 'casual', mood: 'thanks' }
  if (CASUAL_PRAISE.test(text)) return { kind: 'casual', mood: 'praise' }
  if (CASUAL_LAUGH.test(text)) return { kind: 'casual', mood: 'laugh' }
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

async function appReply(command: Extract<LocalCommand, { kind: 'open_app' | 'close_app' }>, signal?: AbortSignal): Promise<Reply | null> {
  const target = command.app.trim()
  if (!target) return null
  // No bridge at all (old main process, tests, a different platform): fall
  // through rather than announce a failure that hasn't happened yet.
  const bridge = command.kind === 'open_app' ? window.senti?.openApp : window.senti?.closeApp
  if (typeof bridge !== 'function') return null
  try {
    const result = await runLocalAppAction({ name: command.kind, args: { name: target } }, 'voice', signal)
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
function followUpRecentChanges(raw: string): LocalCommand | null {
  if (!isRecentChangesFollowUpList(raw)) return null
  const window = getRecentChangesFollowUpWindow()
  return window ? { kind: 'recent_changes', window, fullList: true } : null
}

export async function answerLocalCommand(raw: string, signal?: AbortSignal): Promise<Reply | null> {
  if (signal?.aborted) return null
  const command =
    matchLocalCommand(
      raw,
      useMacroStore.getState().macros.map((m) => m.name),
      useCustomShortcutStore.getState().shortcuts,
    ) ?? followUpRecentChanges(raw)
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
    case 'quick_command':
      // Private on purpose: "quick command" is a way of driving Sentinel,
      // not something worth keeping in the conversation history.
      useQuickCommandStore.getState().setOpen(true)
      return { ...localReply('Quick commands are open.'), private: true }
    case 'casual': {
      const pool = CASUAL_REPLIES[command.mood]
      return localReply(pool[Math.floor(Math.random() * pool.length)])
    }
    case 'screenshot':
      // The real action, so the `seeScreen` permission, the confirmation
      // prompt and the action log apply exactly as for any other capture.
      // With the permission off this returns the plain refusal and nothing
      // is ever captured. It only falls through when the desktop bridge for
      // saving one is missing altogether (a browser preview, an old build).
      if (typeof window.senti?.screenshotSave !== 'function') return null
      try {
        const outcome = await runAction({ name: 'take_screenshot', args: {} }, 'voice', signal)
        return outcome ? localReply(outcome) : null
      } catch {
        return null
      }
    case 'reminder': {
      // Stored and timed by the main process, so it outlives this window. A
      // time that was not understood is answered here too — "I didn't catch
      // when" — and nothing is scheduled.
      const text = await answerReminderCommand(command.command, undefined, signal)
      return text === null ? null : { ...localReply(text), private: true }
    }
    case 'recent_changes': {
      if (!hasRecentChangesBridge()) return null
      try {
        const outcome = await runAction(
          { name: 'recent_changes', args: { window: command.window, full_list: command.fullList } },
          'voice',
          signal,
        )
        return outcome ? { ...localReply(outcome), private: true } : null
      } catch {
        return null
      }
    }
    case 'daily_briefing': {
      try {
        const outcome = await runAction({ name: 'daily_briefing', args: {} }, 'voice', signal)
        return outcome ? { ...localReply(outcome), private: true } : null
      } catch {
        return null
      }
    }
    case 'search_conversations': {
      try {
        const outcome = await runAction({ name: 'search_conversations', args: { query: command.query } }, 'voice', signal)
        return outcome ? { ...localReply(outcome), private: true } : null
      } catch {
        return null
      }
    }
    case 'open_app':
    case 'close_app':
      return appReply(command, signal)
    case 'run_macro': {
      // The real runner: the first-run / sensitive-step prompt, every step's own
      // permission and confirmation, and the action log all apply as usual.
      const macro = findMacroByName(command.name)
      if (!macro) return null
      try {
        const result = await useMacroStore.getState().run(macro, signal)
        return signal?.aborted ? null : localReply(result.text)
      } catch {
        return null
      }
    }
    case 'custom_shortcut': {
      try {
        const outcome = await executeCustomShortcut(command.shortcut, 'voice', signal)
        if (signal?.aborted) return null
        return { ...localReply(outcome.text), ...(outcome.private ? { private: true } : {}) }
      } catch {
        return null
      }
    }
  }
}