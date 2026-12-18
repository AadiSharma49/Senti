import { reminderAlert, type DueReminder } from '../../../shared/reminderTypes'
import { deviceLang, isManualSpeechActive, say } from './greetingService'
import { proactivePolicyAllows, useSettingsStore } from '../state/settingsStore'
import { useWakeStore, type WakeState } from '../state/wakeStore'

/**
 * The spoken half of a reminder.
 *
 * The main process has already put up a system notification by the time
 * anything reaches here — that part never depends on this window. What is
 * left is saying it aloud, and that is done only when Sentinel may speak
 * unprompted at all: the "speak first" switch is on and it is not quiet hours.
 * Otherwise the notification stands on its own.
 *
 * It also waits its turn. A reminder that comes due while you are mid-sentence
 * with Sentinel is held until the conversation is idle rather than talked over.
 */

/** How long to wait for a gap in the conversation before leaving it to the notification. */
const IDLE_WAIT_MS = 90_000
const IDLE_POLL_MS = 500
/** On startup, let the app settle (and any greeting play) before reading out what was missed. */
const STARTUP_DELAY_MS = 4000
const HUD_LINGER_MS = 1200
const HUD_READ_MS = 2200

let stopListening: (() => void) | null = null
let startTimer: number | null = null
/** The run that is currently reading the queue out; 0 when none is. A stopped run never blocks the next. */
let drainingRun = 0
let generation = 0
const queue: DueReminder[] = []
const dueListeners = new Set<(due: DueReminder) => void>()

/** Subscribe to due reminders collected from the main-process scheduler. */
export function onDueReminder(listener: (due: DueReminder) => void): () => void {
  dueListeners.add(listener)
  return () => {
    dueListeners.delete(listener)
  }
}

export function isReminderAlertsActive(): boolean {
  return stopListening !== null
}

/** The same rule as everything else Sentinel says first: opted in, not quiet hours, not in focus mode. */
export function canSpeakUnprompted(state = useSettingsStore.getState()): boolean {
  return proactivePolicyAllows(state)
}

function idle(): boolean {
  const { state, talking } = useWakeStore.getState()
  return !talking && (state === 'listening' || state === 'off') && !isManualSpeechActive()
}

async function waitForIdle(run: number): Promise<boolean> {
  const deadline = Date.now() + IDLE_WAIT_MS
  while (run === generation && Date.now() < deadline) {
    if (idle()) return true
    await new Promise((resolve) => window.setTimeout(resolve, IDLE_POLL_MS))
  }
  return run === generation && idle()
}

async function announce(due: DueReminder, run: number): Promise<void> {
  if (!due.speak || !canSpeakUnprompted()) return
  if (!(await waitForIdle(run)) || !canSpeakUnprompted()) return

  const { spoken } = reminderAlert(due, deviceLang())
  const wake = useWakeStore.getState()
  const previous = { state: wake.state, detail: wake.detail }
  let expected: { state: WakeState; detail: string } = previous
  const speech = new AbortController()
  const owns = () => {
    const now = useWakeStore.getState()
    return !now.talking && now.state === expected.state && now.detail === expected.detail
  }
  // The moment you start talking, the alert stops and the floor is yours.
  const unwatch = useWakeStore.subscribe(() => { if (!owns()) speech.abort() })
  // So does the moment a call, a presentation or quiet hours begins.
  const unwatchPolicy = useSettingsStore.subscribe(() => { if (!canSpeakUnprompted()) speech.abort() })
  // A dismissed Sentinel stays out of sight: the alert is heard, not shown.
  const showHud = !wake.hidden
  try {
    if (showHud) {
      void Promise.resolve(window.senti?.hudShow?.()).catch(() => {})
      expected = { state: 'speaking', detail: spoken }
      useWakeStore.setState(expected)
    }
    await Promise.all([
      say({ text: spoken, audio: null }, deviceLang(), speech.signal, () => run === generation && canSpeakUnprompted() && owns()),
      // Keep the words on the orb long enough to read on a machine with no voice.
      showHud ? new Promise((resolve) => window.setTimeout(resolve, HUD_READ_MS)) : undefined,
    ])
  } finally {
    unwatch()
    unwatchPolicy()
    if (showHud && owns()) {
      expected = previous
      useWakeStore.setState(previous)
      await new Promise((resolve) => window.setTimeout(resolve, HUD_LINGER_MS))
      // Only shrink the orb back if nothing else has taken it over meanwhile.
      if (owns()) void Promise.resolve(window.senti?.hudHide?.()).catch(() => {})
    }
  }
}

async function drain(run: number): Promise<void> {
  if (drainingRun === run) return
  drainingRun = run
  try {
    while (run === generation && queue.length) {
      try { await announce(queue.shift()!, run) } catch { /* the notification already said it */ }
    }
  } finally {
    if (drainingRun === run) drainingRun = 0
  }
}

/** Collect whatever has fired since the last call and say it. */
async function collect(run: number): Promise<void> {
  const take = window.senti?.reminderTakeDue
  if (typeof take !== 'function') return
  let due: DueReminder[]
  try {
    const taken = await take()
    if (run !== generation || !Array.isArray(taken)) return
    due = taken
    queue.push(...due)
  } catch {
    return
  }
  for (const item of due) {
    for (const listener of dueListeners) {
      try {
        listener(item)
      } catch {
        // Never let a listener failure block spoken reminder alerts.
      }
    }
  }
  void drain(run)
}

export function startReminderAlerts(): void {
  if (stopListening) return
  const run = ++generation
  stopListening = window.senti?.onReminderDue?.(() => void collect(run)) ?? (() => {})
  // Anything that came due while the app was closed fired before this window
  // existed, so it is waiting to be collected rather than arriving as an event.
  startTimer = window.setTimeout(() => {
    startTimer = null
    void collect(run)
  }, STARTUP_DELAY_MS)
}

export function stopReminderAlerts(): void {
  generation++
  stopListening?.()
  stopListening = null
  if (startTimer !== null) window.clearTimeout(startTimer)
  startTimer = null
  queue.length = 0
}
