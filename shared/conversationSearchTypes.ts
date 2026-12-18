/**
 * Shared contract and hard caps for searching past conversations.
 *
 * Used by both the desktop client (before scanning or sending anything to the
 * optional LLM-assisted ranking step) and the dashboard endpoint (before
 * handing anything to a model), so neither side can accidentally scan or
 * transmit unbounded history.
 */

import type { ConversationRole } from './conversationTypes'

/** Maximum number of recent turns scanned in a single search. */
export const CONVERSATION_SEARCH_SCAN_LIMIT = 200
/** Default maximum number of matching snippets returned to the caller. */
export const CONVERSATION_SEARCH_DEFAULT_LIMIT = 5
/** Hard ceiling on returned matches, even if a caller asks for more. */
export const CONVERSATION_SEARCH_MAX_RESULTS = 8
/** Maximum characters kept for one matched snippet. */
export const CONVERSATION_SEARCH_SNIPPET_MAX_CHARS = 180
/** Maximum characters kept for the paired context line in the same exchange. */
export const CONVERSATION_SEARCH_CONTEXT_MAX_CHARS = 140

/** Maximum candidate excerpts ever sent to an LLM-assisted ranking step. */
export const CONVERSATION_RANK_MAX_CANDIDATES = 16
/** Maximum characters per candidate excerpt sent to LLM ranking. */
export const CONVERSATION_RANK_SNIPPET_MAX_CHARS = 240
/** Maximum combined characters across all candidates sent to LLM ranking. */
export const CONVERSATION_RANK_TOTAL_CHARS = 3600
/** Maximum query length accepted by search and ranking. */
export const CONVERSATION_RANK_QUERY_MAX_CHARS = 200

const CANDIDATE_ID_RE = /^[\w:-]{1,80}$/

export interface ConversationRankCandidate {
  id: string
  role: ConversationRole
  /** Human-readable date/time label (kept short). */
  date: string
  /** Trimmed excerpt — at most `CONVERSATION_RANK_SNIPPET_MAX_CHARS` chars. */
  text: string
}

export interface ConversationRankRequest {
  query: string
  candidates: ConversationRankCandidate[]
  limit: number
}

export interface ConversationRankResponse {
  ids: string[]
  usedLlm: boolean
}

export function clampResultLimit(value: unknown, fallback = CONVERSATION_SEARCH_DEFAULT_LIMIT): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(1, Math.min(CONVERSATION_SEARCH_MAX_RESULTS, Math.floor(fallback)))
  }
  return Math.max(1, Math.min(CONVERSATION_SEARCH_MAX_RESULTS, Math.floor(value)))
}

export function clampScanLimit(value: unknown, fallback = CONVERSATION_SEARCH_SCAN_LIMIT): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(1, Math.min(CONVERSATION_SEARCH_SCAN_LIMIT, Math.floor(fallback)))
  }
  return Math.max(1, Math.min(CONVERSATION_SEARCH_SCAN_LIMIT, Math.floor(value)))
}

function collapseText(value: string, maxChars: number): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Validate and enforce every cap on an LLM-ranking payload.
 * Returns null if the query is empty or no valid candidates survive.
 */
export function sanitizeRankRequest(input: unknown): ConversationRankRequest | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, unknown>
  if (typeof raw.query !== 'string') return null
  const query = collapseText(raw.query, CONVERSATION_RANK_QUERY_MAX_CHARS)
  if (!query) return null
  if (!Array.isArray(raw.candidates)) return null

  const limit = clampResultLimit(raw.limit)
  const seen = new Set<string>()
  const candidates: ConversationRankCandidate[] = []
  let totalChars = 0

  for (const item of raw.candidates) {
    if (candidates.length >= CONVERSATION_RANK_MAX_CANDIDATES) break
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || !CANDIDATE_ID_RE.test(rec.id) || seen.has(rec.id)) continue
    if (rec.role !== 'user' && rec.role !== 'assistant') continue
    if (typeof rec.text !== 'string') continue
    const text = collapseText(rec.text, CONVERSATION_RANK_SNIPPET_MAX_CHARS)
    if (!text) continue
    const remaining = CONVERSATION_RANK_TOTAL_CHARS - totalChars
    if (remaining <= 0) break
    const boundedText = text.length <= remaining ? text : collapseText(text, remaining)
    if (!boundedText) break
    const date = typeof rec.date === 'string' ? collapseText(rec.date, 48) : ''
    seen.add(rec.id)
    candidates.push({ id: rec.id, role: rec.role, date, text: boundedText })
    totalChars += boundedText.length
  }

  if (candidates.length === 0) return null
  return { query, candidates, limit }
}

/**
 * Extract an ordered, deduplicated list of candidate ids from an LLM reply,
 * keeping only ids present in `allowed` and at most `limit` items.
 */
export function parseRankedIds(rawText: string, allowed: ReadonlySet<string>, limit: number): string[] {
  const max = clampResultLimit(limit)
  const trimmed = rawText.trim()
  if (!trimmed) return []

  const jsonCandidate = (() => {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) return fenced[1].trim()
    const objStart = trimmed.indexOf('{')
    const objEnd = trimmed.lastIndexOf('}')
    if (objStart !== -1 && objEnd > objStart) return trimmed.slice(objStart, objEnd + 1)
    const arrStart = trimmed.indexOf('[')
    const arrEnd = trimmed.lastIndexOf(']')
    if (arrStart !== -1 && arrEnd > arrStart) return trimmed.slice(arrStart, arrEnd + 1)
    return trimmed
  })()

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonCandidate)
  } catch {
    return []
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { ids?: unknown }).ids)
      ? (parsed as { ids: unknown[] }).ids
      : []

  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (out.length >= max) break
    if (typeof item !== 'string' || !allowed.has(item) || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}
