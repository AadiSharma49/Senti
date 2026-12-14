/**
 * Reminders, timers and alarms — the contract shared by the main process
 * (which stores them and keeps the clock) and the renderer (which hears the
 * request, lists them, and speaks the alert).
 */

export type ReminderKind = 'reminder' | 'timer' | 'alarm'

export interface Reminder {
  id: string
  kind: ReminderKind
  /** What to be reminded of, or a timer's label. May be empty. */
  text: string
  /** Wall-clock time it is due, in epoch milliseconds. */
  dueAt: number
  createdAt: number
  /** For "in 20 minutes" / "for 10 minutes": the length that was asked for. */
  durationMs?: number
}

export type ReminderRequest = Pick<Reminder, 'kind' | 'text' | 'dueAt' | 'durationMs'>

export type ReminderAddFailure = 'invalid' | 'past' | 'too-far' | 'full' | 'storage'
export type ReminderAddResult = { ok: true; reminder: Reminder } | { ok: false; reason: ReminderAddFailure }

/** One that has come due, as handed to the renderer for the spoken alert. */
export interface DueReminder {
  reminder: Reminder
  firedAt: number
  /** How long after its due time it fired. Large when the app was closed over it. */
  lateMs: number
  /** Whether Sentinel may speak unprompted right now (permission on, not quiet hours). */
  speak: boolean
}

/**
 * The one shape check for a stored reminder, shared by the scheduler (which
 * reads the file back) and by backup validation.
 */
export function isReminder(value: unknown): value is Reminder {
  if (!value || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  return (
    typeof r.id === 'string' && r.id.length > 0 &&
    REMINDER_KINDS.includes(r.kind as ReminderKind) &&
    typeof r.text === 'string' &&
    typeof r.dueAt === 'number' && Number.isFinite(r.dueAt) &&
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) &&
    (r.durationMs === undefined || (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0))
  )
}

export const REMINDER_KINDS: readonly ReminderKind[] = ['reminder', 'timer', 'alarm']
/** How many can be pending at once. */
export const REMINDER_LIMIT = 50
export const REMINDER_TEXT_MAX = 200
/** Nothing further out than this — a year is a calendar's job, not a timer's. */
export const REMINDER_MAX_AHEAD_MS = 366 * 86_400_000
/** Later than this and the alert says it was missed rather than pretending to be on time. */
export const REMINDER_MISSED_AFTER_MS = 60_000

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "20 minutes", "1 hour 30 minutes", "45 seconds" — at most two units, largest first. */
export function describeDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / SECOND)) * SECOND
  const parts: string[] = []
  let rest = total
  for (const [size, name] of [[DAY, 'day'], [HOUR, 'hour'], [MINUTE, 'minute'], [SECOND, 'second']] as const) {
    const count = Math.floor(rest / size)
    rest -= count * size
    if (count) parts.push(`${count} ${name}${count === 1 ? '' : 's'}`)
    if (parts.length === 2) break
  }
  return parts.join(' ')
}

/** What is left on the clock, coarse enough to read at a glance: "in 19 minutes". */
export function describeRemaining(ms: number): string {
  if (ms <= 0) return 'now'
  if (ms < MINUTE) return describeDuration(ms)
  // Past the first minute nobody wants the seconds; past the first day, the minutes.
  const unit = ms < DAY ? MINUTE : HOUR
  return describeDuration(Math.round(ms / unit) * unit)
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/** The time of day alone: "3:00 PM". */
export function describeClock(at: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(at))
}

/**
 * A moment as you would say it, relative to `now`: "at 3:00 PM", "tomorrow at
 * 3:00 PM", "on Monday, December 14 at 3:00 PM". Always reads on after a verb.
 */
export function describeMoment(at: number, now: number, locale?: string): string {
  const when = new Date(at)
  const today = new Date(now)
  const clock = describeClock(at, locale)
  if (sameDay(when, today)) return `at ${clock}`
  const dayAfter = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset)
  if (sameDay(when, dayAfter(1))) return `tomorrow at ${clock}`
  if (sameDay(when, dayAfter(-1))) return `yesterday at ${clock}`
  const date = new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric' }).format(when)
  return `on ${date} at ${clock}`
}

const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text)
const withoutFullStop = (text: string) => text.replace(/[.\s]+$/, '')

/** A timer by name: "pasta timer", "10 minute timer", or just "timer". */
export function timerName(reminder: Pick<Reminder, 'text' | 'durationMs'>): string {
  if (reminder.text) return `${reminder.text} timer`
  if (reminder.durationMs) return `${describeDuration(reminder.durationMs).replace(/s\b/g, '')} timer`
  return 'timer'
}

/** One line for a list: "Call Priya", "10 minute timer", "Alarm". */
export function reminderLabel(reminder: Reminder): string {
  if (reminder.kind === 'timer') return capitalize(timerName(reminder))
  if (reminder.kind === 'alarm') return reminder.text ? `Alarm: ${reminder.text}` : 'Alarm'
  return reminder.text ? capitalize(reminder.text) : 'Reminder'
}

export interface ReminderAlert {
  title: string
  body: string
  /** The short line said aloud. */
  spoken: string
}

/**
 * The words for a reminder that has come due — one place, so the system
 * notification and the spoken alert always say the same thing. One that fired
 * late (the app was closed, the PC asleep) says so, with the time it was for.
 */
export function reminderAlert(due: Pick<DueReminder, 'reminder' | 'firedAt' | 'lateMs'>, locale?: string): ReminderAlert {
  const { reminder } = due
  const missed = due.lateMs >= REMINDER_MISSED_AFTER_MS
  const when = describeMoment(reminder.dueAt, due.firedAt, locale)
  const clock = describeClock(reminder.dueAt, locale)
  const text = withoutFullStop(reminder.text)

  if (reminder.kind === 'timer') {
    const name = timerName({ ...reminder, text })
    return missed
      ? { title: 'Timer finished', body: `Your ${name} finished ${when}.`, spoken: `Your ${name} finished ${when}.` }
      : { title: 'Timer done', body: `Your ${name} is done.`, spoken: `Your ${name} is done.` }
  }
  if (reminder.kind === 'alarm') {
    const what = text ? ` — ${text}` : ''
    return missed
      ? { title: 'Missed alarm', body: `Your alarm was set for ${clock}${what}.`, spoken: `You missed your alarm ${when}.` }
      : { title: 'Alarm', body: `It's ${clock}${what}.`, spoken: `It's ${clock}. This is your alarm.` }
  }
  if (missed) {
    return {
      title: 'Missed reminder',
      body: text ? `${capitalize(text)} — was due ${when}.` : `You had a reminder ${when}.`,
      spoken: text ? `You had a reminder ${when}: ${text}.` : `You had a reminder ${when}.`,
    }
  }
  return {
    title: 'Reminder',
    body: text ? `${capitalize(text)}.` : 'This is your reminder.',
    spoken: text ? `Reminder: ${text}.` : 'This is your reminder.',
  }
}
