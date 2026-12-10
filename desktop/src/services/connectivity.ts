import { create } from 'zustand'
import {
  API_TIMEOUT_PROBE_MS,
  PING_PATH,
  netOutcomeOf,
  type ConnectivityCause,
  type ConnectivityMode,
  type NetOutcome,
} from '../../../shared/connectivityTypes'

/**
 * connectivity — whether Sentinel can reach its brain right now, kept honest.
 *
 * Three states, and the user can always see which one they are in:
 *
 *   online    everything works.
 *   offline   the server cannot be reached at all — no network, or no route to
 *             it. Nothing that needs the network is attempted; everything that
 *             doesn't (the time, the battery, reminders, timers, apps, volume)
 *             carries on exactly as before.
 *   degraded  the server answers, but the model behind it does not. Remote
 *             features still work; questions for the model don't.
 *
 * Nothing here is polled for its own sake. The evidence is the outcome of the
 * calls Sentinel already makes (see services/api.ts), plus the browser's
 * online/offline events. Only while the server is believed unreachable does a
 * small "are you there?" request go out, backing off to twice a minute — that
 * is what brings Sentinel back on its own when the connection returns, with no
 * restart and nothing for the user to click.
 *
 * One failed call is not an outage. A single failure is confirmed by that
 * probe before the user is told anything, so a dropped packet doesn't flash
 * "offline" on the screen.
 */

export interface ConnectivityState {
  mode: ConnectivityMode
  /** Why it is not online; null when it is. */
  cause: ConnectivityCause | null
  /** When the current mode began (ms since epoch). */
  since: number
  /** A reachability check is in flight. */
  checking: boolean
}

export const useConnectivityStore = create<ConnectivityState>(() => ({
  mode: 'online',
  cause: null,
  since: Date.now(),
  checking: false,
}))

/** While offline, look again this soon first… */
const PROBE_FIRST_MS = 3_000
/** …and never less often than this. */
const PROBE_MAX_MS = 30_000
/** A look taken while the user is waiting on an answer has to be quick. */
const QUICK_PROBE_MS = 2_500
/** Main enforces the deadline; this covers an IPC bridge that never answers at all. */
const IPC_GRACE_MS = 1_500
/**
 * How long one failed model call counts against the model. The server cannot be
 * asked "is the model back?" without spending a model call, so after this the
 * next real question is allowed to find out — and says so again if it isn't.
 */
const BRAIN_RETRY_MS = 60_000
/** Within this long of saying the full line, the next reminder is the short one. */
const REPEAT_WINDOW_MS = 5 * 60_000

type LinkCause = Exclude<ConnectivityCause, 'service'>

let linkUp = true
let linkCause: LinkCause | null = null
let brainDown: { cause: 'service' | 'timeout' } | null = null
let brainTimer: ReturnType<typeof setTimeout> | null = null
let probeTimer: ReturnType<typeof setTimeout> | null = null
let probeDelay = PROBE_FIRST_MS
let inFlight: Promise<boolean> | null = null
let started = false
let announced: { mode: ConnectivityMode; at: number } | null = null

/** True only when the browser itself reports no network; `onLine: true` proves nothing. */
function browserOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false
  } catch {
    return false
  }
}

function publish(): void {
  const mode: ConnectivityMode = !linkUp ? 'offline' : brainDown ? 'degraded' : 'online'
  const cause: ConnectivityCause | null = !linkUp ? linkCause : brainDown ? brainDown.cause : null
  const current = useConnectivityStore.getState()
  if (current.mode === mode && current.cause === cause) return
  if (mode === 'online') announced = null
  useConnectivityStore.setState({ mode, cause, since: current.mode === mode ? current.since : Date.now() })
}

function clearProbeTimer(): void {
  if (probeTimer !== null) clearTimeout(probeTimer)
  probeTimer = null
}

function scheduleProbe(): void {
  if (!started || probeTimer !== null) return
  probeTimer = setTimeout(() => {
    probeTimer = null
    probeDelay = Math.min(PROBE_MAX_MS, probeDelay * 2)
    void probe()
  }, probeDelay)
}

function markUp(): void {
  clearProbeTimer()
  probeDelay = PROBE_FIRST_MS
  linkUp = true
  linkCause = null
  publish()
}

function markDown(cause: LinkCause): void {
  linkUp = false
  linkCause = cause
  publish()
  scheduleProbe()
}

function failureCause(outcome: 'unreachable' | 'timeout'): LinkCause {
  return browserOffline() ? 'no-network' : outcome
}

/**
 * Evidence from an ordinary backend call. Called by services/api.ts for every
 * request, so recovery needs nothing more than the next heartbeat succeeding.
 */
export function noteNetwork(outcome: NetOutcome): void {
  if (outcome === 'none') return
  if (outcome === 'reached') return markUp()
  // Already known to be down, or the OS agrees there is no network: no need to ask twice.
  // (Unstarted — a unit test — there is no watcher to do the asking.)
  if (!linkUp || !started || browserOffline()) return markDown(failureCause(outcome))
  // Otherwise take one more look before calling it an outage.
  void probe()
}

/**
 * Evidence about the model behind the server: it answered, or the server was
 * reachable and it did not. Only ever cleared by a real answer or by time.
 */
export function noteBrain(ok: boolean, cause: 'service' | 'timeout' = 'service'): void {
  if (brainTimer !== null) clearTimeout(brainTimer)
  brainTimer = null
  if (ok) {
    brainDown = null
  } else {
    brainDown = { cause }
    brainTimer = setTimeout(() => {
      brainTimer = null
      brainDown = null
      publish()
    }, BRAIN_RETRY_MS)
  }
  publish()
}

type Bridge = (req: { path: string; method: string; auth: boolean; timeoutMs: number }) => Promise<unknown>

function pingBridge(): Bridge | null {
  try {
    const bridge = typeof window !== 'undefined' ? window.senti?.api : undefined
    return typeof bridge === 'function' ? (bridge as unknown as Bridge) : null
  } catch {
    return null
  }
}

/**
 * Ask the server the cheapest possible question. Any HTTP answer at all — a
 * 404 from an older server included — means it is reachable. Resolves to
 * whether it is; concurrent callers share one request.
 */
export function probe(timeoutMs: number = API_TIMEOUT_PROBE_MS): Promise<boolean> {
  if (inFlight) return inFlight
  const bridge = pingBridge()
  // No bridge (a browser preview, a unit test): there is nothing to ask, so
  // the browser's own word about the network is all there is to go on.
  if (!bridge) {
    if (!linkUp && linkCause === 'no-network' && !browserOffline()) markUp()
    return Promise.resolve(linkUp)
  }

  useConnectivityStore.setState({ checking: true })
  const run = (async (): Promise<boolean> => {
    let outcome: NetOutcome
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const res = await Promise.race([
        bridge({ path: PING_PATH, method: 'GET', auth: false, timeoutMs }),
        new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), timeoutMs + IPC_GRACE_MS) }),
      ])
      outcome = res === 'late' ? 'timeout' : netOutcomeOf(res as { status?: unknown; net?: unknown })
    } catch {
      // The bridge itself failed. That is not evidence about the network.
      outcome = 'none'
    } finally {
      clearTimeout(timer)
    }
    if (outcome === 'reached') markUp()
    else if (outcome !== 'none') markDown(failureCause(outcome))
    return linkUp
  })()
  inFlight = run
  void run.finally(() => {
    if (inFlight === run) inFlight = null
    useConnectivityStore.setState({ checking: false })
  })
  return run
}

/** Look again right now — the "Retry" button, and the moment the OS says the network is back. */
export function recheckConnectivity(): Promise<boolean> {
  clearProbeTimer()
  probeDelay = PROBE_FIRST_MS
  return probe()
}

/**
 * For a turn that needs the network while Sentinel believes it is offline:
 * is it STILL offline? Takes one quick look first, so the first question after
 * the connection returns is answered rather than refused on stale news.
 */
export async function stillOffline(): Promise<boolean> {
  if (linkUp) return false
  if (browserOffline()) return true
  return !(await probe(QUICK_PROBE_MS))
}

/**
 * After a call that failed on the wire: is the server reachable at all?
 * Decides between "offline" and "the server is there but didn't answer this".
 */
export async function serverReachable(): Promise<boolean> {
  if (browserOffline()) return false
  return probe(QUICK_PROBE_MS)
}

export function connectivityMode(): ConnectivityMode {
  return useConnectivityStore.getState().mode
}

/** Everything a turn could need is available. */
export function fullyOnline(): boolean {
  return connectivityMode() === 'online'
}

const STILL_WORKS = 'The time, reminders, timers and things on this PC still work.'

/**
 * What Sentinel says when a question needs the network and there isn't one.
 * Said in full once per outage; after that a short reminder, because hearing
 * the same sentence three times in a row is its own kind of broken.
 */
export function unavailableLine(now = Date.now()): string {
  return unavailableNotice(now).text
}

/** The same line, with the reason it is being said. */
export function unavailableNotice(now = Date.now()): { text: string; cause: ConnectivityCause } {
  const { mode, cause } = useConnectivityStore.getState()
  const repeat = announced !== null && announced.mode === mode && now - announced.at < REPEAT_WINDOW_MS
  announced = { mode, at: now }

  if (mode !== 'offline') {
    return {
      cause: cause ?? 'service',
      text: repeat
        ? "My brain still isn't responding. Give it a minute."
        : `My brain isn't responding right now, so I can't answer that. ${STILL_WORKS}`,
    }
  }
  if (cause === 'no-network') {
    return {
      cause,
      text: repeat
        ? "I'm still offline, so I can't answer that one."
        : `I'm offline right now, so I can't answer that. ${STILL_WORKS}`,
    }
  }
  return {
    cause: cause ?? 'unreachable',
    text: repeat
      ? "I still can't reach my servers, so I can't answer that one."
      : `I can't reach my servers right now, so I can't answer that. ${STILL_WORKS}`,
  }
}

export interface ConnectivitySummary {
  /** One word for a badge. */
  label: 'Online' | 'Limited' | 'Offline'
  /** One sentence for a panel or a tooltip. */
  detail: string
}

/** The same state, in the words shown on screen. */
export function describeConnectivity(mode: ConnectivityMode, cause: ConnectivityCause | null): ConnectivitySummary {
  if (mode === 'online') return { label: 'Online', detail: 'Connected to the Sentinel server.' }
  if (mode === 'degraded') {
    return {
      label: 'Limited',
      detail:
        "The assistant service isn't responding, so questions can't be answered right now. Local commands still work, and Sentinel will try again on its own.",
    }
  }
  return {
    label: 'Offline',
    detail:
      (cause === 'no-network' ? 'No internet connection. ' : "Can't reach the Sentinel server. ") +
      'Local commands still work — the time, date, battery, volume, reminders, timers and actions on this PC — and Sentinel reconnects on its own.',
  }
}

/**
 * Start watching. Safe to call more than once; returns the stop function.
 * Without this (in unit tests) state still follows the evidence it is given,
 * but nothing is scheduled.
 */
export function startConnectivity(): () => void {
  if (started) return stopConnectivity
  started = true
  try {
    window.addEventListener?.('online', onBrowserOnline)
    window.addEventListener?.('offline', onBrowserOffline)
  } catch {
    // no window events (tests) — the API evidence still applies
  }
  // Know where things stand before the first question, linked or not.
  if (browserOffline()) markDown('no-network')
  else void probe()
  return stopConnectivity
}

export function stopConnectivity(): void {
  started = false
  clearProbeTimer()
  try {
    window.removeEventListener?.('online', onBrowserOnline)
    window.removeEventListener?.('offline', onBrowserOffline)
  } catch {
    // nothing was attached
  }
}

/** The adapter is back. DNS may not be yet, so this only starts the looking. */
function onBrowserOnline(): void {
  void recheckConnectivity()
}

function onBrowserOffline(): void {
  markDown('no-network')
}

/** Tests only: back to a clean, online, unstarted state. */
export function resetConnectivityForTests(): void {
  stopConnectivity()
  if (brainTimer !== null) clearTimeout(brainTimer)
  brainTimer = null
  linkUp = true
  linkCause = null
  brainDown = null
  probeDelay = PROBE_FIRST_MS
  inFlight = null
  announced = null
  useConnectivityStore.setState({ mode: 'online', cause: null, since: Date.now(), checking: false })
}
