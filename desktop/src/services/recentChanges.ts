import {
  describeMoment,
  describeRemaining,
  reminderLabel,
  type Reminder,
} from '../../../shared/reminderTypes'
import { useReminderStore } from '../state/reminderStore'
import type { SentinelMemory } from '../vite-env'
import { deviceLang } from './greetingService'

/**
 * recentChanges — read-only plain-language summary of recent additions across
 * memories, macros, and reminders, scoped to `today`, `yesterday`, or `this week`.
 *
 * This never duplicates data or creates a new store: on the desktop it queries
 * the existing `memoryList`, `macroList` and `reminderList` stores directly,
 * while keeping all three categories first-class in the pure filter and
 * summarizer.
 */

export type RecentTimeWindow = 'today' | 'yesterday' | 'week'
export type RecentCategory = 'memories' | 'macros' | 'reminders'

export interface RecentMacro {
  id?: string
  name: string
  trigger?: string
  description?: string
  createdAt: number
}

export interface RecentChangesStores {
  memories?: readonly SentinelMemory[]
  macros?: readonly RecentMacro[]
  reminders?: readonly Reminder[]
}

export interface FilteredRecentChanges {
  window: RecentTimeWindow
  since: number
  until: number
  memories: SentinelMemory[]
  macros: RecentMacro[]
  reminders: Reminder[]
}

export interface RecentChangesOptions {
  window?: RecentTimeWindow | string
  fullList?: boolean
  /** Keep the recap strictly to one compact sentence without a follow-up prompt. */
  oneLine?: boolean
  now?: number
  locale?: string
}

export interface RecentChangesSummary {
  window: RecentTimeWindow
  fullList: boolean
  text: string
  categories: RecentCategory[]
  counts: Record<RecentCategory, number>
  truncated: boolean
}

export interface ParsedRecentChangesQuery {
  window: RecentTimeWindow
  fullList: boolean
}

export const RECENT_WEEK_MS = 7 * 24 * 60 * 60_000
/** Tolerate small clock skew without accepting corrupt far-future timestamps. */
const CLOCK_SKEW_MS = 60_000
/** Maximum examples per category in the default short conversational answer. */
export const SHORT_PREVIEW_LIMIT = 2
/** How long a bare "show me the full list" follow-up remembers the last window. */
const FOLLOW_UP_TTL_MS = 2 * 60_000

let lastFollowUp: { window: RecentTimeWindow; at: number } | null = null

export function noteRecentChangesFollowUp(window: RecentTimeWindow, now = Date.now()): void {
  lastFollowUp = { window, at: now }
}

export function getRecentChangesFollowUpWindow(now = Date.now()): RecentTimeWindow | null {
  if (!lastFollowUp) return null
  if (now - lastFollowUp.at > FOLLOW_UP_TTL_MS || now < lastFollowUp.at - CLOCK_SKEW_MS) {
    lastFollowUp = null
    return null
  }
  return lastFollowUp.window
}

export function resetRecentChangesFollowUp(): void {
  lastFollowUp = null
}

export function normalizeRecentWindow(raw?: unknown): RecentTimeWindow {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toLowerCase()
    if (cleaned === 'today' || cleaned === 'day') return 'today'
    if (cleaned === 'yesterday') return 'yesterday'
  }
  return 'week'
}

export function recentWindowBounds(
  window: RecentTimeWindow,
  now = Date.now(),
): { since: number; until: number } {
  const today = new Date(now)
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, 0).getTime()
  if (window === 'today') {
    return { since: startOfToday, until: now + CLOCK_SKEW_MS }
  }
  if (window === 'yesterday') {
    const since = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 0, 0, 0, 0).getTime()
    return { since, until: startOfToday - 1 }
  }
  return { since: now - RECENT_WEEK_MS, until: now + CLOCK_SKEW_MS }
}

function inTimeWindow(createdAt: unknown, since: number, until: number): createdAt is number {
  return typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt >= since && createdAt <= until
}

/**
 * Pure time-window filter across memories, macros, and reminders.
 * Excludes entries older than the window, malformed records, and far-future timestamps,
 * returning each category sorted newest-first without mutating inputs.
 */
export function filterRecentChanges(
  stores: RecentChangesStores,
  windowRaw?: RecentTimeWindow | string,
  now = Date.now(),
): FilteredRecentChanges {
  const window = normalizeRecentWindow(windowRaw)
  const { since, until } = recentWindowBounds(window, now)

  const memories = Array.isArray(stores.memories)
    ? stores.memories
        .filter(
          (m): m is SentinelMemory =>
            Boolean(
              m &&
                typeof m === 'object' &&
                typeof m.text === 'string' &&
                m.text.trim().length > 0 &&
                inTimeWindow(m.createdAt, since, until),
            ),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
    : []

  const macros = Array.isArray(stores.macros)
    ? stores.macros
        .filter(
          (m): m is RecentMacro =>
            Boolean(
              m &&
                typeof m === 'object' &&
                typeof m.name === 'string' &&
                m.name.trim().length > 0 &&
                inTimeWindow(m.createdAt, since, until),
            ),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
    : []

  const reminders = Array.isArray(stores.reminders)
    ? stores.reminders
        .filter(
          (r): r is Reminder =>
            Boolean(
              r &&
                typeof r === 'object' &&
                (r.kind === 'reminder' || r.kind === 'timer' || r.kind === 'alarm') &&
                typeof r.text === 'string' &&
                typeof r.dueAt === 'number' &&
                Number.isFinite(r.dueAt) &&
                inTimeWindow(r.createdAt, since, until),
            ),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
    : []

  return { window, since, until, memories, macros, reminders }
}

function cleanInline(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[""“”'`]+|[""“”'`]+$/g, '')
    .replace(/[.?!;,\s]+$/, '')
    .trim()
}

function clampWords(text: string, maxChars: number): string {
  const normalized = cleanInline(text)
  if (normalized.length <= maxChars) return normalized
  const slice = normalized.slice(0, Math.max(1, maxChars - 1))
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[.?!;,\s]+$/, '')}…`
}

function formatMemoryPreview(memory: SentinelMemory, maxChars: number): string {
  return `"${clampWords(memory.text, maxChars)}"`
}

function formatMacroPreview(macro: RecentMacro, maxChars: number, includeDetail: boolean): string {
  const name = clampWords(macro.name, maxChars)
  if (includeDetail && typeof macro.description === 'string' && cleanInline(macro.description)) {
    return `"${name}" (${clampWords(macro.description, 80)})`
  }
  return `"${name}"`
}

function formatReminderPreview(reminder: Reminder, now: number, locale?: string, maxChars = 60): string {
  const trimmed: Reminder = reminder.text
    ? { ...reminder, text: clampWords(reminder.text, maxChars) }
    : reminder
  if (trimmed.kind === 'timer' && trimmed.durationMs) {
    const remaining = describeRemaining(trimmed.dueAt - now)
    return remaining === 'now'
      ? `${reminderLabel(trimmed)} due now`
      : `${reminderLabel(trimmed)} with ${remaining} left`
  }
  return `${reminderLabel(trimmed)} ${describeMoment(trimmed.dueAt, now, locale)}`
}

function reminderCategoryNoun(reminders: readonly Reminder[]): [one: string, many: string] {
  if (reminders.every((r) => r.kind === 'timer')) return ['timer', 'timers']
  if (reminders.every((r) => r.kind === 'alarm')) return ['alarm', 'alarms']
  if (reminders.every((r) => r.kind === 'reminder')) return ['reminder', 'reminders']
  return ['reminder', 'reminders and timers']
}

function formatPreviewExamples(items: string[], total: number): string {
  if (items.length === 1) return total > 1 ? `including ${items[0]}` : items[0]
  if (total === 2) return `${items[0]} and ${items[1]}`
  return `including ${items[0]} and ${items[1]}`
}

function joinClauses(clauses: string[]): string {
  if (clauses.length === 1) return clauses[0]
  if (clauses.length === 2) return `${clauses[0]}, and ${clauses[1]}`
  return `${clauses.slice(0, -1).join(', ')}, and ${clauses[clauses.length - 1]}`
}

/**
 * Summarize recent additions across memories, macros, and reminders.
 *
 * Categories with nothing new to report are omitted completely — never padded
 * with placeholder or fabricated items. Keep the summary short and
 * conversational unless `fullList` is explicitly requested.
 */
export function summarizeRecentChanges(
  stores: RecentChangesStores,
  options: RecentChangesOptions = {},
): RecentChangesSummary {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const fullList = options.fullList === true
  const filtered = filterRecentChanges(stores, options.window, now)
  const { window, memories, macros, reminders } = filtered
  const locale = options.locale

  const counts: Record<RecentCategory, number> = {
    memories: memories.length,
    macros: macros.length,
    reminders: reminders.length,
  }

  const categories: RecentCategory[] = []
  if (memories.length > 0) categories.push('memories')
  if (macros.length > 0) categories.push('macros')
  if (reminders.length > 0) categories.push('reminders')

  if (categories.length === 0) {
    const emptyText =
      window === 'today'
        ? 'Nothing new so far today.'
        : window === 'yesterday'
          ? 'Nothing new added yesterday.'
          : 'Nothing new added this week.'
    return {
      window,
      fullList,
      text: emptyText,
      categories,
      counts,
      truncated: false,
    }
  }

  if (fullList) {
    const sections: string[] = []
    if (memories.length > 0) {
      const items = memories.map((m) => formatMemoryPreview(m, 180)).join('; ')
      sections.push(`Memories (${memories.length}): ${items}.`)
    }
    if (macros.length > 0) {
      const items = macros.map((m) => formatMacroPreview(m, 100, true)).join('; ')
      sections.push(`Macros (${macros.length}): ${items}.`)
    }
    if (reminders.length > 0) {
      const items = reminders.map((r) => formatReminderPreview(r, now, locale, 140)).join('; ')
      sections.push(`Reminders (${reminders.length}): ${items}.`)
    }
    const lead =
      window === 'today'
        ? "Here's the full list from today:"
        : window === 'yesterday'
          ? "Here's the full list from yesterday:"
          : "Here's the full list from this week:"
    return {
      window,
      fullList: true,
      text: `${lead} ${sections.join(' ')}`,
      categories,
      counts,
      truncated: false,
    }
  }

  const oneLine = options.oneLine === true
  const previewLimit = oneLine && categories.length > 1 ? 1 : SHORT_PREVIEW_LIMIT
  const memoryMaxChars = oneLine ? (categories.length > 1 ? 30 : 38) : 72
  const itemMaxChars = oneLine ? (categories.length > 1 ? 26 : 34) : 60
  const clauses: string[] = []
  if (memories.length > 0) {
    const previews = memories.slice(0, previewLimit).map((m) => formatMemoryPreview(m, memoryMaxChars))
    const noun = memories.length === 1 ? 'new memory' : 'new memories'
    clauses.push(`I noted ${memories.length} ${noun} (${formatPreviewExamples(previews, memories.length)})`)
  }
  if (macros.length > 0) {
    const previews = macros.slice(0, previewLimit).map((m) => formatMacroPreview(m, itemMaxChars, false))
    const noun = macros.length === 1 ? 'macro' : 'macros'
    clauses.push(`we set up ${macros.length} ${noun} (${formatPreviewExamples(previews, macros.length)})`)
  }
  if (reminders.length > 0) {
    const previews = reminders
      .slice(0, previewLimit)
      .map((r) => formatReminderPreview(r, now, locale, itemMaxChars))
    const [one, many] = reminderCategoryNoun(reminders)
    const noun = reminders.length === 1 ? one : many
    clauses.push(`we set ${reminders.length} ${noun} (${formatPreviewExamples(previews, reminders.length)})`)
  }

  const truncated =
    memories.length > previewLimit ||
    macros.length > previewLimit ||
    reminders.length > previewLimit
  const total = memories.length + macros.length + reminders.length
  const lead = window === 'today' ? 'Today' : window === 'yesterday' ? 'Yesterday' : 'This week'
  const tail = truncated && !oneLine ? ` Ask for the full list if you want all ${total}.` : ''

  return {
    window,
    fullList: false,
    text: `${lead}, ${joinClauses(clauses)}.${tail}`,
    categories,
    counts,
    truncated,
  }
}

/**
 * Single-line yesterday recap built directly on `summarizeRecentChanges` so
 * Daily Briefing reuses the same store filter and plain-language summarizer.
 */
export function summarizeYesterdayRecentChanges(
  stores: RecentChangesStores,
  options: Omit<RecentChangesOptions, 'window' | 'fullList' | 'oneLine'> = {},
): RecentChangesSummary {
  return summarizeRecentChanges(stores, {
    ...options,
    window: 'yesterday',
    fullList: false,
    oneLine: true,
  })
}

// --- Utterance matching -----------------------------------------------

const LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls|and|also)[,\s]+)+/
const POLITE_LEAD = /^(?:(?:can|could|would|will|shall) (?:you|ya|u) |just |i'd like you to |i want you to )(?:please )?/
const TRAILING_ADDRESS = /(?:[,\s]+(?:please|pls|thanks|thank you|senti|sentinel|buddy|bro|mate|assistant))+$/

function normalizeQuery(raw: string): string {
  let text = raw.toLowerCase().replace(/[’‘]/g, "'")
  text = text.replace(/\s+/g, ' ').trim()
  text = text.replace(/[.!?…,;:]+$/g, '')
  text = text.replace(LEAD_FILLERS, '')
  text = text.replace(POLITE_LEAD, '')
  text = text.replace(TRAILING_ADDRESS, '')
  text = text.replace(/[.!?…,;:]+$/g, '')
  return text.replace(/\s+/g, ' ').trim()
}

const TODAY_PHRASE = '(?:(?:so far |earlier )?today)'
const YESTERDAY_PHRASE = 'yesterday'
const WEEK_PHRASE =
  '(?:this week|(?:(?:in|over|from|during|for) )?(?:the )?(?:past|last) (?:week|7 days|seven days)|lately|recently|of late)'
const WINDOW_CAPTURE = `(${TODAY_PHRASE}|${YESTERDAY_PHRASE}|${WEEK_PHRASE})`

const TRAILING_FULL_LIST =
  /(?:[\s,—–-]+|(?: and| please)+ )(?:(?:show|give|tell|read)(?: me| out)? )?(?:the )?(?:full|complete|entire|whole) list$/
const LEADING_FULL_LIST =
  /^(?:(?:show|give|tell|read)(?: me| out)? )?(?:the )?(?:full|complete|entire|whole) list of (.+)$/
const LIST_EVERYTHING =
  /^list (?:all|every|everything)(?: of)? (?:the )?(.+)$/
const BARE_FOLLOW_UP_LIST =
  /^(?:(?:(?:show|give|tell|read)(?: me| out)? )?(?:the )?(?:full|complete|entire|whole) list|list (?:all of them|them all|everything))$/

const LEARNED_VERBS = '(?:learned|learnt|learn|remembered|remember|picked up|pick up|noted|note|saved|save|stored|store)'
const SETUP_VERBS = '(?:set up|added|add|configured|configure)'
const STORE_NOUNS = '(?:memories|macros)(?:[,\\s]+(?:and |or )?(?:memories|macros|reminders))*'

const CORE_PATTERNS: RegExp[] = [
  // "what have you learned about me lately", "what did you learn about me today"
  new RegExp(
    `^(?:(?:tell me|summarize|summarise|show me) )?what (?:have you|did you|you've|you have) ${LEARNED_VERBS}(?: about me)? ${WINDOW_CAPTURE}$`,
  ),
  // "what you've learned about me lately" (also reached after "show me the full list of ...")
  new RegExp(`^(?:(?:tell me|summarize|summarise|show me) )?what you(?:'ve| have)? ${LEARNED_VERBS}(?: about me)? ${WINDOW_CAPTURE}$`),
  new RegExp(`^what you ${LEARNED_VERBS}(?: about me)? ${WINDOW_CAPTURE}$`),
  // "what new memories do you have this week", "what memories did you save today"
  new RegExp(
    `^what (?:new )?memories (?:do you have|have you got|did (?:you|we) (?:save|add)|have (?:you|we) (?:saved|added)|were (?:saved|added))(?: (?:from|for|in))? ${WINDOW_CAPTURE}$`,
  ),
  // "what did we set up this week", "what have we added today"
  new RegExp(
    `^(?:(?:tell me|summarize|summarise|show me) )?what (?:did (?:we|i|you)|have (?:we|i|you)) ${SETUP_VERBS}(?: together)? ${WINDOW_CAPTURE}$`,
  ),
  new RegExp(`^(?:(?:tell me|summarize|summarise|show me) )?what (?:we|i|you)(?:'ve| have)? ${SETUP_VERBS}(?: together)? ${WINDOW_CAPTURE}$`),
  new RegExp(`^what was ${SETUP_VERBS} ${WINDOW_CAPTURE}$`),
  // "what changed recently", "what's changed today", "what has changed this week"
  new RegExp(
    `^(?:(?:tell me|summarize|summarise|show me|give me) )?(?:a )?(?:summary of )?what(?:'s| has| have)? changed ${WINDOW_CAPTURE}$`,
  ),
  new RegExp(`^(?:things )?(?:that )?(?:have )?changed ${WINDOW_CAPTURE}$`),
  // "recent changes", "summarize recent changes", "recent changes today"
  new RegExp(
    `^(?:(?:summarize|summarise|show me|give me|tell me|what are) )?(?:the |my |our )?recent changes(?: (?:from|for|in)? ${WINDOW_CAPTURE})?$`,
  ),
  // "what's new with my setup this week"
  new RegExp(`^what(?:'s| is) new (?:with you|with (?:my|our) setup|in (?:my|our) setup|in memory) ${WINDOW_CAPTURE}$`),
  // "what memories, macros, and reminders did we add this week", "what macros did we set up today"
  new RegExp(
    `^what ${STORE_NOUNS} (?:did (?:we|i|you) ${SETUP_VERBS}|have (?:we|i|you) ${SETUP_VERBS}|were ${SETUP_VERBS}) ${WINDOW_CAPTURE}$`,
  ),
  new RegExp(`^(?:new )?${STORE_NOUNS}(?: (?:added|saved|set up))?(?: (?:from|for|in))? ${WINDOW_CAPTURE}$`),
]

const TODAY_RE = new RegExp(`^${TODAY_PHRASE}$`)
const YESTERDAY_RE = new RegExp(`^${YESTERDAY_PHRASE}$`)

function matchCoreWindow(clause: string): RecentTimeWindow | null {
  for (const pattern of CORE_PATTERNS) {
    const match = pattern.exec(clause)
    if (match) {
      const captured = match[1]?.trim() ?? ''
      if (captured && TODAY_RE.test(captured)) return 'today'
      if (captured && YESTERDAY_RE.test(captured)) return 'yesterday'
      return 'week'
    }
  }
  return null
}

/**
 * Pure text parser for "what changed recently" questions.
 * Returns `{ window, fullList }` or `null` when the utterance is not asking
 * for recent additions to memories, macros, and reminders.
 */
export function parseRecentChangesQuery(raw: string): ParsedRecentChangesQuery | null {
  let text = normalizeQuery(raw)
  if (!text) return null

  let fullList = false
  if (TRAILING_FULL_LIST.test(text)) {
    fullList = true
    text = text.replace(TRAILING_FULL_LIST, '').replace(/[.!?…,;:—–-]+$/g, '').trim()
  }

  const leadingFull = LEADING_FULL_LIST.exec(text)
  if (leadingFull) {
    fullList = true
    text = leadingFull[1].trim()
  } else {
    const listAll = LIST_EVERYTHING.exec(text)
    if (listAll) {
      const rest = listAll[1].trim()
      // "list everything you learned about me lately" -> "what you learned about me lately"
      const normalizedRest = /^(?:you|we|i)\b/.test(rest)
        ? `what ${rest}`
        : /^that changed\b/.test(rest)
          ? `what ${rest.slice(5)}`
          : rest
      const win = matchCoreWindow(normalizedRest)
      return win ? { window: win, fullList: true } : null
    }
  }

  const window = matchCoreWindow(text)
  if (!window) return null
  return { window, fullList }
}

/** True for a bare follow-up like "show me the full list" right after a summary. */
export function isRecentChangesFollowUpList(raw: string): boolean {
  const text = normalizeQuery(raw)
  return BARE_FOLLOW_UP_LIST.test(text)
}

// --- Live read-only store access --------------------------------------

export function hasRecentChangesBridge(): boolean {
  const bridge = globalThis.window?.senti
  return (
    typeof bridge?.memoryList === 'function' ||
    typeof bridge?.reminderList === 'function' ||
    useReminderStore.getState().loaded
  )
}

/**
 * Read-only query against the existing memory and reminder stores on this PC.
 * Throws if an available IPC reader rejects so callers never report an empty
 * summary when storage could not be read.
 */
export async function readRecentChangesStores(
  prefetched?: Pick<RecentChangesStores, 'memories' | 'reminders'>,
): Promise<RecentChangesStores> {
  const bridge = globalThis.window?.senti

  const memories =
    prefetched?.memories !== undefined
      ? prefetched.memories
      : typeof bridge?.memoryList === 'function'
        ? await bridge.memoryList()
        : []

  let reminders: readonly Reminder[] = []
  if (prefetched?.reminders !== undefined) {
    reminders = prefetched.reminders
  } else if (typeof bridge?.reminderList === 'function') {
    const list = await bridge.reminderList()
    reminders = Array.isArray(list) ? list : []
  } else if (useReminderStore.getState().loaded) {
    reminders = useReminderStore.getState().pending
  }

  // Macros are kept by main like memories and reminders; with no bridge to ask
  // (a browser preview, a unit test) the honest answer is none, not a guess.
  let macros: readonly RecentMacro[] = []
  if (typeof bridge?.macroList === 'function') {
    const list = await bridge.macroList()
    if (Array.isArray(list)) macros = list
  }

  return {
    memories: Array.isArray(memories) ? memories : [],
    macros,
    reminders: Array.isArray(reminders) ? reminders : [],
  }
}

export async function collectRecentChangesSummary(
  options: RecentChangesOptions = {},
): Promise<RecentChangesSummary> {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const stores = await readRecentChangesStores()
  const summary = summarizeRecentChanges(stores, {
    ...options,
    now,
    locale: options.locale ?? deviceLang(),
  })
  noteRecentChangesFollowUp(summary.window, now)
  return summary
}
