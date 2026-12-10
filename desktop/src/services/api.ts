import { apiBase } from '../config'
import { apiTimeoutFor, netOutcomeOf } from '../../../shared/connectivityTypes'
import type { ApiResponse } from '../vite-env'
import { noteNetwork } from './connectivity'

/**
 * The renderer's only route to the backend.
 *
 * It does NOT fetch. It asks the Electron main process to make the call, which
 * matters for two reasons:
 *
 *  1. The device token lives in main (OS-encrypted) and is attached there — so
 *     renderer code, DevTools, and any XSS can never read the credential.
 *  2. Main is Node, not a browser, so requests carry no Origin header and are
 *     not CORS requests. That lets the server reject browsers outright instead
 *     of advertising `Access-Control-Allow-Origin: *` to the whole web.
 *
 * It also never leaves a caller waiting. Main puts a deadline on the request
 * itself; this adds a slightly longer one on the bridge, so that even a main
 * process that never answers resolves here as a plain timeout (`status: 0`,
 * `net: 'timeout'`) rather than a promise that stays pending forever. Every
 * outcome is passed to the connectivity monitor, which is how Sentinel knows
 * it is offline — and how it notices, from the next ordinary call, that it is
 * back.
 */

/** Main's own deadline fires first; this only catches a bridge that has gone silent. */
const IPC_GRACE_MS = 2_000

const TIMED_OUT = Symbol('timed out')

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; auth?: boolean; proactive?: boolean; timeoutMs?: number } = {}
): Promise<ApiResponse<T>> {
  const bridge = window.senti
  if (!bridge?.api) {
    return { ok: false, status: 0, data: { error: 'Senti bridge unavailable' } as T, net: 'none' }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), apiTimeoutFor(path, opts.timeoutMs) + IPC_GRACE_MS)
  })
  let res: ApiResponse<T> | typeof TIMED_OUT
  try {
    res = await Promise.race([
      bridge.api<T>({
        baseUrl: apiBase(),
        path,
        method: opts.method || 'GET',
        body: opts.body,
        auth: opts.auth,
        ...(opts.proactive ? { proactive: true } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      }),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
  }

  if (res === TIMED_OUT) {
    noteNetwork('timeout')
    return {
      ok: false,
      status: 0,
      data: { error: 'The Sentinel server took too long to answer.', reason: 'timeout' } as T,
      net: 'timeout',
    }
  }
  noteNetwork(netOutcomeOf(res))
  return res
}

/** Is this device linked to an account? (The token itself is never readable.) */
export async function isLinked(): Promise<boolean> {
  try {
    return await window.senti.tokenPresent()
  } catch {
    return false
  }
}

/** Save the pairing token. Returns false if the OS keystore refused. */
export async function saveToken(token: string): Promise<boolean> {
  try {
    return await window.senti.tokenSet(token)
  } catch {
    return false
  }
}

export async function clearToken(): Promise<void> {
  try {
    await window.senti.tokenClear()
  } catch {
    // ignore
  }
}
