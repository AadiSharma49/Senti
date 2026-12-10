import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TIMEOUT_MESSAGE, UNREACHABLE_MESSAGE, fetchWithDeadline } from '../apiTransport'
import {
  API_TIMEOUT_CHAT_MS,
  API_TIMEOUT_DEFAULT_MS,
  API_TIMEOUT_HEAVY_MS,
  API_TIMEOUT_MAX_MS,
  API_TIMEOUT_MIN_MS,
  API_TIMEOUT_PROBE_MS,
  apiTimeoutFor,
  netOutcomeOf,
} from '../../../shared/connectivityTypes'

/**
 * The bug this guards: `fetch` has no timeout, so a server that accepted the
 * connection and then said nothing left a voice turn "working" for minutes.
 * These run against real sockets — a real server that really never answers —
 * because a mocked fetch would only prove the mock.
 */

type Behaviour = (req: IncomingMessage, res: ServerResponse) => void

const sockets = new Set<Socket>()
let server: Server
let behaviour: Behaviour
let origin: string

async function listen(): Promise<void> {
  server = createServer((req, res) => behaviour(req, res))
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function close(): Promise<void> {
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/** A port nothing is listening on: taken, then given back. */
async function deadOrigin(): Promise<string> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return `http://127.0.0.1:${port}`
}

const realFetch = (url: string, init: RequestInit) => fetch(url, init)
const stalled: Behaviour = () => { /* accept the request, never answer it */ }
const stalledBody: Behaviour = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.write('{"reply":"half an ans') // …and nothing more
}
const json = (status: number, body: unknown): Behaviour => (_req, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Fails the test if `promise` is still pending after `ms` — "never hangs", stated as an assertion. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

describe('fetchWithDeadline', () => {
  beforeEach(listen)
  afterEach(close)

  it('returns the response when the server answers', async () => {
    behaviour = json(200, { reply: 'hello' })
    expect(await fetchWithDeadline(realFetch, `${origin}/api/device/chat`, { method: 'POST' }, 5_000)).toEqual({
      ok: true, status: 200, data: { reply: 'hello' }, net: 'reached',
    })
  })

  it('counts any HTTP status as having reached the server', async () => {
    behaviour = json(503, { error: 'model backend down' })
    expect(await fetchWithDeadline(realFetch, `${origin}/api/device/chat`, {}, 5_000)).toEqual({
      ok: false, status: 503, data: { error: 'model backend down' }, net: 'reached',
    })
    behaviour = (_req, res) => { res.writeHead(404); res.end('not json') }
    expect(await fetchWithDeadline(realFetch, `${origin}/api/device/ping`, {}, 5_000)).toEqual({
      ok: false, status: 404, data: null, net: 'reached',
    })
  })

  it('gives up on a server that accepts the connection and then says nothing', async () => {
    behaviour = stalled
    const started = Date.now()
    const result = await within(3_000, fetchWithDeadline(realFetch, `${origin}/api/device/chat`, { method: 'POST' }, 250))
    expect(result).toEqual({ ok: false, status: 0, data: { error: TIMEOUT_MESSAGE, reason: 'timeout' }, net: 'timeout' })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('gives up on a response whose body stops arriving half way', async () => {
    behaviour = stalledBody
    const result = await within(3_000, fetchWithDeadline(realFetch, `${origin}/api/device/chat`, {}, 250))
    expect(result.net).toBe('timeout')
    expect(result.status).toBe(0)
  })

  it('hangs up on the stalled request rather than leaving the socket open', async () => {
    let hungUp: () => void = () => {}
    const closed = new Promise<void>((resolve) => { hungUp = resolve })
    behaviour = (req) => { req.socket.on('close', hungUp) }
    await fetchWithDeadline(realFetch, `${origin}/api/device/chat`, {}, 200)
    await within(3_000, closed)
  })

  it('reports an unreachable server plainly, without the raw network error', async () => {
    const result = await within(8_000, fetchWithDeadline(realFetch, `${await deadOrigin()}/api/device/chat`, {}, 6_000))
    expect(result).toEqual({ ok: false, status: 0, data: { error: UNREACHABLE_MESSAGE, reason: 'unreachable' }, net: 'unreachable' })
    expect(JSON.stringify(result)).not.toMatch(/ECONNREFUSED|ENOTFOUND|fetch failed|at .*\(/)
  })

  it('never rejects, whatever the fetch underneath does', async () => {
    const throws = () => { throw new TypeError('fetch failed') }
    const rejects = () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND api.example'), { code: 'ENOTFOUND' }))
    for (const broken of [throws, rejects]) {
      const result = await fetchWithDeadline(broken as never, 'https://api.example/api/device/chat', {}, 1_000)
      expect(result.net).toBe('unreachable')
      expect(result.data).toEqual({ error: UNREACHABLE_MESSAGE, reason: 'unreachable' })
    }
  })

  it('still answers on time when the fetch underneath ignores its abort signal', async () => {
    const deaf = () => new Promise<never>(() => {})
    const result = await within(3_000, fetchWithDeadline(deaf, 'https://api.example/api/device/chat', {}, 150))
    expect(result.net).toBe('timeout')
  })

  it('hands the fetch a signal that is aborted at the deadline', async () => {
    let seen: AbortSignal | null | undefined
    const watching = (_url: string, init: RequestInit) => {
      seen = init.signal
      return new Promise<never>(() => {})
    }
    await fetchWithDeadline(watching, 'https://api.example/api/device/chat', {}, 100)
    expect(seen?.aborted).toBe(true)
  })
})

describe('apiTimeoutFor', () => {
  it('gives each kind of call its own deadline', () => {
    expect(apiTimeoutFor('/api/device/status')).toBe(API_TIMEOUT_DEFAULT_MS)
    expect(apiTimeoutFor('/api/device/chat')).toBe(API_TIMEOUT_CHAT_MS)
    expect(apiTimeoutFor('/api/device/ping')).toBe(API_TIMEOUT_PROBE_MS)
    expect(apiTimeoutFor('/api/device/vision')).toBe(API_TIMEOUT_HEAVY_MS)
    expect(apiTimeoutFor('/api/device/files/abc')).toBe(API_TIMEOUT_HEAVY_MS)
    expect(apiTimeoutFor('/api/device/greeting?lang=en-US')).toBe(API_TIMEOUT_DEFAULT_MS)
    // A lookalike path is not the heavy route.
    expect(apiTimeoutFor('/api/device/visionary')).toBe(API_TIMEOUT_DEFAULT_MS)
  })

  it('lets a caller shorten the wait but never remove it', () => {
    expect(apiTimeoutFor('/api/device/chat', 8_000)).toBe(8_000)
    expect(apiTimeoutFor('/api/device/chat', 1)).toBe(API_TIMEOUT_MIN_MS)
    expect(apiTimeoutFor('/api/device/chat', 10 * 60_000)).toBe(API_TIMEOUT_MAX_MS)
    for (const nonsense of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '30000', null, undefined, {}]) {
      const ms = apiTimeoutFor('/api/device/chat', nonsense)
      expect(ms).toBe(API_TIMEOUT_CHAT_MS)
    }
    expect(apiTimeoutFor(undefined)).toBe(API_TIMEOUT_DEFAULT_MS)
  })
})

describe('netOutcomeOf', () => {
  it('reads the outcome main reported, and infers one from an older main', () => {
    expect(netOutcomeOf({ status: 0, net: 'timeout' })).toBe('timeout')
    expect(netOutcomeOf({ status: 401, net: 'none' })).toBe('none')
    expect(netOutcomeOf({ status: 0 })).toBe('unreachable')
    expect(netOutcomeOf({ status: 500 })).toBe('reached')
    expect(netOutcomeOf({ status: 200, net: 'something else' })).toBe('reached')
    expect(netOutcomeOf(null)).toBe('reached')
  })
})

/**
 * The same thing through the real path a voice turn takes: the preload bridge,
 * the `senti:api` handler in main, and Node's own fetch.
 */
describe('senti:api in the main process', () => {
  type Handler = (event: unknown, ...args: unknown[]) => unknown
  const handlers = new Map<string, Handler>()
  let bridge: Window['senti']
  let dir: string

  beforeEach(async () => {
    await listen()
    dir = mkdtempSync(join(tmpdir(), 'senti-transport-'))
    vi.stubEnv('VITE_SENTI_API_URL', origin)
    vi.resetModules()
    handlers.clear()
    vi.doMock('electron', () => ({
      default: {
        app: { getPath: () => dir, requestSingleInstanceLock: () => true, on: vi.fn(), whenReady: () => new Promise(() => {}) },
        ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn), on: vi.fn() },
      },
      ipcRenderer: {
        invoke: (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!({}, ...args)),
        sendSync: vi.fn(),
      },
      contextBridge: { exposeInMainWorld: (_: string, exposed: Window['senti']) => { bridge = exposed } },
    }))
    await import('../main')
    await import('../preload')
  })

  afterEach(async () => {
    vi.doUnmock('electron')
    vi.unstubAllEnvs()
    await close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers "timed out" instead of waiting on a server that has gone quiet', async () => {
    behaviour = stalled
    const started = Date.now()
    const res = await within(5_000, bridge.api({ path: '/api/device/chat', method: 'POST', body: { messages: [] }, auth: false, timeoutMs: 1_000 }))
    expect(res).toEqual({ ok: false, status: 0, data: { error: TIMEOUT_MESSAGE, reason: 'timeout' }, net: 'timeout' })
    expect(Date.now() - started).toBeLessThan(4_000)
  })

  it('clamps a caller that asks for no deadline at all', async () => {
    behaviour = stalled
    const res = await within(5_000, bridge.api({ path: '/api/device/ping', auth: false, timeoutMs: 0.001 }))
    expect(res.net).toBe('timeout')
  })

  it('marks a reached server, and a request it refused to send, differently', async () => {
    behaviour = json(200, { ok: true })
    expect(await bridge.api({ path: '/api/device/ping', auth: false })).toEqual({ ok: true, status: 200, data: { ok: true }, net: 'reached' })
    // Unlinked: nothing was sent, so this says nothing about the network.
    expect(await bridge.api({ path: '/api/device/status' })).toMatchObject({ status: 401, net: 'none' })
    expect(await bridge.api({ path: '/somewhere/else', auth: false })).toMatchObject({ status: 400, net: 'none' })
  })

  it('reports a server that is not there as unreachable', async () => {
    await close()
    const res = await within(8_000, bridge.api({ path: '/api/device/ping', auth: false }))
    expect(res).toEqual({ ok: false, status: 0, data: { error: UNREACHABLE_MESSAGE, reason: 'unreachable' }, net: 'unreachable' })
    await listen() // afterEach closes it again
  })
})
