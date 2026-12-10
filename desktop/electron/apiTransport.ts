import type { NetOutcome } from '../../shared/connectivityTypes'

/**
 * One backend request with a hard deadline.
 *
 * `fetch` has no timeout of its own. Node's only limits are a 10 s connect
 * timeout and a five-minute wait for response headers, so a server that
 * accepted the connection and then said nothing kept a voice turn "working"
 * for five minutes — during which Sentinel answered nothing else. Every call
 * now resolves, with a plain outcome, by `timeoutMs` at the latest:
 *
 *   reached      an HTTP response arrived (whatever its status)
 *   unreachable  the request failed outright: no network, DNS, refused, TLS
 *   timeout      the deadline passed, whether waiting for headers or the body
 *
 * It never rejects, and it never returns the underlying error text: that is
 * `getaddrinfo ENOTFOUND …` or `fetch failed`, which is no use to anyone
 * reading it off a settings panel.
 */
export interface TransportResult {
  ok: boolean
  status: number
  data: unknown
  net: NetOutcome
}

export const UNREACHABLE_MESSAGE = "Can't reach the Sentinel server. Check your internet connection."
export const TIMEOUT_MESSAGE = 'The Sentinel server took too long to answer.'

type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>

export async function fetchWithDeadline(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<TransportResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // The abort tears down the socket; the race is what guarantees an answer
  // even if a response body (or a fetch that ignores its signal) keeps going.
  const deadline = new Promise<TransportResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, status: 0, data: { error: TIMEOUT_MESSAGE, reason: 'timeout' }, net: 'timeout' })
      controller.abort()
    }, timeoutMs)
  })

  const request = (async (): Promise<TransportResult> => {
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal })
      const data = await res.json().catch(() => null)
      return { ok: res.ok, status: res.status, data, net: 'reached' }
    } catch {
      return { ok: false, status: 0, data: { error: UNREACHABLE_MESSAGE, reason: 'unreachable' }, net: 'unreachable' }
    }
  })()

  try {
    return await Promise.race([request, deadline])
  } finally {
    clearTimeout(timer)
  }
}
