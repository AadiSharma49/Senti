import {
  CONVERSATION_RANK_MAX_CANDIDATES,
  CONVERSATION_RANK_QUERY_MAX_CHARS,
  CONVERSATION_RANK_SNIPPET_MAX_CHARS,
  CONVERSATION_RANK_TOTAL_CHARS,
  CONVERSATION_SEARCH_CONTEXT_MAX_CHARS,
  CONVERSATION_SEARCH_DEFAULT_LIMIT,
  CONVERSATION_SEARCH_SCAN_LIMIT,
  CONVERSATION_SEARCH_SNIPPET_MAX_CHARS,
  clampResultLimit,
  clampScanLimit,
  sanitizeRankRequest,
  type ConversationRankCandidate,
  type ConversationRankRequest,
  type ConversationRankResponse,
} from '../../../shared/conversationSearchTypes'
import { validatedConversationLog, type ConversationRole, type ConversationTurn } from '../../../shared/conversationTypes'
import { useConversationLogStore } from '../state/conversationLogStore'
import { useSettingsStore } from '../state/settingsStore'
import { api } from './api'
import { fullyOnline } from './connectivity'
import { deviceLang } from './greetingService'

/**
 * conversationSearch — search past conversations stored in the existing
 * conversation log (`conversations.json` / `useConversationLogStore`) by
 * keyword or rough meaning.
 *
 * Design invariants:
 * - Reuses the single existing conversation log; never writes a second store.
 * - Strictly respects `useSettingsStore.conversationHistory`: when logging is
 *   disabled, search refuses to scan or upload anything and explicitly tells
 *   the user that conversation history is turned off.
 * - Caps both how many recent turns are scanned (`CONVERSATION_SEARCH_SCAN_LIMIT`)
 *   and how much text is ever sent to the optional LLM-assisted ranking step
 *   (`CONVERSATION_RANK_MAX_CANDIDATES`, `CONVERSATION_RANK_SNIPPET_MAX_CHARS`,
 *   `CONVERSATION_RANK_TOTAL_CHARS`).
 * - Works offline using local keyword, compound-word, stem, and concept-group
 *   matching; when online and local keyword matching finds no direct hit (or
 *   when semantic ranking is explicitly requested), falls back to the capped
 *   `/api/device/conversation-search` ranker.
 */

export const CONVERSATION_SEARCH_PATH = '/api/device/conversation-search'

export type ConversationSearchStatus =
  | 'ok'
  | 'empty_query'
  | 'logging_disabled'
  | 'no_history'
  | 'no_matches'

export type ConversationMatchKind = 'keyword' | 'meaning'

export interface ConversationHitContext {
  role: ConversationRole
  text: string
}

export interface ConversationSearchHit {
  /** Matched turn's id — matches `conversation:${id}` in ConversationHistory. */
  id: string
  conversationId: string
  role: ConversationRole
  at: number
  dateLabel: string
  snippet: string
  /** Paired turn from the same exchange (the question or the reply), if present. */
  context: ConversationHitContext | null
  matchKind: ConversationMatchKind
  score: number
}

export interface ConversationSearchResult {
  status: ConversationSearchStatus
  query: string
  hits: ConversationSearchHit[]
  totalMatches: number
  scannedTurns: number
  totalTurns: number
  scanTruncated: boolean
  resultCapped: boolean
  usedLlmRanking: boolean
  llmCandidateCount: number
  spoken: string
}

export type ConversationLlmRanker = (
  req: ConversationRankRequest,
  signal?: AbortSignal,
) => Promise<ConversationRankResponse | null>

export interface ConversationSearchOptions {
  /** Override whether conversation logging is enabled (defaults to settingsStore). */
  enabled?: boolean
  /** Maximum results returned (clamped to 1..CONVERSATION_SEARCH_MAX_RESULTS). */
  limit?: number
  /** Maximum recent turns scanned (clamped to 1..CONVERSATION_SEARCH_SCAN_LIMIT). */
  scanLimit?: number
  /** Allow calling `/api/device/conversation-search` when local keywords miss. */
  allowLlmRanking?: boolean
  /** Run LLM-assisted ranking even when local keyword hits exist. */
  forceLlmRanking?: boolean
  /** Custom ranker (used by tests to verify payload caps without a live network). */
  ranker?: ConversationLlmRanker
  locale?: string
  signal?: AbortSignal
}

export const LOGGING_DISABLED_MESSAGE =
  "Conversation history is turned off in Settings, so Sentinel isn't logging conversations to search. Turn on Conversation history in the Control Center to log and search future chats."

// --- Voice query parsing --------------------------------------------------

const LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls)\s+)*(?:(?:senti|sentinel)\s*,?\s+)?(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls)\s+)*/i
const POLITE_LEAD = /^(?:(?:can|could|would|will|shall)\s+(?:you|ya|u)\s+|just\s+)(?:please\s+)?/i
const TRAILING_ADDRESS = /(?:\s*,?\s*(?:senti|sentinel|buddy|bro|mate|assistant))$/i
const TRAILING_POLITE = /(?:\s*,?\s*(?:please|pls))$/i

const SEARCH_VERB = '(?:find|look up|check|show(?: me)?|pull up|search(?: for)?|recall|remember)'
const CONV_NOUN = '(?:(?:past|previous|old|earlier|saved|my|our)\\s+)*(?:conversations?|chats?|chat history|conversation history|conversation log|history)'
const TALK_VERB = '(?:asked(?: you)?|talked|spoke|chatted|discussed|mentioned|said|brought up|told me)'

const SEARCH_PATTERNS: RegExp[] = [
  // "find when I asked about the auto-updater", "look up when we talked about backup"
  new RegExp(`^(?:${SEARCH_VERB}\\s+)?when\\s+(?:i|we|you)\\s+${TALK_VERB}(?:\\s+(?:about|regarding|on|for))?\\s+(.+)$`, 'i'),
  // "when did I ask about the auto-updater", "when did we talk about backups"
  /^when\s+did\s+(?:i|we|you)\s+(?:ask(?: you)?|talk|speak|chat|discuss|mention|say|bring up|tell me)(?:\s+(?:about|regarding|on|for))?\s+(.+)$/i,
  // "what did we talk about regarding X", "what did you say about X", "what did I ask about X"
  /^what\s+did\s+(?:i|we|you)\s+(?:ask(?: you)?|say|talk about|discuss|mention|tell me)(?:\s+(?:about|regarding|on))?\s+(.+)$/i,
  // "search my conversations for X", "search past conversations about X", "search chat history for X"
  new RegExp(`^search\\s+${CONV_NOUN}\\s+(?:for|about|matching|on)\\s+(.+)$`, 'i'),
  // "find in my conversations X", "look up in past conversations X"
  new RegExp(`^(?:find|look up|search)\\s+in\\s+${CONV_NOUN}\\s+(?:for\\s+|about\\s+)?(.+)$`, 'i'),
  // "find the conversation about X", "find my past conversation where I asked about X"
  new RegExp(`^(?:${SEARCH_VERB})\\s+(?:the\\s+|a\\s+|any\\s+)?${CONV_NOUN}\\s+(?:about|regarding|on|matching|mentioning|with|where\\s+(?:i|we|you)\\s+${TALK_VERB}(?:\\s+about)?)\\s+(.+)$`, 'i'),
]

const LEADING_TOPIC_NOISE = /^(?:the|a|an|my|our|that|this)\s+/i

function cleanTopic(raw: string): string {
  let topic = raw
    .replace(/[.!?…,;:]+$/g, '')
    .replace(TRAILING_ADDRESS, '')
    .replace(TRAILING_POLITE, '')
    .replace(/[.!?…,;:]+$/g, '')
    .trim()
  // Strip wrapping quotes if the speaker/caller quoted the phrase.
  topic = topic.replace(/^["'“”]+|["'“”]+$/g, '').trim()
  // Strip a single leading article ("the auto-updater" -> "auto-updater") while keeping multi-word meaning.
  const withoutArticle = topic.replace(LEADING_TOPIC_NOISE, '').trim()
  if (withoutArticle.length >= 2) topic = withoutArticle
  return topic.slice(0, CONVERSATION_RANK_QUERY_MAX_CHARS).trim()
}

/**
 * Pure, anchored parser for spoken/typed past-conversation search requests.
 * Returns `{ query }` or `null` when the utterance is not asking to search
 * past conversations.
 */
export function parseConversationSearchQuery(raw: string): { query: string } | null {
  let text = raw
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?…,;:]+$/g, '')
    .replace(LEAD_FILLERS, '')
    .replace(POLITE_LEAD, '')
    .replace(TRAILING_ADDRESS, '')
    .replace(TRAILING_POLITE, '')
    .replace(/[.!?…,;:]+$/g, '')
    .trim()

  if (!text) return null

  for (const pattern of SEARCH_PATTERNS) {
    const match = pattern.exec(text)
    if (!match) continue
    const query = cleanTopic(match[1] ?? '')
    if (query.length >= 2) return { query }
  }
  return null
}

// --- Lexical + rough-meaning scoring -------------------------------------

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as', 'into', 'about', 'regarding',
  'my', 'me', 'i', 'you', 'your', 'we', 'our', 'us', 'it', 'its', 'this', 'that', 'these', 'those',
  'do', 'does', 'did', 'done', 'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'have', 'has', 'had', 'not', 'no', 'yes', 'so', 'if', 'then', 'than', 'just', 'very', 'really',
  'when', 'where', 'what', 'which', 'who', 'whom', 'how', 'why',
  'find', 'search', 'look', 'show', 'tell', 'told', 'ask', 'asked', 'talk', 'talked', 'said', 'say',
  'conversation', 'conversations', 'chat', 'chats', 'history', 'past', 'previous', 'earlier',
  'senti', 'sentinel', 'please', 'pls', 'something', 'anything', 'thing', 'things',
  'during', 'while', 'before', 'after', 'without', 'using', 'used', 'use', 'make', 'get', 'got', 'stop', 'start',
])

/**
 * Curated local concept groups so rough-meaning searches work even offline or
 * before any LLM call (e.g. "auto-updater" <-> "automatic upgrades / new release",
 * "silence alerts" <-> "focus mode / quiet hours").
 */
const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ['update', 'updater', 'autoupdate', 'autoupdater', 'upgrade', 'release', 'version', 'patch', 'installer'],
  ['mic', 'microphone', 'audio', 'voice', 'listen', 'listening', 'mute', 'unmute', 'whisper', 'transcribe'],
  ['screenshot', 'capture', 'snapshot', 'screen', 'display', 'monitor'],
  ['backup', 'restore', 'export', 'import', 'settings', 'config', 'configuration', 'preferences'],
  ['reminder', 'alarm', 'timer', 'schedule', 'notify', 'notification', 'alert', 'alerts'],
  ['macro', 'routine', 'automation', 'workflow', 'shortcut', 'hotkey', 'palette'],
  ['clipboard', 'copy', 'copied', 'paste'],
  ['file', 'folder', 'document', 'explorer', 'disk', 'drive', 'storage', 'recycle', 'trash', 'temp'],
  ['remote', 'phone', 'laptop', 'peer', 'control', 'pin'],
  ['focus', 'quiet', 'proactive', 'nudge', 'dnd', 'disturb', 'silence', 'silent'],
  ['privacy', 'permission', 'consent', 'log', 'audit'],
  ['battery', 'power', 'sleep', 'restart', 'reboot', 'shutdown', 'charge', 'charging'],
  ['volume', 'sound', 'speaker', 'speakers', 'loud', 'louder', 'quieter'],
  ['editor', 'vscode', 'code', 'bridge', 'workspace'],
  ['memory', 'memories', 'remember', 'forget', 'fact'],
]

const CONCEPT_MAP = new Map<string, number[]>()
for (let groupIndex = 0; groupIndex < CONCEPT_GROUPS.length; groupIndex++) {
  for (const word of CONCEPT_GROUPS[groupIndex]) {
    const stem = stemWord(word)
    for (const key of [word, stem]) {
      const existing = CONCEPT_MAP.get(key)
      if (existing) {
        if (!existing.includes(groupIndex)) existing.push(groupIndex)
      } else {
        CONCEPT_MAP.set(key, [groupIndex])
      }
    }
  }
}

export function stemWord(word: string): string {
  let w = word.toLowerCase()
  if (w.length <= 3) return w
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`
  if (w.endsWith('ing') && w.length > 5) {
    w = w.slice(0, -3)
  } else if (w.endsWith('ers') && w.length > 5) {
    w = w.slice(0, -3)
  } else if (w.endsWith('er') && w.length > 4) {
    w = w.slice(0, -2)
  } else if (w.endsWith('ed') && w.length > 4) {
    w = w.slice(0, -2)
  } else if (/(?:ch|sh|x|z|ss)es$/.test(w) && w.length > 4) {
    w = w.slice(0, -2)
  } else if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) {
    w = w.slice(0, -1)
  }
  if (w.endsWith('e') && !w.endsWith('ee') && w.length >= 4) {
    w = w.slice(0, -1)
  }
  return w
}

/**
 * Tokenize text into lowercase alphanumeric words AND joined hyphenated
 * compounds ("auto-updater" -> ["auto", "updater", "autoupdater"]).
 */
function extractTokens(text: string): string[] {
  const lower = text.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  const add = (tok: string) => {
    if (!tok || seen.has(tok)) return
    seen.add(tok)
    out.push(tok)
  }

  // Capture hyphenated compounds as a joined token too ("auto-updater" -> "autoupdater").
  for (const m of lower.matchAll(/[a-z0-9]+(?:-[a-z0-9]+)+/g)) {
    add(m[0].replace(/-/g, ''))
  }
  for (const m of lower.matchAll(/[a-z0-9]+/g)) {
    add(m[0])
  }
  return out
}

function queryTokensFor(query: string): string[] {
  const all = extractTokens(query)
  const filtered = all.filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok))
  return filtered.length > 0 ? filtered : all.filter((tok) => tok.length >= 1)
}

function conceptsFor(tokens: readonly string[]): Set<number> {
  const groups = new Set<number>()
  for (const tok of tokens) {
    for (const key of [tok, stemWord(tok)]) {
      const list = CONCEPT_MAP.get(key)
      if (!list) continue
      for (const id of list) groups.add(id)
    }
  }
  return groups
}

// --- Exchange grouping ----------------------------------------------------

interface ConversationExchange {
  /** Primary turn (the user turn if paired, otherwise the single turn). */
  primary: ConversationTurn
  /** Paired reply (or preceding question), if present in the same conversation. */
  companion: ConversationTurn | null
  /** Newest timestamp in this exchange. */
  at: number
}

/**
 * Group scanned turns into Q&A exchanges so matching both a question and its
 * immediate answer yields one rich result with context instead of duplicate
 * half-pairs.
 */
function groupIntoExchanges(scannedChronological: ConversationTurn[]): ConversationExchange[] {
  const exchanges: ConversationExchange[] = []
  for (let i = 0; i < scannedChronological.length; i++) {
    const current = scannedChronological[i]
    const next = scannedChronological[i + 1]
    if (
      current.role === 'user' &&
      next &&
      next.role === 'assistant' &&
      next.conversationId === current.conversationId
    ) {
      exchanges.push({
        primary: current,
        companion: next,
        at: Math.max(current.at, next.at),
      })
      i++
      continue
    }
    exchanges.push({
      primary: current,
      companion: null,
      at: current.at,
    })
  }
  return exchanges
}

// --- Formatting helpers ---------------------------------------------------

function formatTimestamp(at: number, locale: string): string {
  if (!Number.isFinite(at)) return ''
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(at)
  } catch {
    return new Date(at).toISOString().slice(0, 16).replace('T', ' ')
  }
}

function trimWithEllipsis(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function buildSnippet(text: string, terms: readonly string[], maxChars = CONVERSATION_SEARCH_SNIPPET_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  const lower = clean.toLowerCase()
  let first = -1
  for (const term of terms) {
    if (term.length < 2) continue
    const idx = lower.indexOf(term)
    if (idx !== -1 && (first === -1 || idx < first)) first = idx
  }
  if (first === -1) return trimWithEllipsis(clean, maxChars)
  const radius = Math.floor(maxChars / 3)
  const start = Math.max(0, first - radius)
  const end = Math.min(clean.length, start + maxChars)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < clean.length ? '…' : ''
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`
}

function scoreTurn(
  turn: ConversationTurn,
  queryLower: string,
  queryNormalizedPhrase: string,
  qTokens: readonly string[],
  qStems: readonly string[],
  qConcepts: ReadonlySet<number>,
  idf: ReadonlyMap<string, number>,
): { score: number; hasKeyword: boolean; phraseHit: boolean; keywordHits: number } {
  const textLower = turn.text.toLowerCase()
  const tokens = extractTokens(turn.text)
  const tokenSet = new Set(tokens)
  const stemSet = new Set(tokens.map(stemWord))
  const turnConcepts = conceptsFor(tokens)

  let score = 0
  let hasKeyword = false
  let phraseHit = false
  let keywordHits = 0

  // Direct phrase match (including hyphen-normalized phrase, e.g. "auto-updater" vs "auto updater").
  const normalizedText = textLower.replace(/[^a-z0-9]+/g, ' ').trim()
  if (queryLower.length >= 3 && textLower.includes(queryLower)) {
    score += 6
    hasKeyword = true
    phraseHit = true
  } else if (queryNormalizedPhrase.length >= 3 && normalizedText.includes(queryNormalizedPhrase)) {
    score += 5.5
    hasKeyword = true
    phraseHit = true
  }

  for (let i = 0; i < qTokens.length; i++) {
    const qTok = qTokens[i]
    const qStem = qStems[i]
    const weight = idf.get(qTok) ?? 1

    if (tokenSet.has(qTok)) {
      score += 3 * weight
      hasKeyword = true
      keywordHits++
      continue
    }
    // Tight prefix or compound-suffix match (e.g. "updater" in "autoupdater", "update" -> "updates"),
    // avoiding noisy adverb/long-extension false positives like "auto" -> "automatically".
    if (
      qTok.length >= 4 &&
      tokens.some((t) => (t.startsWith(qTok) && t.length - qTok.length <= 3) || (qTok.length >= 5 && t.endsWith(qTok)))
    ) {
      score += 2.2 * weight
      hasKeyword = true
      keywordHits++
      continue
    }
    // Morphological stem match ("updater" <-> "updates", "updating")
    if (qStem.length >= 4 && stemSet.has(qStem)) {
      score += 1.8 * weight
      continue
    }
  }

  // Local concept/synonym overlap (rough meaning without network)
  let sharedConcepts = 0
  for (const group of qConcepts) {
    if (turnConcepts.has(group)) sharedConcepts++
  }
  if (sharedConcepts > 0) {
    score += Math.min(3, sharedConcepts * 1.15)
  }

  return { score, hasKeyword, phraseHit, keywordHits }
}

interface ScoredExchange {
  exchange: ConversationExchange
  bestTurn: ConversationTurn
  contextTurn: ConversationTurn | null
  score: number
  hasKeyword: boolean
  strongKeyword: boolean
}

function scoreExchangesLocally(
  exchanges: readonly ConversationExchange[],
  query: string,
): ScoredExchange[] {
  const queryLower = query.toLowerCase().trim()
  const queryNormalizedPhrase = queryLower.replace(/[^a-z0-9]+/g, ' ').trim()
  const qTokens = queryTokensFor(query)
  const qStems = qTokens.map(stemWord)
  const qConcepts = conceptsFor(qTokens)

  // Compute IDF over the scanned exchanges so rare words outrank common ones.
  const df = new Map<string, number>()
  for (const ex of exchanges) {
    const combined = ex.companion ? `${ex.primary.text} ${ex.companion.text}` : ex.primary.text
    const seen = new Set(extractTokens(combined))
    for (const qTok of qTokens) {
      if (seen.has(qTok)) df.set(qTok, (df.get(qTok) ?? 0) + 1)
    }
  }
  const n = Math.max(1, exchanges.length)
  const idf = new Map<string, number>()
  for (const qTok of qTokens) {
    const count = df.get(qTok) ?? 0
    idf.set(qTok, Math.log((n + 1) / (count + 1)) + 1)
  }

  const minTokensForStrong = Math.max(1, Math.ceil(qTokens.length * 0.5))

  const scored: ScoredExchange[] = []
  for (const ex of exchanges) {
    const p = scoreTurn(ex.primary, queryLower, queryNormalizedPhrase, qTokens, qStems, qConcepts, idf)
    const c = ex.companion
      ? scoreTurn(ex.companion, queryLower, queryNormalizedPhrase, qTokens, qStems, qConcepts, idf)
      : { score: 0, hasKeyword: false, phraseHit: false, keywordHits: 0 }

    const combinedScore = Math.max(p.score, c.score) + Math.min(p.score, c.score) * 0.35
    const hasKeyword = p.hasKeyword || c.hasKeyword
    const strongKeyword = p.phraseHit || c.phraseHit || Math.max(p.keywordHits, c.keywordHits) >= minTokensForStrong
    const companionWon = !!ex.companion && c.score > p.score
    const bestTurn = companionWon ? ex.companion! : ex.primary
    const contextTurn = companionWon ? ex.primary : ex.companion

    scored.push({
      exchange: ex,
      bestTurn,
      contextTurn,
      score: combinedScore,
      hasKeyword,
      strongKeyword,
    })
  }

  return scored
}

// --- Capped LLM-assisted ranking -----------------------------------------

function buildRankPayload(
  query: string,
  scored: readonly ScoredExchange[],
  limit: number,
  locale: string,
): ConversationRankRequest | null {
  // Prioritize exchanges with any local signal first, then newest exchanges
  // so zero-overlap rough-meaning queries can still match recent conversations.
  const ordered = [...scored].sort((a, b) => {
    const aHas = a.score > 0 ? 1 : 0
    const bHas = b.score > 0 ? 1 : 0
    if (aHas !== bHas) return bHas - aHas
    if (aHas === 1 && b.score !== a.score) return b.score - a.score
    return b.exchange.at - a.exchange.at
  })

  const rawCandidates: ConversationRankCandidate[] = []
  let totalChars = 0

  for (const item of ordered) {
    if (rawCandidates.length >= CONVERSATION_RANK_MAX_CANDIDATES) break
    const primaryLabel = item.bestTurn.role === 'user' ? 'User' : 'Sentinel'
    const rawLine = item.contextTurn
      ? `${primaryLabel}: ${item.bestTurn.text} | ${item.contextTurn.role === 'user' ? 'User' : 'Sentinel'}: ${item.contextTurn.text}`
      : `${primaryLabel}: ${item.bestTurn.text}`
    const trimmed = trimWithEllipsis(rawLine, CONVERSATION_RANK_SNIPPET_MAX_CHARS)
    const remaining = CONVERSATION_RANK_TOTAL_CHARS - totalChars
    if (remaining < 20) break
    const bounded = trimmed.length <= remaining ? trimmed : trimWithEllipsis(trimmed, remaining)
    rawCandidates.push({
      id: item.bestTurn.id,
      role: item.bestTurn.role,
      date: formatTimestamp(item.bestTurn.at, locale),
      text: bounded,
    })
    totalChars += bounded.length
  }

  return sanitizeRankRequest({ query, candidates: rawCandidates, limit })
}

async function defaultLlmRanker(
  req: ConversationRankRequest,
  signal?: AbortSignal,
): Promise<ConversationRankResponse | null> {
  if (signal?.aborted || !fullyOnline()) return null
  try {
    const res = await api<ConversationRankResponse>(CONVERSATION_SEARCH_PATH, {
      method: 'POST',
      body: req,
      timeoutMs: 8_000,
    })
    if (signal?.aborted || !res.ok || !res.data || !Array.isArray(res.data.ids)) return null
    return {
      ids: res.data.ids.filter((id): id is string => typeof id === 'string'),
      usedLlm: res.data.usedLlm !== false,
    }
  } catch {
    return null
  }
}

// --- Spoken summary formatting -------------------------------------------

function formatSpokenResult(result: Omit<ConversationSearchResult, 'spoken'>): string {
  if (result.status === 'logging_disabled') return LOGGING_DISABLED_MESSAGE
  if (result.status === 'empty_query') return 'Tell me what topic or keyword you want to find in your past conversations.'
  if (result.status === 'no_history') return "There aren't any saved conversations to search yet."
  if (result.status === 'no_matches' || result.hits.length === 0) {
    const tail = result.scanTruncated
      ? ` (Checked the last ${result.scannedTurns} turns.)`
      : ''
    return `I couldn't find any past conversations matching "${result.query}".${tail}`
  }

  const formatOne = (hit: ConversationSearchHit): string => {
    const who = hit.role === 'user' ? 'You' : 'Sentinel'
    const ctx = hit.context
      ? ` — ${hit.context.role === 'user' ? 'You' : 'Sentinel'}: "${hit.context.text}"`
      : ''
    return `${hit.dateLabel}: ${who} said "${hit.snippet}"${ctx}`
  }

  if (result.hits.length === 1 && !result.resultCapped) {
    return `I found 1 matching conversation from ${formatOne(result.hits[0])}`
  }

  const header = result.resultCapped
    ? `I found ${result.totalMatches} matching conversations (showing the top ${result.hits.length}):`
    : `I found ${result.hits.length} matching conversations:`
  const lines = result.hits.map((hit, i) => `${i + 1}) ${formatOne(hit)}`).join('; ')
  return `${header} ${lines}`
}

// --- Public API -----------------------------------------------------------

function toHit(
  item: ScoredExchange,
  qTokens: readonly string[],
  locale: string,
  matchKind: ConversationMatchKind,
  scoreOverride?: number,
): ConversationSearchHit {
  return {
    id: item.bestTurn.id,
    conversationId: item.bestTurn.conversationId,
    role: item.bestTurn.role,
    at: item.bestTurn.at,
    dateLabel: formatTimestamp(item.bestTurn.at, locale),
    snippet: buildSnippet(item.bestTurn.text, qTokens, CONVERSATION_SEARCH_SNIPPET_MAX_CHARS),
    context: item.contextTurn
      ? {
          role: item.contextTurn.role,
          text: trimWithEllipsis(item.contextTurn.text, CONVERSATION_SEARCH_CONTEXT_MAX_CHARS),
        }
      : null,
    matchKind,
    score: scoreOverride ?? item.score,
  }
}

/**
 * Search a list of conversation turns by keyword or rough meaning, enforcing
 * privacy consent, scan limits, LLM candidate caps, and result caps.
 */
export async function searchConversations(
  turns: readonly ConversationTurn[],
  rawQuery: string,
  options: ConversationSearchOptions = {},
): Promise<ConversationSearchResult> {
  const enabled = options.enabled ?? useSettingsStore.getState().conversationHistory
  const query = rawQuery.replace(/\s+/g, ' ').trim().slice(0, CONVERSATION_RANK_QUERY_MAX_CHARS)

  if (!enabled) {
    const base: Omit<ConversationSearchResult, 'spoken'> = {
      status: 'logging_disabled',
      query,
      hits: [],
      totalMatches: 0,
      scannedTurns: 0,
      totalTurns: 0,
      scanTruncated: false,
      resultCapped: false,
      usedLlmRanking: false,
      llmCandidateCount: 0,
    }
    return { ...base, spoken: formatSpokenResult(base) }
  }

  if (!query) {
    const base: Omit<ConversationSearchResult, 'spoken'> = {
      status: 'empty_query',
      query: '',
      hits: [],
      totalMatches: 0,
      scannedTurns: 0,
      totalTurns: turns.length,
      scanTruncated: false,
      resultCapped: false,
      usedLlmRanking: false,
      llmCandidateCount: 0,
    }
    return { ...base, spoken: formatSpokenResult(base) }
  }

  const limit = clampResultLimit(options.limit, CONVERSATION_SEARCH_DEFAULT_LIMIT)
  const scanLimit = clampScanLimit(options.scanLimit, CONVERSATION_SEARCH_SCAN_LIMIT)
  const locale = options.locale ?? deviceLang()

  // Always scan the newest `scanLimit` turns (preserving chronological order within the window).
  const chronological = [...turns].sort((a, b) => a.at - b.at)
  const scanned = chronological.length > scanLimit ? chronological.slice(-scanLimit) : chronological
  const scanTruncated = chronological.length > scanned.length

  if (scanned.length === 0) {
    const base: Omit<ConversationSearchResult, 'spoken'> = {
      status: 'no_history',
      query,
      hits: [],
      totalMatches: 0,
      scannedTurns: 0,
      totalTurns: 0,
      scanTruncated: false,
      resultCapped: false,
      usedLlmRanking: false,
      llmCandidateCount: 0,
    }
    return { ...base, spoken: formatSpokenResult(base) }
  }

  const qTokens = queryTokensFor(query)
  const exchanges = groupIntoExchanges(scanned)
  const scored = scoreExchangesLocally(exchanges, query)

  const localMatches = scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.exchange.at - a.exchange.at)

  const hasDirectKeywordHit = localMatches.some((item) => item.strongKeyword)
  const shouldTryLlm =
    options.allowLlmRanking !== false &&
    (options.forceLlmRanking === true || !hasDirectKeywordHit)

  let usedLlmRanking = false
  let llmCandidateCount = 0
  let finalMatches: Array<{ item: ScoredExchange; kind: ConversationMatchKind; score: number }> =
    localMatches.map((item) => ({
      item,
      kind: item.hasKeyword ? 'keyword' : 'meaning',
      score: item.score,
    }))

  if (shouldTryLlm && !options.signal?.aborted) {
    const payload = buildRankPayload(query, scored, limit, locale)
    if (payload) {
      llmCandidateCount = payload.candidates.length
      const ranker = options.ranker ?? defaultLlmRanker
      const ranked = await ranker(payload, options.signal)
      if (ranked && ranked.usedLlm) {
        usedLlmRanking = true
        const byId = new Map<string, ScoredExchange>()
        for (const item of scored) {
          byId.set(item.bestTurn.id, item)
          byId.set(item.exchange.primary.id, item)
          if (item.exchange.companion) byId.set(item.exchange.companion.id, item)
        }
        const picked: Array<{ item: ScoredExchange; kind: ConversationMatchKind; score: number }> = []
        const seenExchange = new Set<string>()
        for (let i = 0; i < ranked.ids.length; i++) {
          const id = ranked.ids[i]
          const item = byId.get(id)
          if (!item || seenExchange.has(item.exchange.primary.id)) continue
          seenExchange.add(item.exchange.primary.id)
          const selectedTurn = item.exchange.companion?.id === id ? item.exchange.companion : item.exchange.primary
          const otherTurn = selectedTurn.id === item.exchange.primary.id ? item.exchange.companion : item.exchange.primary
          picked.push({
            item: { ...item, bestTurn: selectedTurn, contextTurn: otherTurn },
            kind: item.hasKeyword ? 'keyword' : 'meaning',
            score: Math.max(item.score, 100 - i),
          })
        }
        // If LLM found matches, prefer its ranking; if it found none and we had
        // direct keyword hits (forceLlmRanking), keep those keyword hits.
        if (picked.length > 0) {
          finalMatches = picked
        } else if (!hasDirectKeywordHit) {
          // Keep any local rough-meaning hits only if LLM explicitly returned none?
          // If LLM saw all candidates and returned [], trust it when local had no keyword hits,
          // unless local had strong stem matches (score >= 1.8).
          finalMatches = finalMatches.filter((m) => m.item.score >= 1.8)
        }
      }
    }
  }

  const totalMatches = finalMatches.length
  const capped = finalMatches.slice(0, limit)
  const hits = capped.map(({ item, kind, score }) => toHit(item, qTokens, locale, kind, score))

  const base: Omit<ConversationSearchResult, 'spoken'> = {
    status: hits.length > 0 ? 'ok' : 'no_matches',
    query,
    hits,
    totalMatches,
    scannedTurns: scanned.length,
    totalTurns: chronological.length,
    scanTruncated,
    resultCapped: totalMatches > hits.length,
    usedLlmRanking,
    llmCandidateCount,
  }
  return { ...base, spoken: formatSpokenResult(base) }
}

/**
 * Read turns from the existing conversation log storage without creating a
 * second store. Uses the main-process `conversationList` bridge when present
 * (so voice queries work even before Control Center is opened) and falls back
 * to the renderer Zustand store when no bridge is present.
 */
export async function readConversationTurns(): Promise<ConversationTurn[]> {
  const bridge = globalThis.window?.senti
  if (typeof bridge?.conversationList === 'function') {
    try {
      const stored = await bridge.conversationList()
      if (Array.isArray(stored)) {
        const validated = validatedConversationLog(stored)
        // Keep the renderer store in sync with main's authoritative copy.
        useConversationLogStore.setState({ turns: validated, error: '' })
        return validated
      }
    } catch {
      // Fall back to whatever the renderer already holds in memory.
    }
  }
  return useConversationLogStore.getState().turns
}

/**
 * End-to-end search over the existing stored conversation log.
 * Checks `useSettingsStore.conversationHistory` BEFORE reading disk or calling
 * any LLM.
 */
export async function searchStoredConversations(
  query: string,
  options: ConversationSearchOptions = {},
): Promise<ConversationSearchResult> {
  const enabled = options.enabled ?? useSettingsStore.getState().conversationHistory
  if (!enabled) {
    return searchConversations([], query, { ...options, enabled: false })
  }
  const turns = await readConversationTurns()
  return searchConversations(turns, query, { ...options, enabled: true })
}
