/**
 * The unified search over the three local sources, and the privacy log it
 * searches. Pure logic — no DOM — so these run in the default node
 * environment. Component behaviour (typing, jumping to a match) is covered
 * in unifiedSearch.test.tsx.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ConversationTurn } from '../../shared/conversationTypes'
import { privacyLogEntries } from '../src/services/privacyLog'
import {
  SEARCH_RESULTS_PER_GROUP,
  UnifiedSearchIndex,
  createDebounced,
  snippetAround,
  tokenize,
} from '../src/services/unifiedSearch'
import type { DesktopActionLogEntry } from '../src/state/actionLogStore'

const turn = (id: string, conversationId: string, role: 'user' | 'assistant', text: string, at: number): ConversationTurn => ({
  id,
  conversationId,
  role,
  text,
  at,
})

const action = (id: string, label: string, outcome: string, at: number, status: DesktopActionLogEntry['status'] = 'executed'): DesktopActionLogEntry => ({
  id,
  ts: at,
  action: 'open_app',
  label,
  target: '',
  source: 'voice',
  status,
  outcome,
})

/** "aurora" appears in all three sources; each source also has a word of its own. */
const conversations: ConversationTurn[] = [
  turn('t1', 'c1', 'user', 'Open the aurora project notes in Notepad', 1000),
  turn('t2', 'c1', 'assistant', 'Opening Notepad.', 1001),
  turn('t3', 'c2', 'user', 'What time is it in Tokyo?', 500),
  turn('t4', 'c2', 'assistant', 'It is 9:41 in Tokyo.', 501),
]

const memories = [
  { id: 'm1', text: 'I lead the Aurora project at work', createdAt: 900 },
  { id: 'm2', text: 'My main drive is D', createdAt: 800 },
]

const privacy = privacyLogEntries({
  actions: [
    action('a1', 'Open application', 'Opening Notepad.', 1002),
    action('a2', 'Open file', 'Not allowed to open that file.', 700, 'rejected'),
  ],
  clipboard: [
    {
      id: 'k1',
      ts: 950,
      status: 'executed',
      reference: 'this',
      request: 'what does this say about aurora',
      outcome: 'prepared',
      chars: 42,
      truncated: false,
      preview: 'Aurora launch is scheduled for Friday',
    },
  ],
  screen: [
    { ts: 930, summary: 'Editing the aurora slide deck', apps: ['PowerPoint'], activity: 'working', label: 'Working in PowerPoint', fresh: true },
  ],
  proactive: [{ id: 'p1', at: 600, text: 'Suggested a break', reason: 'You have been working for two hours.' }],
})

const index = () => {
  const created = new UnifiedSearchIndex()
  created.setConversations(conversations)
  created.setMemories(memories)
  created.setPrivacy(privacy)
  return created
}

const ids = (kind: string, query: string, search = index()) =>
  search
    .search(query)
    .groups.find((group) => group.kind === kind)?.hits.map((hit) => hit.id) ?? []

describe('one query, three sources', () => {
  it('matches a word wherever it lives and groups the results by type', () => {
    const result = index().search('aurora')

    expect(result.groups.map((group) => group.kind)).toEqual(['conversation', 'memory', 'privacy'])
    expect(ids('conversation', 'aurora')).toEqual(['t1'])
    expect(ids('memory', 'aurora')).toEqual(['m1'])
    // All three kinds of privacy record that mention it: the action audit,
    // the clipboard read and the screen read.
    expect(ids('privacy', 'aurora').sort()).toEqual(['clipboard:k1', 'screen:930:0'])
    expect(result.total).toBe(4)
    expect(result.groups.every((group) => group.label.length > 0)).toBe(true)
  })

  it('finds each source by a word only that source has', () => {
    expect(ids('conversation', 'tokyo')).toEqual(['t4', 't3'])
    expect(ids('memory', 'drive')).toEqual(['m2'])
    expect(ids('privacy', 'break')).toEqual(['proactive:p1'])
    expect(ids('privacy', 'not allowed')).toEqual(['action:a2'])
  })

  it('requires every word, so narrowing a search narrows the result', () => {
    const result = index().search('aurora notepad')
    expect(result.groups.map((group) => group.kind)).toEqual(['conversation'])
    expect(ids('conversation', 'aurora notepad')).toEqual(['t1'])
    expect(index().search('aurora tokyo').total).toBe(0)
  })

  it('ignores case and matches the word being typed as a prefix', () => {
    expect(ids('conversation', 'AURORA')).toEqual(['t1'])
    // "note" is still being typed: it already finds "notes", and "note" also reaches Notepad.
    expect(ids('conversation', 'note').sort()).toEqual(['t1', 't2'])
    expect(ids('privacy', 'notep')).toEqual(['action:a1'])
  })

  it('ranks a title match above a body match, and a whole phrase above scattered words', () => {
    const hits = index().search('what does this say').groups.find((group) => group.kind === 'privacy')!.hits
    expect(hits).toHaveLength(1)
    expect(hits[0].id).toBe('clipboard:k1')

    // Same word in both, older entry named in its title: it still leads.
    const search = new UnifiedSearchIndex()
    search.setPrivacy([
      { id: 'action:new', kind: 'action', at: 5000, title: 'Open application', detail: 'Opening in Notepad mode.', tone: 'ok' },
      { id: 'action:old', kind: 'action', at: 1000, title: 'Notepad', detail: 'Pinned to the taskbar.', tone: 'ok' },
    ])
    const privacyHits = search.search('notepad').groups[0].hits
    expect(privacyHits.map((hit) => hit.id)).toEqual(['action:old', 'action:new'])
    expect(privacyHits[0].score).toBeGreaterThan(privacyHits[1].score)
  })

  it('does not match the label above a row, only what the row actually says', () => {
    // Every conversation is labelled "Sentinel replied" and every fact "Memory";
    // neither word may make them all show up as matches.
    expect(index().search('sentinel').total).toBe(0)
    expect(index().search('memory').total).toBe(0)
    expect(index().search('replied').total).toBe(0)
  })

  it('returns nothing for an empty or punctuation-only query instead of everything', () => {
    expect(index().search('').groups).toEqual([])
    expect(index().search('    ').total).toBe(0)
    expect(index().search('!!! ...').total).toBe(0)
  })

  it('keeps per-group results short while still reporting how many matched', () => {
    const search = index()
    const { hits, total } = (search as unknown as { privacy: { search: (t: string[], p: string, l: number) => { hits: unknown[]; total: number } } }).privacy
      .search(['a'], 'a', 2)
    expect(hits).toHaveLength(2)
    expect(total).toBeGreaterThan(2)
    expect(SEARCH_RESULTS_PER_GROUP).toBeLessThanOrEqual(10)
  })

  it('marks the matched words inside a snippet', () => {
    const parts = snippetAround('The aurora launch is scheduled for Friday, and aurora again later', ['aurora'])
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual(['aurora', 'aurora'])
    expect(parts.map((part) => part.text).join('')).toContain('scheduled for Friday')
    // A long document is cut to a window around the match, with an ellipsis at each cut.
    const long = snippetAround(`${'filler '.repeat(60)}needle here ${'tail '.repeat(60)}`, ['needle'])
    expect(long[0]).toEqual({ text: '…', match: false })
    expect(long.at(-1)).toEqual({ text: '…', match: false })
    expect(long.map((part) => part.text).join('')).toContain('needle')
  })

  it('tokenizes letters and digits in any script and lower-cases them', () => {
    expect(tokenize('Open Notepad, then café — 42 times')).toEqual(['open', 'notepad', 'then', 'café', '42', 'times'])
    expect(tokenize('北京 2026')).toEqual(['北京', '2026'])
    expect(tokenize('')).toEqual([])
  })
})

describe('local only', () => {
  it('never touches the network or the API bridge', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const api = vi.fn()
    vi.stubGlobal('window', { senti: { api } })

    const search = index()
    search.setPrivacy(privacyLogEntries({ actions: [], clipboard: [], screen: [], proactive: [] }))
    const result = search.search('aurora')

    expect(result.total).toBe(2)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
    vi.unstubAllGlobals()
  })
})

describe('typing does not rescan the data', () => {
  const tokenized = (search: UnifiedSearchIndex) =>
    search.conversations.tokenized + search.memories.tokenized + search.privacy.tokenized

  it('indexes each source once and reuses it for every keystroke', () => {
    const search = index()
    const documents = conversations.length + memories.length + privacy.length
    expect(tokenized(search)).toBe(documents)

    // Typing a phrase one character at a time, exactly as the search box receives it.
    let typed = ''
    for (const char of 'aurora project notes') {
      typed += char
      search.search(typed)
    }
    // Re-running with the same arrays (a re-render) adds nothing.
    search.setConversations(conversations)
    search.setMemories(memories)
    search.setPrivacy(privacy)
    expect(search.queries).toBe('aurora project notes'.length)
    expect(tokenized(search)).toBe(documents)
  })

  it('indexes only what is new when a source changes, and forgets what was removed', () => {
    const search = index()
    const before = tokenized(search)

    const added = [...conversations, turn('t9', 'c3', 'user', 'Book the zqxv room', 2000)]
    search.setConversations(added)
    expect(tokenized(search)).toBe(before + 1)
    expect(ids('conversation', 'zqxv', search)).toEqual(['t9'])

    // A store that drops an entry: the entry stops matching.
    search.setMemories(memories.filter((memory) => memory.id !== 'm1'))
    expect(ids('memory', 'aurora', search)).toEqual([])
    expect(ids('memory', 'drive', search)).toEqual(['m2'])
  })

  it('does not reuse a stale word cache after the index changes', () => {
    const search = index()
    expect(ids('conversation', 'tokyo', search)).toEqual(['t4', 't3'])
    search.setConversations([...conversations, turn('t8', 'c3', 'user', 'Tokyo again', 1500)])
    expect(ids('conversation', 'tokyo', search)).toEqual(['t8', 't4', 't3'])
  })
})

describe('debounce', () => {
  it('runs once after typing stops, not once per key', () => {
    vi.useFakeTimers()
    try {
      const run: string[] = []
      const debounced = createDebounced((value: string) => run.push(value), 120)
      for (const char of 'notepad') {
        debounced.call(char)
        vi.advanceTimersByTime(30)
      }
      expect(run).toEqual([])
      vi.advanceTimersByTime(120)
      expect(run).toEqual(['d'])

      // Clearing is not delayed, and a cancelled search never fires.
      debounced.call('x')
      debounced.flush('')
      vi.advanceTimersByTime(1000)
      expect(run).toEqual(['d', ''])
      debounced.call('y')
      debounced.cancel()
      vi.advanceTimersByTime(1000)
      expect(run).toEqual(['d', ''])
    } finally {
      vi.useRealTimers()
    }
  })
})
