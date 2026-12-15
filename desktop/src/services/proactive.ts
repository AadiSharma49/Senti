import { askSenti, type ChatTurn } from './assistantService'
import { collectDailyBriefing } from './dailyBriefing'
import { getSystemSnapshot, describeSystem } from './systemInfo'
import { say, deviceLang, isManualSpeechActive } from './greetingService'
import { useWakeStore, type WakeState } from '../state/wakeStore'
import { proactivePolicyAllows, localDateKey, localWallTime, useSettingsStore, type SettingsState } from '../state/settingsStore'
import { useProactiveLogStore } from '../state/proactiveLogStore'
import { useUiStore } from '../state/uiStore'
import { reflect } from './reflection'
import { noteVisit, noteDwell, looksStuck, type Attention } from './stuckSignal'
import { isWallTime } from '../../../shared/proactiveTypes'

/**
 * Senti speaking first.
 *
 * Everything so far has been you talking and Senti answering. This is the
 * other half: it notices what you're doing — the game you launched, the video
 * you're watching, the file you've had open for three hours — and occasionally
 * says something unprompted, the way a friend in the room would.
 *
 * The entire design problem here is NOT being annoying. An assistant that
 * pipes up every few minutes gets muted on day one, so restraint is built in
 * at four levels:
 *
 *   - a long cooldown between anything it says unprompted,
 *   - it only speaks when something actually CHANGED, or you've been at one
 *     thing long enough to be worth a word,
 *   - never while you're mid-conversation with it, and
 *   - never twice about the same thing.
 *
 * What it knows is the foreground window's TITLE — which is how it can say
 * "still on that video?" without reading your screen. Screen content is never
 * captured or sent; the title is what Windows already shows in the taskbar.
 */
const CHECK_MS = 30_000
/** Never speak unprompted more often than this. */
const COOLDOWN_MS = 12 * 60_000
/** How long on one thing before it's worth remarking on. */
const DWELL_MS = 25 * 60_000
/** Nothing at all for this long after startup — let the user settle in. */
const WARMUP_MS = 3 * 60_000
/** Short retry when a due daily briefing waits for manual audio or a busy tick. */
const BRIEFING_RETRY_MS = 2_000


interface Focus {
  title: string
  process: string
  since: number
}

// Busy and dwell history belong to one uninterrupted period of observation.
// An old request can finish after a restart, but can only unlock its own generation.
interface Generation {
  controller: AbortController
  lastTickAt: number
  busy: boolean
  current: Focus | null
  attention: Map<string, Attention>
}

let generation: Generation | null = null
let unsubscribe: (() => void) | null = null
let wakeUnsubscribe: (() => void) | null = null
let uiUnsubscribe: (() => void) | null = null
let timer: number | null = null
let minuteTimer: number | null = null
let briefingTimer: number | null = null
let briefingAbort: (() => void) | null = null
let briefingBusy = false
let briefingCommitted = false
let reflecting = false // even across generations: wait for detached work to settle
let startedAt = 0
let lastSpokeAt = -Infinity
const mentioned = new Set<string>()

/** Opted in, outside quiet hours and not in focus mode — the same rule every automatic action asks. */
function policyAllows(state: SettingsState = useSettingsStore.getState()): boolean {
  return proactivePolicyAllows(state)
}

function briefingEnabled({ dailyBriefing } = useSettingsStore.getState()): boolean {
  return dailyBriefing.enabled === true && isWallTime(dailyBriefing.time)
}

function briefingPermittedNow(state: SettingsState = useSettingsStore.getState(), now = new Date()): boolean {
  if (!policyAllows(state) || !briefingEnabled(state)) return false
  if (state.dailyBriefing.skippedDate === localDateKey(now)) return false
  if (!briefingCommitted && localWallTime(now) < state.dailyBriefing.time) return false
  return true
}

function conversationIdle(): boolean {
  const wake = useWakeStore.getState()
  return !wake.talking && (wake.state === 'listening' || wake.state === 'off')
}

function clearBriefingTimer(): void {
  if (briefingTimer !== null) {
    window.clearTimeout(briefingTimer)
    briefingTimer = null
  }
}

function invalidate(): void {
  const old = generation
  generation = null
  old?.controller.abort()
  briefingAbort?.()
}

// After sleep, both ends of a quiet period may have passed without any timer
// firing. Allow one tick of jitter, but don't infer continuous observation
// across a longer gap (or a clock rewind).
function missedTicks(gen: Generation, now: number): boolean {
  const gap = now - gen.lastTickAt
  return gap < 0 || gap > 2 * CHECK_MS
}

function syncPolicy(now = Date.now()): Generation | null {
  if (generation && missedTicks(generation, now)) invalidate()
  if (!unsubscribe || !policyAllows()) invalidate()
  else generation ??= { controller: new AbortController(), lastTickAt: now, busy: false, current: null, attention: new Map() }
  return generation
}

function live(gen: Generation): boolean {
  if (gen !== generation) return false
  if (!missedTicks(gen, Date.now()) && policyAllows()) return true
  invalidate()
  return false
}

/** Borrow the running service's permission; never start or revive it for an effect. */
export async function withProactivePermission(
  effect: (signal: AbortSignal, allowed: () => boolean) => Promise<void>,
): Promise<void> {
  const gen = generation
  if (!gen) return
  const allowed = () => live(gen)
  if (allowed()) await effect(gen.controller.signal, allowed)
}

// A 30-second observation tick need not coincide with the quiet-hours boundary.
// Check the local clock on the minute too, including during long-running speech.
function watchPolicy(): void {
  if (minuteTimer !== null) window.clearTimeout(minuteTimer)
  const state = useSettingsStore.getState()
  const { permissions, quietHours } = state
  minuteTimer = unsubscribe && permissions.proactive && quietHours.enabled
    ? window.setTimeout(watchPolicy, 60_000 - Date.now() % 60_000) : null
  syncPolicy()
  if (briefingAbort && !briefingPermittedNow(state)) briefingAbort()
  scheduleBriefing()
}

/** Windows that are noise, not activity. */
function isBoring(f: { title: string; process: string }): boolean {
  const p = f.process.toLowerCase()
  const t = f.title.trim().toLowerCase()
  if (!t) return true
  if (p === 'senti' || p === 'electron') return true // talking about itself
  return ['explorer', 'shellexperiencehost', 'searchhost', 'applicationframehost', 'textinputhost'].includes(p)
}

/** A stable key for "the same thing", so we don't repeat ourselves. */
function keyOf(f: Focus): string {
  return `${f.process}::${f.title}`.toLowerCase()
}


async function tick(): Promise<void> {
  const tickAt = Date.now()
  const gen = syncPolicy(tickAt)
  if (!gen) return
  gen.lastTickAt = tickAt // healthy heartbeats continue even during a slow request
  if (!briefingBusy && briefingDueAndReady(tickAt)) {
    void runDailyBriefing()
    return
  }
  if (gen.busy || briefingBusy || tickAt - startedAt < WARMUP_MS) return
  const allowed = () => live(gen)
  gen.busy = true
  try {
    if (!reflecting && allowed()) {
      reflecting = true
      void reflect(false, allowed).catch(() => {}).finally(() => { reflecting = false })
    }

    if (!allowed()) return
    const win = await window.senti?.activeWindow?.(true)
    if (!allowed() || !win || isBoring(win)) return
    const now = Date.now()
    const attention = gen.attention
    let focus = gen.current
    if (focus && focus.title === win.title && focus.process === win.process) {
      if (!allowed()) return
      await window.senti?.activityRecord?.(win.process, win.title, CHECK_MS / 60_000)
      if (!allowed()) return
      noteDwell(attention, keyOf(focus), CHECK_MS, now)
    } else {
      focus = { title: win.title, process: win.process, since: now }
      gen.current = focus
      noteVisit(attention, keyOf(focus), now)
    }

    const key = keyOf(focus)
    if (mentioned.has(key) || now - lastSpokeAt < COOLDOWN_MS) return
    const dwell = now - focus.since
    const stuck = looksStuck(attention, key, dwell, now)
    if (!stuck && dwell >= CHECK_MS * 2 && dwell <= DWELL_MS) return
    if (allowed()) await speakAbout(gen, focus, dwell, stuck)
  } catch {
    // Never let an unprompted remark break anything.
  } finally {
    gen.busy = false
  }
}

function promptFor(focus: Focus, minutes: number, stuck: boolean): string {
  // When it looks like you're stuck, offer something concrete. Phrased as a
  // question because the evidence is circumstantial — a long stretch on one
  // window is a decent guess, never a fact, and an assistant that ANNOUNCES
  // you're stuck when you're just concentrating is worse than a quiet one.
  return stuck
    ? `[This is you speaking FIRST — the user didn't ask you anything. They've been on ` +
      `"${focus.title}" (${focus.process}) for a long stretch, or keep coming back to it. They might ` +
      `be stuck. Say ONE short line offering to help with THAT specific thing — you can search the ` +
      `web for a guide, a walkthrough, or an answer if they want. Ask; don't assume they're stuck, ` +
      `and don't be smug about it. One sentence, like a friend leaning over.]`
    : `[This is you speaking FIRST — the user didn't ask you anything. They're currently in ` +
      `"${focus.title}" (${focus.process})${minutes >= 5 ? `, for about ${minutes} minutes` : ', just switched to it'}. ` +
      `Say ONE short, natural line to them about it — a comment, a bit of banter, or a genuinely useful ` +
      `nudge if something's worth flagging. Talk like a friend in the room. Keep it to one sentence, ` +
      `and don't ask what they need — just say the thing.]`
}

async function speakAbout(gen: Generation, focus: Focus, dwellMs: number, stuck: boolean): Promise<void> {
  const wake = useWakeStore.getState()
  if (wake.talking || wake.hidden || (wake.state !== 'listening' && wake.state !== 'off')) return
  const previous = { state: wake.state, detail: wake.detail }
  let expected: { state: WakeState; detail: string } = previous
  const speech = new AbortController()
  let hudRequested = false
  let hideTimer: number | null = null

  const ownsState = () => {
    const { state, detail, talking, hidden } = useWakeStore.getState()
    return !talking && !hidden && state === expected.state && detail === expected.detail
  }
  const canOffer = () => live(gen) && !isManualSpeechActive()
  const allowed = () => canOffer() && !speech.signal.aborted && ownsState() && !useUiStore.getState().settingsOpen

  // Drop ownership on the first user turn, even if they return to idle before
  // our await resolves. Abort only our playback, never a subsequent user's.
  const unwatch = useWakeStore.subscribe(() => { if (!ownsState()) close() })
  gen.controller.signal.addEventListener('abort', close, { once: true })
  function close(): void {
    if (speech.signal.aborted) return
    unwatch()
    gen.controller.signal.removeEventListener('abort', close)
    if (hideTimer !== null) window.clearTimeout(hideTimer)
    speech.abort()
    // On cancellation the policy is *not* allowed. Undo only our own changes.
    if (!ownsState()) return
    try {
      if (hudRequested) void Promise.resolve(window.senti?.hudHide?.()).catch(() => {})
    } catch {
      // The bridge may already have gone away; still restore the wake state.
    }
    if (expected !== previous && ownsState()) useWakeStore.setState(previous)
  }

  try {
    if (!allowed()) return
    const lang = deviceLang()
    const snap = await getSystemSnapshot(allowed)
    if (!allowed()) return
    const minutes = Math.round(dwellMs / 60_000)
    const turns: ChatTurn[] = [{ role: 'user', content: promptFor(focus, minutes, stuck) }]
    const system = snap ? describeSystem(snap) : null
    if (!allowed()) return
    const reply = await askSenti(turns, lang, system, undefined, false, allowed)
    if (!allowed()) return
    const text = reply.text?.trim()
    if (!text || !allowed()) return

    // No action execution path: the only output here is the one-line suggestion.
    hudRequested = window.senti?.hudShowProactive?.() === true
    if (!hudRequested || !allowed()) return
    expected = { state: 'speaking', detail: text }
    useWakeStore.setState(expected)
    if (!allowed()) return

    if (mentioned.size >= 200) mentioned.clear()
    mentioned.add(keyOf(focus))
    lastSpokeAt = Date.now()
    const reason = stuck ? 'Time spent in or returning to the same window suggested you might be stuck.'
      : dwellMs > DWELL_MS ? `You spent about ${minutes} minutes in the same window.`
      : 'You switched to a new window.'
    useProactiveLogStore.getState().record(text, reason)

    if (!allowed()) return
    await say(reply, lang, speech.signal, allowed)
    if (!allowed()) return
    if (stuck && previous.state === 'listening') {
      useWakeStore.getState().engage(gen.controller.signal, canOffer)
      return
    }
    expected = previous
    useWakeStore.setState(previous)
    if (allowed()) hideTimer = window.setTimeout(close, 1200)
  } finally {
    // The brief HUD linger keeps its cancellation/ownership checks until hide.
    if (hideTimer === null) close()
  }
}

function briefingDueAndReady(nowMs = Date.now()): boolean {
  const state = useSettingsStore.getState()
  if (!policyAllows(state) || !briefingEnabled(state)) return false
  const now = new Date(nowMs)
  const today = localDateKey(now)
  const { dailyBriefing } = state
  if (
    dailyBriefing.lastRunDate === today ||
    dailyBriefing.lastDeliveredDate === today ||
    dailyBriefing.skippedDate === today
  ) {
    return false
  }
  if (localWallTime(now) < dailyBriefing.time) return false
  return !useUiStore.getState().settingsOpen && conversationIdle() && !generation?.busy && !isManualSpeechActive()
}

function scheduleBriefing(afterIncompleteAttempt = false): void {
  clearBriefingTimer()
  if (!unsubscribe || briefingBusy) return
  const state = useSettingsStore.getState()
  if (!policyAllows(state) || !briefingEnabled(state)) return

  const now = new Date()
  const today = localDateKey(now)
  const { dailyBriefing } = state
  const doneOrSkipped =
    dailyBriefing.lastRunDate === today ||
    dailyBriefing.lastDeliveredDate === today ||
    dailyBriefing.skippedDate === today
  const [hour, minute] = dailyBriefing.time.split(':').map(Number)

  if (!doneOrSkipped) {
    const targetToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
    const waitMs = targetToday.getTime() - now.getTime()
    if (waitMs > 0) {
      briefingTimer = window.setTimeout(() => void runDailyBriefing(), waitMs)
      return
    }
    if (useUiStore.getState().settingsOpen || !conversationIdle()) return
    if (afterIncompleteAttempt) {
      briefingTimer = window.setTimeout(() => void runDailyBriefing(), CHECK_MS)
      return
    }
    if (generation?.busy || isManualSpeechActive()) {
      briefingTimer = window.setTimeout(() => void runDailyBriefing(), BRIEFING_RETRY_MS)
      return
    }
    void runDailyBriefing()
    return
  }

  const targetTomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0, 0)
  const tomorrowMs = Math.max(1_000, targetTomorrow.getTime() - now.getTime())
  briefingTimer = window.setTimeout(() => void runDailyBriefing(), tomorrowMs)
}

async function runDailyBriefing(): Promise<void> {
  briefingTimer = null
  if (briefingBusy) return
  const startAt = Date.now()
  const synced = syncPolicy(startAt)
  if (!synced) return
  const gen: Generation = synced
  gen.lastTickAt = startAt

  const startDate = new Date(startAt)
  const state = useSettingsStore.getState()
  const today = localDateKey(startDate)
  if (
    !briefingPermittedNow(state, startDate) ||
    state.dailyBriefing.lastRunDate === today ||
    state.dailyBriefing.lastDeliveredDate === today
  ) {
    scheduleBriefing()
    return
  }

  if (useUiStore.getState().settingsOpen || !conversationIdle()) return
  if (gen.busy || isManualSpeechActive()) {
    scheduleBriefing()
    return
  }

  const wake = useWakeStore.getState()
  const previousHidden = Boolean(wake.hidden)
  const previous = { state: wake.state, detail: wake.detail }
  let expected: { state: WakeState; detail: string } = previous
  const speech = new AbortController()
  let hudRequested = false
  let hideTimer: number | null = null

  const ownsState = () => {
    const current = useWakeStore.getState()
    return (
      !current.talking &&
      Boolean(current.hidden) === previousHidden &&
      current.state === expected.state &&
      current.detail === expected.detail
    )
  }
  const canOffer = () => live(gen) && briefingPermittedNow() && !isManualSpeechActive()
  const allowed = () =>
    canOffer() && !speech.signal.aborted && ownsState() && !useUiStore.getState().settingsOpen

  const unwatch = useWakeStore.subscribe(() => {
    if (!ownsState()) close()
  })
  gen.controller.signal.addEventListener('abort', close, { once: true })

  function close(): void {
    if (briefingAbort === close) briefingAbort = null
    if (speech.signal.aborted) return
    unwatch()
    gen.controller.signal.removeEventListener('abort', close)
    if (hideTimer !== null) window.clearTimeout(hideTimer)
    speech.abort()
    if (!ownsState()) return
    try {
      if (hudRequested) void Promise.resolve(window.senti?.hudHide?.()).catch(() => {})
    } catch {
      // The bridge may already have gone away; still restore the wake state.
    }
    if (expected !== previous && ownsState()) useWakeStore.setState(previous)
  }

  briefingBusy = true
  briefingCommitted = false
  briefingAbort = close
  let evaluatedToday = false

  try {
    if (!allowed()) return
    const summary = await collectDailyBriefing(allowed, Date.now())
    if (!allowed()) return

    const runDay = localDateKey(new Date())
    if (!summary) {
      evaluatedToday = true
      useSettingsStore.getState().recordDailyBriefingRun(runDay, false)
      return
    }

    const bridge = globalThis.window?.senti
    if (!previousHidden && typeof bridge?.hudShowProactive === 'function') {
      hudRequested = bridge.hudShowProactive() === true
      if (!hudRequested || !allowed()) return
    }
    if (typeof bridge?.notifyProactive === 'function') {
      if (!bridge.notifyProactive('Daily briefing', summary.notification) || !allowed()) return
    }

    if (!previousHidden) {
      expected = { state: 'speaking', detail: summary.spoken }
      useWakeStore.setState(expected)
      if (!allowed()) return
    }

    briefingCommitted = true
    evaluatedToday = true
    lastSpokeAt = Date.now()
    useSettingsStore.getState().recordDailyBriefingRun(runDay, true)
    useProactiveLogStore.getState().record(summary.spoken, summary.reason)

    if (!allowed()) return
    await say({ text: summary.spoken, audio: null, localOnly: true }, deviceLang(), speech.signal, allowed)
    if (!allowed()) return

    if (expected !== previous) {
      expected = previous
      useWakeStore.setState(previous)
    }
    if (hudRequested && allowed()) hideTimer = window.setTimeout(close, 1200)
  } catch {
    // Never let an unprompted briefing break anything.
  } finally {
    briefingBusy = false
    briefingCommitted = false
    if (hideTimer === null) close()
    scheduleBriefing(!evaluatedToday)
  }
}

export function startProactive(): void {
  if (unsubscribe) return
  startedAt = Date.now()
  lastSpokeAt = -Infinity
  mentioned.clear()
  unsubscribe = useSettingsStore.subscribe((_next, previous) => {
    // A suspended renderer's boundary timer may be overdue when the user edits
    // the schedule. Never let that edit revive a generation that was blocked.
    if (generation && !policyAllows(previous)) invalidate()
    if (briefingAbort && !briefingPermittedNow(previous)) briefingAbort()
    watchPolicy()
  })
  wakeUnsubscribe = useWakeStore.subscribe(() => {
    if (!briefingBusy && briefingEnabled() && conversationIdle()) scheduleBriefing()
  })
  uiUnsubscribe = useUiStore.subscribe(() => {
    if (useUiStore.getState().settingsOpen) briefingAbort?.()
    else if (!briefingBusy && briefingEnabled()) scheduleBriefing()
  })
  timer = window.setInterval(() => void tick(), CHECK_MS)
  watchPolicy()
}

export function stopProactive(): void {
  unsubscribe?.()
  wakeUnsubscribe?.()
  uiUnsubscribe?.()
  unsubscribe = wakeUnsubscribe = uiUnsubscribe = null
  if (timer !== null) window.clearInterval(timer)
  if (minuteTimer !== null) window.clearTimeout(minuteTimer)
  clearBriefingTimer()
  timer = minuteTimer = null
  invalidate()
}
