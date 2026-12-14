/**
 * The privacy log (one merged, local view of existing records) and the
 * conversation log store — plus a size check: search must stay responsive on
 * a long history, not just on the handful of items the matching tests use.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ConversationTurn } from '../../shared/conversationTypes'
import type { ProactiveLogEntry } from '../../shared/proactiveTypes'
import { privacyLogEntries } from '../src/services/privacyLog'
import { UnifiedSearchIndex } from '../src/services/unifiedSearch'
import type { DesktopActionLogEntry } from '../src/state/actionLogStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { useSettingsStore } from '../src/state/settingsStore'

describe('privacy log', () => {
  it('merges every local record into one list, newest first', () => {
    const entries = privacyLogEntries({
      actions: [
        { id: 'a-late', ts: 900, action: 'open_app', label: 'Open application', target: 'Notepad', source: 'voice', status: 'executed', outcome: 'Opening Notepad.' },
        { id: 'a-early', ts: 100, action: 'open_file', label: 'Open file', target: '', source: 'remote', status: 'rejected', outcome: 'Not allowed.' },
      ],
      clipboard: [
        { id: 'k', ts: 500, status: 'executed', reference: 'this', request: 'what does this say', outcome: 'empty', chars: 0, truncated: false, preview: '' },
      ],
      screen: [{ ts: 700, summary: 'Reading email', apps: ['Outlook'], activity: 'working', label: 'Mail', fresh: true }],
      proactive: [{ id: 'p', at: 300, text: 'Suggested a break', reason: 'Two hours of work' }],
    })

    expect(entries.map((entry) => entry.id)).toEqual(['action:a-late', 'screen:700:0', 'clipboard:k', 'proactive:p', 'action:a-early'])
    expect(entries[0]).toMatchObject({ kind: 'action', title: 'Open application — Notepad', detail: 'Opening Notepad.', tone: 'ok' })
    expect(entries.at(-1)).toMatchObject({ kind: 'action', tone: 'blocked' })
    expect(entries.find((entry) => entry.id === 'clipboard:k')).toMatchObject({
      title: 'Read the clipboard for “what does this say”',
      tone: 'read',
    })
    expect(entries.find((entry) => entry.id === 'screen:700:0')?.detail).toContain('Apps: Outlook')
    expect(entries.find((entry) => entry.id === 'proactive:p')).toMatchObject({ detail: 'Two hours of work', tone: 'automatic' })
  })

  it('gives every record a stable id, so search can jump back to the same one', () => {
    const sources = {
      actions: [{ id: 'a', ts: 1, action: 'open_app', label: 'Open application', target: '', source: 'voice' as const, status: 'executed' as const, outcome: 'ok' }],
      clipboard: [],
      screen: [
        { ts: 5, summary: 'One', apps: [], activity: 'idle' as const, label: '', fresh: true },
        { ts: 5, summary: 'Two', apps: [], activity: 'idle' as const, label: '', fresh: true },
      ],
      proactive: [],
    }
    // Two observations in the same millisecond still get different ids.
    const ids = privacyLogEntries(sources).map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(privacyLogEntries(sources).map((entry) => entry.id)).toEqual(ids)
  })

  it('is empty when nothing has been recorded, and never invents entries', () => {
    expect(privacyLogEntries({ actions: [], clipboard: [], screen: [], proactive: [] })).toEqual([])
  })
})

describe('conversation log store', () => {
  const bridge = () => globalThis.window?.senti as { conversationAppend: ReturnType<typeof vi.fn>; conversationList: ReturnType<typeof vi.fn>; conversationClear: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    useConversationLogStore.setState({ turns: [], error: '' })
    useConversationLogStore.getState().beginConversation()
    useSettingsStore.setState({ conversationHistory: true })
    vi.stubGlobal('window', {
      senti: {
        // Like main: answers with the whole stored log, not just the new turns.
        conversationAppend: vi.fn(async () => useConversationLogStore.getState().turns),
        conversationList: vi.fn(async () => []),
        conversationClear: vi.fn(async () => []),
      },
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('logs an exchange as two turns of one conversation, through the main process', async () => {
    await useConversationLogStore.getState().record('What is on my calendar?', 'Two meetings today.')
    const turns = useConversationLogStore.getState().turns
    expect(turns.map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'What is on my calendar?'],
      ['assistant', 'Two meetings today.'],
    ])
    expect(turns[0].conversationId).toBe(turns[1].conversationId)
    expect(bridge().conversationAppend).toHaveBeenCalledWith(turns)

    // The next conversation is a new group.
    useConversationLogStore.getState().beginConversation()
    await useConversationLogStore.getState().record('Thanks', 'Anytime.')
    const all = useConversationLogStore.getState().turns
    expect(new Set(all.map((turn) => turn.conversationId)).size).toBe(2)
    expect(all).toHaveLength(4)
  })

  it('logs nothing while the history setting is off, and keeps what was already logged', async () => {
    await useConversationLogStore.getState().record('Kept', 'Noted.')
    useSettingsStore.getState().setConversationHistory(false)
    await useConversationLogStore.getState().record('Not kept', 'Not logged.')

    expect(useConversationLogStore.getState().turns.map((turn) => turn.text)).toEqual(['Kept', 'Noted.'])
    expect(bridge().conversationAppend).toHaveBeenCalledTimes(1)
  })

  it('keeps the exchange in view when the disk write fails, and says so', async () => {
    bridge().conversationAppend.mockRejectedValueOnce(new Error('disk full'))
    await useConversationLogStore.getState().record('Still searchable', 'For now.')

    const state = useConversationLogStore.getState()
    expect(state.turns.map((turn) => turn.text)).toContain('Still searchable')
    expect(state.error).toMatch(/Couldn't save/)
  })

  it('replaces its copy with what main reports as stored, and clears through main', async () => {
    bridge().conversationAppend.mockResolvedValueOnce([{ id: 't-main', conversationId: 'c', role: 'user', text: 'From the file', at: 1 }])
    await useConversationLogStore.getState().record('Hello', 'Hi')
    expect(useConversationLogStore.getState().turns.map((turn) => turn.id)).toEqual(['t-main'])

    bridge().conversationList.mockResolvedValueOnce([{ id: 't-list', conversationId: 'c', role: 'user', text: 'Loaded', at: 2 }])
    await useConversationLogStore.getState().refresh()
    expect(useConversationLogStore.getState().turns[0].text).toBe('Loaded')

    await useConversationLogStore.getState().clear()
    expect(useConversationLogStore.getState().turns).toEqual([])
    expect(bridge().conversationClear).toHaveBeenCalledOnce()
  })

  it('is wired into the same branch that keeps private turns out of the model context', () => {
    const source = readFileSync(join(process.cwd(), 'src/state/wakeStore.ts'), 'utf8')
    const guarded = source.match(/if \(keep && !editorResult && !localOnly[^)]*\)\s*\{([\s\S]*?)\n {4}\}/)
    expect(guarded).not.toBeNull()
    expect(guarded![1]).toContain('history.push(')
    expect(guarded![1]).toContain('useConversationLogStore.getState().record(')
    // And it is the only place a turn is recorded.
    expect(source.match(/\.record\(userText, spoken\)/g)).toHaveLength(1)
  })
})

/**
 * A long history: 60 conversations of 12 turns, a full memory file, and
 * 800 privacy records — about 1,700 documents, several times anything the
 * stores actually keep.
 */
function largeHistory() {
  const subjects = ['quarterly', 'aurora', 'invoice', 'standup', 'flight', 'battery', 'resume', 'sprint', 'wifi', 'printer']
  const verbs = ['open', 'summarise', 'find', 'close', 'check', 'schedule', 'rename', 'export']
  const fills = ['report', 'notes', 'draft', 'spreadsheet', 'presentation', 'folder', 'ticket', 'email']

  const turns: ConversationTurn[] = []
  for (let conversation = 0; conversation < 60; conversation++) {
    for (let exchange = 0; exchange < 6; exchange++) {
      const at = 1_000_000 + conversation * 100 + exchange * 2
      const subject = subjects[(conversation + exchange) % subjects.length]
      turns.push(
        { id: `t-${conversation}-${exchange}-u`, conversationId: `c-${conversation}`, role: 'user', text: `${verbs[exchange % verbs.length]} the ${subject} ${fills[exchange % fills.length]} please`, at },
        { id: `t-${conversation}-${exchange}-a`, conversationId: `c-${conversation}`, role: 'assistant', text: `Done — the ${subject} ${fills[(exchange + 3) % fills.length]} is ${exchange % 2 ? 'closed' : 'open'} now.`, at: at + 1 }
      )
    }
  }
  // One turn with a word that appears nowhere else.
  turns.push({ id: 't-needle', conversationId: 'c-needle', role: 'user', text: 'Remind me about the zqxv launch', at: 2_000_000 })

  const memories = Array.from({ length: 200 }, (_, index) => ({
    id: `m-${index}`,
    text: `Fact ${index}: my ${fills[index % fills.length]} lives in ${subjects[index % subjects.length]} on drive ${String.fromCharCode(67 + (index % 4))}`,
    createdAt: 900_000 + index,
  }))

  const actions: DesktopActionLogEntry[] = Array.from({ length: 400 }, (_, index) => ({
    id: `a-${index}`, ts: 800_000 + index, action: 'open_app', label: index % 5 ? 'Open application' : 'Open file',
    target: subjects[index % subjects.length], source: index % 2 ? 'voice' : 'remote',
    status: index % 7 === 0 ? 'rejected' : 'executed', outcome: index % 7 === 0 ? 'Not allowed to open that.' : `Opening ${subjects[index % subjects.length]}.`,
  }))
  const clipboard = Array.from({ length: 150 }, (_, index) => ({
    id: `k-${index}`, ts: 700_000 + index, status: 'executed' as const, reference: 'this' as const,
    request: `what does this say about ${fills[index % fills.length]}`, outcome: 'prepared' as const, chars: 120, truncated: false,
    preview: `${subjects[index % subjects.length]} ${fills[index % fills.length]} copied from somewhere`,
  }))
  const screen = Array.from({ length: 150 }, (_, index) => ({
    ts: 600_000 + index, summary: `Working on the ${fills[index % fills.length]} in ${subjects[index % subjects.length]}`,
    apps: ['Editor'], activity: 'working' as const, label: 'Editor', fresh: true,
  }))
  const proactive: ProactiveLogEntry[] = Array.from({ length: 100 }, (_, index) => ({
    id: `p-${index}`, at: 500_000 + index, text: `Suggested a ${index % 3 ? 'break' : 'standup'}`, reason: 'You have been working a while.',
  }))
  return { turns, memories, privacy: privacyLogEntries({ actions, clipboard, screen, proactive }) }
}

const ms = (from: number) => Math.round((performance.now() - from) * 100) / 100

describe('search stays responsive on a long history', () => {
  it('indexes ~1,700 documents quickly and answers in a couple of milliseconds', () => {
    const { turns, memories, privacy } = largeHistory()
    const search = new UnifiedSearchIndex()

    const buildStart = performance.now()
    search.setConversations(turns)
    search.setMemories(memories)
    search.setPrivacy(privacy)
    const buildMs = ms(buildStart)

    const documents = turns.length + memories.length + privacy.length
    expect(documents).toBeGreaterThan(1_600)
    expect(search.conversations.size + search.memories.size + search.privacy.size).toBe(documents)
    // Generous ceiling for a slow machine; this is typically a few milliseconds.
    expect(buildMs).toBeLessThan(1500)

    // Warm up, then time a realistic mix: single words, a word being typed,
    // and multi-word queries. Each must complete in well under a frame.
    for (const query of ['aurora', 'open the report', 'q', 'standup notes', 'fact']) search.search(query)
    const queries = [
      ...subjects(),
      ...Array.from({ length: 40 }, (_, index) => 'quarte'.slice(0, (index % 6) + 1)),
      // Verb/filler pairs that actually occur in the generated turns.
      ...['open the report', 'summarise the notes', 'find the draft'].flatMap((query) => [query, query, query, query]),
    ]
    // Timings are taken a few times and the calmest run is used, so another
    // test hogging the CPU cannot fail this on an otherwise fast machine.
    let median = Infinity
    let worst = Infinity
    for (let attempt = 0; attempt < 4 && (median >= 8 || worst >= 60); attempt++) {
      const times: number[] = []
      for (const query of queries) {
        const started = performance.now()
        const result = search.search(query)
        times.push(performance.now() - started)
        expect(result.groups.length, `no results for ${query}`).toBeGreaterThan(0)
      }
      times.sort((a, b) => a - b)
      median = Math.min(median, times[Math.floor(times.length / 2)])
      worst = Math.min(worst, times.at(-1)!)
    }
    console.log(`unified search: ${documents} documents, index built in ${buildMs} ms, median query ${median.toFixed(2)} ms, worst ${worst.toFixed(2)} ms`)
    // Budgets for a low-end machine, many times this machine's result.
    expect(median).toBeLessThan(8)
    expect(worst).toBeLessThan(60)
  })

  it('examines only the documents that can match, however large the history', () => {
    const { turns, memories, privacy } = largeHistory()
    const search = new UnifiedSearchIndex()
    search.setConversations(turns)
    search.setMemories(memories)
    search.setPrivacy(privacy)
    const documents = turns.length + memories.length + privacy.length

    // A selective word: only the documents containing it are looked at.
    search.search('zqxv')
    expect(search.conversations.scored).toBe(1)
    expect(search.memories.scored + search.privacy.scored).toBe(0)

    // A common word, narrowed by a second word: the rarer word decides how
    // many documents are examined, not the common one.
    search.search('the zqxv')
    expect(search.conversations.scored).toBe(1)

    // Even the broadest single word never means scoring the whole history
    // in every source: a word that is in no memory examines no memories.
    search.search('opening')
    expect(search.memories.scored).toBe(0)
    expect(search.conversations.scored + search.privacy.scored).toBeLessThan(documents)
  })

  it('does not rescan the history while a long query is typed', () => {
    const { turns, memories, privacy } = largeHistory()
    const search = new UnifiedSearchIndex()
    search.setConversations(turns)
    search.setMemories(memories)
    search.setPrivacy(privacy)
    const tokenized = search.conversations.tokenized + search.memories.tokenized + search.privacy.tokenized

    const phrase = 'find the quarterly report in the aurora folder'
    for (let length = 1; length <= phrase.length; length++) {
      search.search(phrase.slice(0, length))
    }
    expect(search.queries).toBe(phrase.length)

    // Not one document was looked at again: typing only read the index.
    expect(search.conversations.tokenized + search.memories.tokenized + search.privacy.tokenized).toBe(tokenized)
  })

  it('adds a new exchange to a large index for the cost of that exchange alone', () => {
    const { turns, memories, privacy } = largeHistory()
    const search = new UnifiedSearchIndex()
    search.setConversations(turns)
    search.setMemories(memories)
    search.setPrivacy(privacy)
    const before = search.conversations.tokenized

    // Every store produces a new array per change; unchanged items keep their identity.
    const added: ConversationTurn[] = [
      ...turns,
      { id: 't-new-u', conversationId: 'c-new', role: 'user', text: 'Where is the wembley ticket', at: 3_000_000 },
      { id: 't-new-a', conversationId: 'c-new', role: 'assistant', text: 'In your downloads folder.', at: 3_000_001 },
    ]
    search.setConversations(added)
    expect(search.conversations.tokenized).toBe(before + 2)

    const hit = search.search('wembley').groups.find((group) => group.kind === 'conversation')?.hits
    expect(hit?.map((match) => match.id)).toEqual(['t-new-u'])
    // And a needle in a 720-turn haystack is still found.
    expect(search.search('zqxv').groups[0].hits[0].id).toBe('t-needle')
  })

  it('keeps result lists bounded when a common word matches most of the history', () => {
    const { turns, memories, privacy } = largeHistory()
    const search = new UnifiedSearchIndex()
    search.setConversations(turns)
    search.setMemories(memories)
    search.setPrivacy(privacy)

    const result = search.search('the')
    expect(result.groups.every((group) => group.hits.length <= 8)).toBe(true)
    expect(result.total).toBeGreaterThan(1_000)
  })
})

function subjects() {
  return ['quarterly', 'aurora', 'invoice', 'standup', 'flight', 'battery', 'resume', 'sprint', 'wifi', 'printer', 'report', 'notes']
}
