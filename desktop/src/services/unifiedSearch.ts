import type { ConversationTurn } from '../../../shared/conversationTypes'
import type { SentinelMemory } from '../vite-env'
import type { PrivacyLogEntry } from './privacyLog'

/**
 * One search box over everything Sentinel keeps on this PC: the conversation
 * log, the memory file, and the privacy log.
 *
 * Nothing here touches the network — it indexes arrays that are already in
 * memory. The work is arranged so that typing never rescans the data:
 *
 *  - Each source is indexed once and then only when its array actually
 *    changes. Keystrokes change the query, not the data, so a keystroke is
 *    a lookup against postings that already exist.
 *  - When data does change (a new exchange, a new action), only the new
 *    entries are tokenized; everything already indexed is reused.
 *  - A word is resolved to its matching documents once per index version and
 *    cached, so retyping or extending a word is a Set lookup.
 *  - The last word typed is matched as a prefix, so "note" finds "Notepad"
 *    before the word is finished.
 */

export type SearchKind = 'conversation' | 'memory' | 'privacy'

export interface SearchSource {
  id: string
  /** Short label shown above the match. */
  title: string
  /**
   * Whether the title's words count as a match. True for real content
   * ("Open application — Notepad"); false for a fixed label such as
   * "Sentinel replied", which would otherwise make every row match.
   */
  indexTitle?: boolean
  /** The text that is searched and previewed. */
  text: string
  at: number
}

/** A match before its kind is known — each source fills that in. */
export type SourceHit = Omit<SearchHit, 'kind'>

export interface SnippetPart {
  text: string
  match: boolean
}

export interface SearchHit {
  kind: SearchKind
  /** The id in the source data — a turn, memory, or privacy log entry. */
  id: string
  title: string
  at: number
  score: number
  snippet: SnippetPart[]
}

export interface SearchGroup {
  kind: SearchKind
  label: string
  /** Best matches, at most `SEARCH_RESULTS_PER_GROUP`. */
  hits: SearchHit[]
  /** How many matched in this group, including those not shown. */
  total: number
}

export interface SearchResult {
  query: string
  terms: string[]
  groups: SearchGroup[]
  total: number
  elapsedMs: number
}

export const SEARCH_GROUP_LABEL: Record<SearchKind, string> = {
  conversation: 'Conversations',
  memory: 'Memories',
  privacy: 'Privacy log',
}

/** How long to wait after the last keystroke before searching. */
export const SEARCH_DEBOUNCE_MS = 120
export const SEARCH_RESULTS_PER_GROUP = 8
/** Never score more documents than this for one query; the best matches are found long before. */
const MAX_CANDIDATES = 4000

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu

/** Lower-cased words, each once. Letters and digits in any script count as word characters. */
export function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_PATTERN)
  return matches ? [...new Set(matches)] : []
}

interface IndexedDoc<T> {
  item: T
  source: SearchSource
  tokens: string[]
  titleTokens: Set<string>
  /** Title and text, lower-cased, for whole-phrase matching. */
  haystack: string
}

/** One kind of data: keeps a token → documents map that is updated in place. */
export class SourceIndex<T> {
  private items: T[] | null = null
  private docs = new Map<string, IndexedDoc<T>>()
  private postings = new Map<string, Set<string>>()
  private vocabulary: string[] | null = null
  private termCache = new Map<string, Set<string>>()
  /** Bumped on every change; the vocabulary and term caches are rebuilt lazily against it. */
  private version = 0
  private vocabVersion = -1
  private cacheVersion = -1

  /** How many documents have ever been tokenized — a direct measure of rescanning. */
  tokenized = 0
  /** Documents examined by the most recent query. Small for a selective word, whatever the index size. */
  scored = 0

  get size(): number {
    return this.docs.size
  }

  /** Reuse everything unchanged; index only what is new or was replaced. */
  set(items: T[], idOf: (item: T) => string, toSource: (item: T) => SearchSource): void {
    if (items === this.items) return
    const next = new Map<string, IndexedDoc<T>>()
    for (const item of items) {
      const id = idOf(item)
      const existing = this.docs.get(id)
      if (existing && existing.item === item) {
        next.set(id, existing)
        continue
      }
      if (existing) this.unpost(id, existing)
      const doc = this.index(item, toSource(item))
      for (const token of doc.tokens) {
        let ids = this.postings.get(token)
        if (!ids) this.postings.set(token, (ids = new Set()))
        ids.add(id)
      }
      next.set(id, doc)
    }
    for (const [id, doc] of this.docs) {
      if (!next.has(id)) this.unpost(id, doc)
    }
    this.docs = next
    this.items = items
    this.version++
  }

  private index(item: T, source: SearchSource): IndexedDoc<T> {
    const tokens = tokenize(source.text)
    // A label is not content: only a title that says something about this
    // item is searchable, so a shared label cannot match everything.
    const titleTokens = new Set(source.indexTitle === false ? [] : tokenize(source.title))
    for (const token of titleTokens) if (!tokens.includes(token)) tokens.push(token)
    this.tokenized++
    return {
      item,
      source,
      tokens,
      titleTokens,
      haystack: (titleTokens.size > 0 ? `${source.title}\n${source.text}` : source.text).toLowerCase(),
    }
  }

  private unpost(id: string, doc: IndexedDoc<T>): void {
    for (const token of doc.tokens) {
      const ids = this.postings.get(token)
      ids?.delete(id)
      if (ids && ids.size === 0) this.postings.delete(token)
    }
  }

  /** Every indexed word that starts with `term`, in document order. */
  private wordsStartingWith(term: string): string[] {
    if (this.vocabVersion !== this.version) {
      this.vocabulary = [...this.postings.keys()].sort()
      this.vocabVersion = this.version
    }
    const vocab = this.vocabulary!
    // Binary search for the first word at or after the term.
    let low = 0
    let high = vocab.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (vocab[mid] < term) low = mid + 1
      else high = mid
    }
    const found: string[] = []
    for (let i = low; i < vocab.length && vocab[i].startsWith(term); i++) found.push(vocab[i])
    return found
  }

  /** Ids of documents containing any word that starts with `term`. */
  private idsFor(term: string): Set<string> {
    if (this.cacheVersion === this.version) {
      const cached = this.termCache.get(term)
      if (cached) return cached
    } else {
      this.termCache.clear()
      this.cacheVersion = this.version
    }
    const ids = new Set<string>()
    for (const word of this.wordsStartingWith(term)) {
      for (const id of this.postings.get(word)!) ids.add(id)
    }
    this.termCache.set(term, ids)
    return ids
  }

  /** Documents containing a match for every term, with a relevance score. */
  private matching(terms: string[], phrase: string): Array<{ doc: IndexedDoc<T>; score: number }> {
    if (terms.length === 0 || this.docs.size === 0) return []
    const sets = terms.map((term) => this.idsFor(term))
    // Walk the rarest word's documents and keep those that match the rest too.
    sets.sort((a, b) => a.size - b.size)
    const [first, ...rest] = sets
    const matches: Array<{ doc: IndexedDoc<T>; score: number }> = []
    let scored = 0
    for (const id of first) {
      let inAll = true
      for (const other of rest) {
        if (!other.has(id)) { inAll = false; break }
      }
      if (!inAll) continue
      const doc = this.docs.get(id)
      if (!doc) continue
      scored++
      let score = 0
      for (const term of terms) {
        let best = 0
        for (const token of doc.tokens) {
          if (!token.startsWith(term)) continue
          const weight = (token === term ? 1 : 0.6) * (doc.titleTokens.has(token) ? 1.6 : 1)
          if (weight > best) best = weight
          if (best === 1.6) break
        }
        score += best
      }
      // The words in a row, as typed, rank above the same words scattered.
      if (doc.haystack.includes(phrase)) score += 2
      matches.push({ doc, score })
      if (matches.length >= MAX_CANDIDATES) break
    }
    this.scored = scored
    return matches
  }

  /** Best matches for a query, already trimmed to the per-group limit. */
  search(terms: string[], phrase: string, limit: number): { hits: SourceHit[]; total: number } {
    const matches = this.matching(terms, phrase)
    // Stable for equal scores: newest first.
    matches.sort((a, b) => b.score - a.score || b.doc.source.at - a.doc.source.at)
    const hits: SourceHit[] = matches.slice(0, limit).map(({ doc, score }) => ({
      id: doc.source.id,
      title: doc.source.title,
      at: doc.source.at,
      score,
      snippet: snippetAround(doc.source.text, terms),
    }))
    return { hits, total: matches.length }
  }
}

/** Anything that can answer a query with ranked matches. */
export interface Searchable {
  search: (terms: string[], phrase: string, limit: number) => { hits: SourceHit[]; total: number }
}

/** A window of `text` around the first match, with every match in it marked. */
export function snippetAround(text: string, terms: string[], radius = 70): SnippetPart[] {
  const lower = text.toLowerCase()
  let first = -1
  for (const term of terms) {
    const at = lower.indexOf(term)
    if (at !== -1 && (first === -1 || at < first)) first = at
  }
  if (first === -1) return [{ text: text.slice(0, radius * 2 + 1), match: false }]
  const start = Math.max(0, first - radius)
  const end = Math.min(text.length, first + radius * 2)
  const ranges: Array<[number, number]> = []
  for (const term of terms) {
    for (let at = lower.indexOf(term, start); at !== -1 && at < end && ranges.length < 40; at = lower.indexOf(term, at + 1)) {
      ranges.push([at, at + term.length])
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  const parts: SnippetPart[] = []
  if (start > 0) parts.push({ text: '…', match: false })
  let cursor = start
  for (const [from, to] of ranges) {
    const begin = Math.max(from, cursor)
    if (begin > cursor) parts.push({ text: text.slice(cursor, begin), match: false })
    parts.push({ text: text.slice(begin, to), match: true })
    cursor = to
  }
  if (cursor < end) parts.push({ text: text.slice(cursor, end), match: false })
  if (end < text.length) parts.push({ text: '…', match: false })
  return parts
}

/** All three sources under one index. Create once and keep it for the life of the search box. */
export class UnifiedSearchIndex {
  readonly conversations = new SourceIndex<ConversationTurn>()
  readonly memories = new SourceIndex<SentinelMemory>()
  readonly privacy = new SourceIndex<PrivacyLogEntry>()
  /** How many queries have run — lets a test prove typing does not trigger extra work. */
  queries = 0

  setConversations(turns: ConversationTurn[]): void {
    this.conversations.set(
      turns,
      (turn) => turn.id,
      (turn) => ({
        id: turn.id,
        title: turn.role === 'user' ? 'You said' : 'Sentinel replied',
        indexTitle: false,
        text: turn.text,
        at: turn.at,
      })
    )
  }

  setMemories(memories: SentinelMemory[]): void {
    this.memories.set(
      memories,
      (memory) => memory.id,
      (memory) => ({ id: memory.id, title: 'Memory', indexTitle: false, text: String(memory.text ?? ''), at: memory.createdAt })
    )
  }

  setPrivacy(entries: PrivacyLogEntry[]): void {
    this.privacy.set(
      entries,
      (entry) => entry.id,
      (entry) => ({ id: entry.id, title: entry.title, text: entry.detail, at: entry.at })
    )
  }

  search(raw: string, limit = SEARCH_RESULTS_PER_GROUP): SearchResult {
    const started = performance.now()
    this.queries++
    const query = raw.trim().toLowerCase()
    const terms = tokenize(query)
    const groups: SearchGroup[] = []
    if (terms.length > 0) {
      const sources: Array<[SearchKind, Searchable]> = [
        ['conversation', this.conversations],
        ['memory', this.memories],
        ['privacy', this.privacy],
      ]
      for (const [kind, index] of sources) {
        const { hits, total } = index.search(terms, query, limit)
        if (total === 0) continue
        groups.push({ kind, label: SEARCH_GROUP_LABEL[kind], hits: hits.map((hit) => ({ ...hit, kind })), total })
      }
    }
    return {
      query,
      terms,
      groups,
      total: groups.reduce((sum, group) => sum + group.total, 0),
      elapsedMs: performance.now() - started,
    }
  }
}

/**
 * Run `fn` once input has settled for `wait` ms. Leading calls are never
 * fired, so holding down a key does one search at the end, not one per key.
 */
export function createDebounced<A extends unknown[]>(fn: (...args: A) => void, wait: number) {
  let timer: ReturnType<typeof setTimeout> | null = null
  const cancel = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  return {
    call: (...args: A) => {
      cancel()
      timer = setTimeout(() => {
        timer = null
        fn(...args)
      }, wait)
    },
    /** Run a pending call now — used when the input is emptied, so clearing is never delayed. */
    flush: (...args: A) => {
      cancel()
      fn(...args)
    },
    cancel,
  }
}
