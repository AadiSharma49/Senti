/**
 * Connectivity, shared by the Electron main process (which makes every backend
 * call) and the renderer (which decides what to say and show about it).
 *
 * The one rule both sides hold to: a backend call ALWAYS comes back, with one
 * of the outcomes below, inside a known number of seconds. Before this, a
 * request to a server that accepted the connection and then went quiet — a
 * stalled model backend, a captive portal, Wi-Fi with no internet behind it —
 * had no deadline at all and left the assistant "working" for minutes.
 */

/**
 * What happened on the wire for one backend call.
 *
 *  - `reached`      the server answered with an HTTP response (any status).
 *  - `unreachable`  the request failed before a response: no network, DNS,
 *                   refused, reset, TLS.
 *  - `timeout`      nothing came back before the deadline.
 *  - `none`         no request was sent (blocked, unlinked, paused) — this says
 *                   nothing about the network either way.
 */
export type NetOutcome = 'reached' | 'unreachable' | 'timeout' | 'none'

/** What the user sees: everything works, the model is out, or nothing remote is. */
export type ConnectivityMode = 'online' | 'degraded' | 'offline'

/**
 * Why Sentinel is not fully online.
 *
 *  - `no-network`   this PC reports no network connection at all.
 *  - `unreachable`  there may be a network, but Sentinel's server is not on it.
 *  - `timeout`      the server stopped answering in time.
 *  - `service`      the server is up; the model behind it is not.
 */
export type ConnectivityCause = 'no-network' | 'unreachable' | 'timeout' | 'service'

/** Ordinary device calls: status, commands, clipboard, policy. */
export const API_TIMEOUT_DEFAULT_MS = 15_000
/** A spoken question. Longer than this and the answer is no longer a reply. */
export const API_TIMEOUT_CHAT_MS = 25_000
/** Calls that carry or wait on something large: a screenshot, a file. */
export const API_TIMEOUT_HEAVY_MS = 30_000
/** "Is the server there?" — asked often while offline, so it must fail fast. */
export const API_TIMEOUT_PROBE_MS = 4_000
export const API_TIMEOUT_MIN_MS = 1_000
export const API_TIMEOUT_MAX_MS = 60_000

/** The cheapest thing the server can be asked. Any HTTP answer at all counts as reachable. */
export const PING_PATH = '/api/device/ping'

const HEAVY_PATHS = ['/api/device/vision', '/api/device/files', '/api/device/screen', '/api/device/peers/screen']

/**
 * How long a call to `path` may take. A caller may ask for less (or a little
 * more) time; the answer is always clamped, so no caller — and no compromised
 * renderer — can ask for a request that never ends.
 */
export function apiTimeoutFor(path: unknown, requested?: unknown): number {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(API_TIMEOUT_MAX_MS, Math.max(API_TIMEOUT_MIN_MS, Math.round(requested)))
  }
  const route = typeof path === 'string' ? path.split('?')[0] : ''
  if (route === '/api/device/chat') return API_TIMEOUT_CHAT_MS
  if (route === PING_PATH) return API_TIMEOUT_PROBE_MS
  if (HEAVY_PATHS.some((heavy) => route === heavy || route.startsWith(`${heavy}/`))) return API_TIMEOUT_HEAVY_MS
  return API_TIMEOUT_DEFAULT_MS
}

/** Read an outcome off a response, tolerating a main process that predates the field. */
export function netOutcomeOf(res: { status?: unknown; net?: unknown } | null | undefined): NetOutcome {
  const net = res?.net
  if (net === 'reached' || net === 'unreachable' || net === 'timeout' || net === 'none') return net
  return res?.status === 0 ? 'unreachable' : 'reached'
}
