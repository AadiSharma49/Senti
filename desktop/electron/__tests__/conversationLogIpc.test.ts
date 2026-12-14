import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONVERSATION_LOG_LIMIT, type ConversationTurn } from '../../../shared/conversationTypes'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
let api: Window['senti']
let dir: string
let file: string
let origin: string
vi.mock('electron', () => ({
  default: {
    app: { getPath: () => dir, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => handlers.set(channel, fn),
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!({}, ...args)),
    sendSync: (channel: string, ...args: unknown[]) => {
      const event = { returnValue: undefined, senderFrame: { url: `${origin}/index.html` } }
      handlers.get(channel)!(event, ...args)
      return event.returnValue
    },
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: Window['senti']) => { api = bridge } },
}))

async function launch(port: number) {
  origin = `http://127.0.0.1:${port}`
  vi.resetModules()
  handlers.clear()
  await import('../main')
  await import('../preload')
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'senti-conversations-'))
  file = join(dir, 'conversations.json')
  await launch(47625)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const turn = (id: string, text: string, at = 1, conversationId = 'c1'): ConversationTurn => ({
  id, conversationId, role: 'user', text, at,
})

it('stores turns in a local file and hands back the whole log', async () => {
  expect(await api.conversationList()).toEqual([])
  const stored = await api.conversationAppend([turn('t1', 'What time is it?'), { ...turn('t2', 'Nine.', 2), role: 'assistant' }])
  expect(stored.map((entry) => entry.text)).toEqual(['What time is it?', 'Nine.'])
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(stored)
  // The file holds only the turn fields — nothing else is written alongside.
  expect(Object.keys(stored[0]).sort()).toEqual(['at', 'conversationId', 'id', 'role', 'text'])
})

it('keeps the history across a relaunch', async () => {
  await api.conversationAppend([turn('t1', 'Before the restart')])
  await launch(47626)
  expect((await api.conversationList()).map((entry) => entry.text)).toEqual(['Before the restart'])
})

it('ignores turns it already has, malformed turns, and unknown fields', async () => {
  const first = await api.conversationAppend([turn('t1', 'Kept')])
  // A retried delivery of the same turn, a turn with no text, and a non-array.
  expect(await api.conversationAppend([{ ...turn('t1', 'Changed text'), note: 'extra' } as unknown as ConversationTurn])).toEqual(first)
  expect(await api.conversationAppend([turn('t2', ''), turn('', 'no id')])).toEqual(first)
  expect(await api.conversationAppend('not a list' as unknown as ConversationTurn[])).toEqual(first)
  const extra = await api.conversationAppend([{ ...turn('t3', 'Extra fields dropped'), rawAudio: 'never' } as unknown as ConversationTurn])
  expect(extra).toHaveLength(2)
  expect(extra[1]).toEqual(turn('t3', 'Extra fields dropped'))
})

it('keeps only the newest turns once the limit is reached', async () => {
  const many = Array.from({ length: CONVERSATION_LOG_LIMIT + 20 }, (_, index) => turn(`t${index}`, `Turn ${index}`, index))
  const stored = await api.conversationAppend(many)
  expect(stored).toHaveLength(CONVERSATION_LOG_LIMIT)
  expect(stored[0].text).toBe(`Turn 20`)
  expect(stored.at(-1)!.text).toBe(`Turn ${CONVERSATION_LOG_LIMIT + 19}`)
})

it('never rewrites a history file it cannot understand', async () => {
  for (const raw of ['{', '{}', '[{"id":"old","text":"unparseable shape"}]']) {
    writeFileSync(file, raw)
    expect(await api.conversationList()).toEqual([])
    await expect(api.conversationAppend([turn('t1', 'Must not replace it')])).rejects.toThrow()
    await expect(api.conversationClear()).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe(raw)
  }
})

it('leaves the existing history intact when a write fails, then succeeds on retry', async () => {
  const stored = await api.conversationAppend([turn('t1', 'Already here')])
  mkdirSync(file + '.tmp') // blocks the staged write without touching the original
  await expect(api.conversationAppend([turn('t2', 'Not written')])).rejects.toThrow()
  expect(await api.conversationList()).toEqual(stored)
  rmSync(file + '.tmp', { recursive: true })
  expect(await api.conversationAppend([turn('t3', 'Written on retry')])).toHaveLength(2)
})

it('clears to an empty history, and an empty history stays initialised', async () => {
  await api.conversationAppend([turn('t1', 'To be removed')])
  expect(await api.conversationClear()).toEqual([])
  expect(readFileSync(file, 'utf8')).toBe('[]')
  await launch(47627)
  expect(await api.conversationList()).toEqual([])
  expect(await api.conversationAppend([])).toEqual([])
  expect(existsSync(file + '.tmp')).toBe(false)
})
