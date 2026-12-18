import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONVERSATION_RANK_MAX_CANDIDATES,
  CONVERSATION_RANK_QUERY_MAX_CHARS,
  CONVERSATION_RANK_SNIPPET_MAX_CHARS,
  CONVERSATION_RANK_TOTAL_CHARS,
  CONVERSATION_SEARCH_DEFAULT_LIMIT,
  CONVERSATION_SEARCH_MAX_RESULTS,
  CONVERSATION_SEARCH_SCAN_LIMIT,
  parseRankedIds,
  sanitizeRankRequest,
  type ConversationRankRequest,
} from '../../shared/conversationSearchTypes'
import type { ConversationTurn } from '../../shared/conversationTypes'
import { runAction, runRemoteAction } from '../src/services/actions'
import {
  CONVERSATION_SEARCH_PATH,
  LOGGING_DISABLED_MESSAGE,
  parseConversationSearchQuery,
  searchConversations,
  searchStoredConversations,
} from '../src/services/conversationSearch'
import { answerLocalCommand, matchLocalCommand } from '../src/services/localCommands'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useConversationLogStore } from '../src/state/conversationLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}))

vi.mock('../src/services/api', () => ({ api: apiMock }))

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
// Fixed local timestamps so date labels are deterministic.
const BASE_TIME = new Date(2026, 11, 10, 14, 15, 0, 0).getTime()

function makeExchange(
  index: number,
  userText: string,
  assistantText: string,
  at = BASE_TIME + index * DAY,
): ConversationTurn[] {
  const cid = `c-${index}`
  return [
    { id: `u-${index}`, conversationId: cid, role: 'user', text: userText, at },
    { id: `a-${index}`, conversationId: cid, role: 'assistant', text: assistantText, at: at + 2_000 },
  ]
}

beforeEach(() => {
  apiMock.mockReset()
  useSettingsStore.setState({
    setupCompleted: true,
    confirmActions: false,
    conversationHistory: true,
    permissions: { ...DEFAULT_PERMISSIONS },
  })
  useConversationLogStore.setState({ turns: [], error: '' })
  useActionLogStore.setState({ entries: [] })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseConversationSearchQuery & local command routing', () => {
  it.each([
    ['find when I asked about the auto-updater', 'auto-updater'],
    ['Hey Sentinel, find when I asked about the auto-updater?', 'auto-updater'],
    ['when did I ask about the auto-updater', 'auto-updater'],
    ['when did we talk about backup settings', 'backup settings'],
    ['what did you say about focus mode', 'focus mode'],
    ['search my conversations for microphone', 'microphone'],
    ['search past conversations about quick commands', 'quick commands'],
    ['search chat history for keyboard shortcuts', 'keyboard shortcuts'],
    ['find the conversation where we talked about the auto-updater', 'auto-updater'],
    ['look up in my conversations auto-updater', 'auto-updater'],
  ])('parses %s -> %s', (utterance, expected) => {
    expect(parseConversationSearchQuery(utterance)).toEqual({ query: expected })
    expect(matchLocalCommand(utterance)).toEqual({ kind: 'search_conversations', query: expected })
  })

  it.each([
    'find my resume',
    'when does the bank close',
    'how does the auto-updater work',
    'tell me about the auto-updater',
    'open the auto-updater',
    'search the web for auto-updater',
    'what did we set up this week',
    'what did you learn about me today',
  ])('does not hijack unrelated utterance: %s', (utterance) => {
    expect(parseConversationSearchQuery(utterance)).toBeNull()
    const matched = matchLocalCommand(utterance)
    expect(matched?.kind).not.toBe('search_conversations')
  })
})

describe('searchConversations — keyword and rough-meaning matching', () => {
  const sampleTurns: ConversationTurn[] = [
    ...makeExchange(
      1,
      'How does the auto-updater check for new releases?',
      'Sentinel checks signed GitHub releases on startup and asks before restarting.',
      BASE_TIME,
    ),
    ...makeExchange(
      2,
      'My microphone sounds quiet in calls.',
      'You can pick a different input device in Control Center under Voice.',
      BASE_TIME + DAY,
    ),
    ...makeExchange(
      3,
      'Turn on focus mode whenever I am in VS Code so notifications stop popping up.',
      'Focus mode detects sustained deep work in your IDE automatically and holds unsolicited alerts.',
      BASE_TIME + 2 * DAY,
    ),
  ]

  it('matches by exact keyword and returns snippet, formatted date, and paired context', async () => {
    const ranker = vi.fn()
    const result = await searchConversations(sampleTurns, 'auto-updater', {
      enabled: true,
      locale: 'en-US',
      ranker,
    })

    expect(result.status).toBe('ok')
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toMatchObject({
      id: 'u-1',
      conversationId: 'c-1',
      role: 'user',
      matchKind: 'keyword',
    })
    expect(result.hits[0].snippet).toContain('auto-updater')
    expect(result.hits[0].dateLabel).toMatch(/2026/)
    expect(result.hits[0].context).toEqual({
      role: 'assistant',
      text: 'Sentinel checks signed GitHub releases on startup and asks before restarting.',
    })
    expect(result.spoken).toContain('auto-updater')
    expect(result.spoken).toContain('signed GitHub releases')
    // Direct keyword hits do not need an LLM round-trip.
    expect(ranker).not.toHaveBeenCalled()
    expect(result.usedLlmRanking).toBe(false)
  })

  it('matches hyphenation and stem variants locally ("auto updater", "updates")', async () => {
    const hyphenless = await searchConversations(sampleTurns, 'auto updater', {
      enabled: true,
      allowLlmRanking: false,
      locale: 'en-US',
    })
    expect(hyphenless.status).toBe('ok')
    expect(hyphenless.hits[0]?.id).toBe('u-1')

    const stem = await searchConversations(sampleTurns, 'updating', {
      enabled: true,
      allowLlmRanking: false,
      locale: 'en-US',
    })
    expect(stem.status).toBe('ok')
    expect(stem.hits[0]?.id).toBe('u-1')
  })

  it('matches by rough meaning locally when offline (concept/synonym overlap)', async () => {
    const result = await searchConversations(sampleTurns, 'automatic software upgrades', {
      enabled: true,
      allowLlmRanking: false,
      locale: 'en-US',
    })

    expect(result.status).toBe('ok')
    expect(result.hits[0]?.id).toBe('u-1')
    expect(result.hits[0]?.matchKind).toBe('meaning')
  })

  it('uses capped LLM-assisted ranking when local keywords miss and returns date/context', async () => {
    const ranker = vi.fn(async (req: ConversationRankRequest) => {
      expect(req.query).toBe('stop interruptions during coding')
      expect(req.candidates.length).toBeGreaterThan(0)
      return { ids: ['u-3'], usedLlm: true }
    })

    const result = await searchConversations(sampleTurns, 'stop interruptions during coding', {
      enabled: true,
      allowLlmRanking: true,
      locale: 'en-US',
      ranker,
    })

    expect(ranker).toHaveBeenCalledTimes(1)
    expect(result.usedLlmRanking).toBe(true)
    expect(result.status).toBe('ok')
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toMatchObject({
      id: 'u-3',
      conversationId: 'c-3',
      matchKind: 'meaning',
    })
    expect(result.hits[0].snippet).toContain('focus mode')
    expect(result.hits[0].context?.text).toContain('sustained deep work')
  })

  it('falls back cleanly to local results when the LLM ranking endpoint fails', async () => {
    apiMock.mockResolvedValue({ ok: false, status: 503, data: null })
    const result = await searchConversations(sampleTurns, 'software upgrade patch', {
      enabled: true,
      allowLlmRanking: true,
      locale: 'en-US',
    })

    expect(apiMock).toHaveBeenCalledWith(CONVERSATION_SEARCH_PATH, expect.objectContaining({ method: 'POST' }))
    expect(result.usedLlmRanking).toBe(false)
    expect(result.status).toBe('ok')
    expect(result.hits[0]?.id).toBe('u-1')
  })
})

describe('searchConversations — privacy / logging-disabled case', () => {
  const storedTurns = makeExchange(
    1,
    'Can the auto-updater install silently?',
    'It downloads in the background and waits for you to restart.',
  )

  it('explicitly says logging is disabled instead of silently returning nothing, and scans/sends nothing', async () => {
    const ranker = vi.fn()
    const result = await searchConversations(storedTurns, 'auto-updater', {
      enabled: false,
      allowLlmRanking: true,
      ranker,
    })

    expect(result.status).toBe('logging_disabled')
    expect(result.hits).toEqual([])
    expect(result.scannedTurns).toBe(0)
    expect(result.llmCandidateCount).toBe(0)
    expect(result.usedLlmRanking).toBe(false)
    expect(result.spoken).toBe(LOGGING_DISABLED_MESSAGE)
    expect(result.spoken).toMatch(/turned off/i)
    expect(ranker).not.toHaveBeenCalled()
  })

  it('respects useSettingsStore.conversationHistory = false in searchStoredConversations and voice commands without reading storage or calling the API', async () => {
    useSettingsStore.setState({ conversationHistory: false })
    useConversationLogStore.setState({ turns: storedTurns, error: '' })
    const listMock = vi.fn(async () => storedTurns)
    vi.stubGlobal('window', { senti: { conversationList: listMock } })

    const direct = await searchStoredConversations('auto-updater')
    expect(direct.status).toBe('logging_disabled')
    expect(direct.spoken).toMatch(/Conversation history is turned off/i)
    expect(listMock).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()

    const voice = await answerLocalCommand('find when I asked about the auto-updater')
    expect(voice).not.toBeNull()
    expect(voice!.private).toBe(true)
    expect(voice!.text).toMatch(/Conversation history is turned off/i)
    expect(listMock).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
  })
})

describe('searchConversations — scan, result, and LLM input capping', () => {
  it('caps returned results to the default limit and clamps oversized caller limits to CONVERSATION_SEARCH_MAX_RESULTS', async () => {
    const manyMatches: ConversationTurn[] = []
    for (let i = 1; i <= 15; i++) {
      manyMatches.push(
        ...makeExchange(
          i,
          `Question ${i} about the auto-updater behaviour`,
          `Answer ${i} explaining auto-updater check #${i}.`,
          BASE_TIME + i * HOUR,
        ),
      )
    }

    const defaultRes = await searchConversations(manyMatches, 'auto-updater', {
      enabled: true,
      allowLlmRanking: false,
      locale: 'en-US',
    })
    expect(defaultRes.status).toBe('ok')
    expect(defaultRes.totalMatches).toBe(15)
    expect(defaultRes.hits).toHaveLength(CONVERSATION_SEARCH_DEFAULT_LIMIT)
    expect(defaultRes.resultCapped).toBe(true)
    expect(defaultRes.spoken).toContain(`showing the top ${CONVERSATION_SEARCH_DEFAULT_LIMIT}`)

    const customSmall = await searchConversations(manyMatches, 'auto-updater', {
      enabled: true,
      allowLlmRanking: false,
      limit: 3,
      locale: 'en-US',
    })
    expect(customSmall.hits).toHaveLength(3)
    expect(customSmall.resultCapped).toBe(true)

    const clampedHigh = await searchConversations(manyMatches, 'auto-updater', {
      enabled: true,
      allowLlmRanking: false,
      limit: 99,
      locale: 'en-US',
    })
    expect(clampedHigh.hits).toHaveLength(CONVERSATION_SEARCH_MAX_RESULTS)
    expect(clampedHigh.resultCapped).toBe(true)
  })

  it('caps how many turns are scanned to CONVERSATION_SEARCH_SCAN_LIMIT (newest first)', async () => {
    const turns: ConversationTurn[] = []
    // Very old match outside the 200-turn scan window.
    turns.push(
      ...makeExchange(
        0,
        'Ancient question about the quantum-flux-capacitor',
        'Ancient answer about the quantum-flux-capacitor.',
        BASE_TIME,
      ),
    )
    // 110 newer exchanges = 220 newer turns (exceeds CONVERSATION_SEARCH_SCAN_LIMIT = 200).
    for (let i = 1; i <= 110; i++) {
      turns.push(
        ...makeExchange(
          i,
          `Routine check number ${i}`,
          `All good for check ${i}.`,
          BASE_TIME + i * HOUR,
        ),
      )
    }

    const result = await searchConversations(turns, 'quantum-flux-capacitor', {
      enabled: true,
      allowLlmRanking: false,
      locale: 'en-US',
    })

    expect(result.totalTurns).toBe(222)
    expect(result.scannedTurns).toBe(CONVERSATION_SEARCH_SCAN_LIMIT)
    expect(result.scanTruncated).toBe(true)
    expect(result.status).toBe('no_matches')
    expect(result.hits).toEqual([])
    expect(result.spoken).toContain(`last ${CONVERSATION_SEARCH_SCAN_LIMIT} turns`)
  })

  it('caps candidates, per-snippet chars, total chars, and query length sent to LLM-assisted ranking', async () => {
    const longFiller = 'word '.repeat(200) // 1000 chars each
    const turns: ConversationTurn[] = []
    for (let i = 1; i <= 30; i++) {
      turns.push(
        ...makeExchange(
          i,
          `Topic ${i} ${longFiller}`,
          `Reply ${i} ${longFiller}`,
          BASE_TIME + i * HOUR,
        ),
      )
    }

    let captured: ConversationRankRequest | null = null
    const ranker = vi.fn(async (req: ConversationRankRequest) => {
      captured = req
      return { ids: [req.candidates[0].id], usedLlm: true }
    })

    const hugeQuery = `unmatched semantic query ${'x'.repeat(300)}`
    const result = await searchConversations(turns, hugeQuery, {
      enabled: true,
      allowLlmRanking: true,
      ranker,
      locale: 'en-US',
    })

    expect(ranker).toHaveBeenCalledTimes(1)
    expect(captured).not.toBeNull()
    expect(captured!.query.length).toBeLessThanOrEqual(CONVERSATION_RANK_QUERY_MAX_CHARS)
    expect(captured!.candidates.length).toBeLessThanOrEqual(CONVERSATION_RANK_MAX_CANDIDATES)
    const totalChars = captured!.candidates.reduce((sum, c) => sum + c.text.length, 0)
    expect(totalChars).toBeLessThanOrEqual(CONVERSATION_RANK_TOTAL_CHARS)
    for (const candidate of captured!.candidates) {
      expect(candidate.text.length).toBeLessThanOrEqual(CONVERSATION_RANK_SNIPPET_MAX_CHARS)
    }
    expect(result.llmCandidateCount).toBe(captured!.candidates.length)
    expect(result.usedLlmRanking).toBe(true)
  })

  it('sanitizes rank requests and filters out hallucinated or duplicate ids from LLM replies', () => {
    const oversized = {
      query: 'a'.repeat(500),
      limit: 50,
      candidates: Array.from({ length: 40 }, (_, i) => ({
        id: `t-${i}`,
        role: 'user',
        date: 'Dec 10, 2026',
        text: `snippet ${i} ${'z'.repeat(400)}`,
      })),
    }

    const clean = sanitizeRankRequest(oversized)
    expect(clean).not.toBeNull()
    expect(clean!.query.length).toBeLessThanOrEqual(CONVERSATION_RANK_QUERY_MAX_CHARS)
    expect(clean!.limit).toBe(CONVERSATION_SEARCH_MAX_RESULTS)
    expect(clean!.candidates.length).toBeLessThanOrEqual(CONVERSATION_RANK_MAX_CANDIDATES)
    const totalChars = clean!.candidates.reduce((s, c) => s + c.text.length, 0)
    expect(totalChars).toBeLessThanOrEqual(CONVERSATION_RANK_TOTAL_CHARS)
    for (const c of clean!.candidates) {
      expect(c.text.length).toBeLessThanOrEqual(CONVERSATION_RANK_SNIPPET_MAX_CHARS)
    }

    const allowed = new Set(['t-1', 't-2', 't-3'])
    expect(
      parseRankedIds('```json\n{"ids":["t-2","invented-id","t-2","t-1","t-3"]}\n```', allowed, 2),
    ).toEqual(['t-2', 't-1'])
  })
})

describe('storage reuse, voice action dispatch, and privacy boundaries', () => {
  it('reuses window.senti.conversationList() even when the renderer store has not been opened yet', async () => {
    const diskTurns = makeExchange(
      7,
      'Did I ask about the auto-updater last week?',
      'Yes, we checked how the auto-updater verifies signed releases.',
    )
    const listMock = vi.fn(async () => diskTurns)
    vi.stubGlobal('window', { senti: { conversationList: listMock } })
    expect(useConversationLogStore.getState().turns).toEqual([])

    const reply = await answerLocalCommand('find when I asked about the auto-updater')
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(reply).not.toBeNull()
    expect(reply!.private).toBe(true)
    expect(reply!.text).toContain('auto-updater')
    expect(reply!.text).toContain('signed releases')
    // Audit log records the action without leaking personal query or snippets.
    const audit = useActionLogStore.getState().entries
    expect(audit).toHaveLength(1)
    expect(audit[0].action).toBe('search_conversations')
    expect(audit[0].target).toBe('')
    expect(audit[0].outcome).not.toContain('auto-updater')
    expect(audit[0].outcome).not.toContain('signed releases')
  })

  it('blocks remote execution of search_conversations and supports local runAction', async () => {
    vi.stubGlobal('window', { senti: {} })
    const remote = await runRemoteAction({ name: 'search_conversations', args: { query: 'auto-updater' } })
    expect(remote.status).toBe('rejected')

    useConversationLogStore.setState({
      turns: makeExchange(
        1,
        'Tell me about the auto-updater',
        'It downloads updates from GitHub releases.',
      ),
      error: '',
    })
    const outcome = await runAction({ name: 'search_conversations', args: { query: 'auto-updater' } }, 'voice')
    expect(outcome).toContain('auto-updater')
    expect(outcome).toContain('GitHub releases')
  })
})
