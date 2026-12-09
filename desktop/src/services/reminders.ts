import {
  describeDuration,
  describeMoment,
  describeRemaining,
  reminderLabel,
  timerName,
  REMINDER_LIMIT,
  type Reminder,
  type ReminderAddFailure,
  type ReminderKind,
} from '../../../shared/reminderTypes'
import { deviceLang } from './greetingService'
import { parseWhenPhrase, resolveWhen, type ReminderCommand, type Unclear, type WhenFailure, type WhenSpec } from './reminderParse'

/**
 * Reminders and timers, from the renderer's side: turn what was heard into a
 * request for the main process (which stores it and keeps the clock), and put
 * what comes back into words.
 *
 * Every way of NOT understanding the time answers with "I didn't catch when"
 * and schedules nothing — a reminder set for a guessed time is worse than no
 * reminder, because it will be trusted.
 */

const EXAMPLE = 'like “in 20 minutes” or “at 3 PM”'

/** The reply when a reminder was asked for but its time was not understood. Nothing is scheduled. */
export function unclearReply(why: Unclear, kind: ReminderKind): string {
  switch (why) {
    case 'no-time':
      return kind === 'timer'
        ? "I didn't catch when. How long should the timer run?"
        : kind === 'alarm'
        ? "I didn't catch when. What time should the alarm be for?"
        : `I didn't catch when. Give me a time, ${EXAMPLE}.`
    case 'two-times':
      return "I didn't catch when — I heard more than one time. Which one?"
    case 'invalid-time':
      return `I didn't catch when — that isn't a time I recognise. Try it ${EXAMPLE}.`
    case 'vague':
      return `I didn't catch when. I need an exact time, ${EXAMPLE}.`
    case 'recurring':
      return `I didn't catch when — I can only set one-off reminders for now, ${EXAMPLE}.`
  }
}

/** The reply when the time was heard, but does not work against the clock. */
export function whenFailureReply(failure: WhenFailure): string {
  switch (failure.reason) {
    case 'past':
      return "I didn't catch when — that time has already passed."
    case 'ampm':
      return `I didn't catch when — ${failure.hour} in the morning, or ${failure.hour} in the evening?`
    case 'too-far':
      return "I didn't catch when — that's more than a year away."
    case 'too-soon':
      return "I didn't catch when — that's too short to time."
  }
}

function addFailureReply(reason: ReminderAddFailure): string {
  switch (reason) {
    case 'full':
      return `You already have ${REMINDER_LIMIT} reminders and timers. Cancel one first.`
    case 'storage':
      return "I couldn't save that, so I haven't set it. Try again in a moment."
    case 'too-far':
      return whenFailureReply({ reason: 'too-far' })
    case 'past':
      return whenFailureReply({ reason: 'past' })
    case 'invalid':
      return `I didn't catch when. Give me a time, ${EXAMPLE}.`
  }
}

/** "call my mom" as Sentinel says it back: "call your mom". */
export function secondPerson(text: string): string {
  return text
    .replace(/\bI am\b/g, 'you are')
    .replace(/\bI'm\b/g, "you're")
    .replace(/\bI've\b/g, "you've")
    .replace(/\bI'll\b/g, "you'll")
    .replace(/\bI\b/g, 'you')
    .replace(/\bmyself\b/gi, 'yourself')
    .replace(/\bmy\b/gi, 'your')
    .replace(/\bmine\b/gi, 'yours')
    .replace(/\bme\b/gi, 'you')
}

const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text)
const NOUN: Record<ReminderKind | 'any', [one: string, many: string]> = {
  reminder: ['reminder', 'reminders'],
  timer: ['timer', 'timers'],
  alarm: ['alarm', 'alarms'],
  any: ['reminder or timer', 'reminders or timers'],
}

function confirmation(reminder: Reminder, link: string, relative: boolean, now: number): string {
  const lang = deviceLang()
  if (reminder.kind === 'reminder') {
    const when = relative ? `in ${describeDuration(reminder.dueAt - now)}` : describeMoment(reminder.dueAt, now, lang)
    if (!reminder.text) return `Okay — I'll remind you ${when}.`
    // "…remind you to call your mom at 3:00 PM." Without a joining word the
    // task is quoted after the time instead of being forced into the sentence.
    return link
      ? `Okay — I'll remind you ${link} ${secondPerson(reminder.text)} ${when}.`
      : `Okay — I'll remind you ${when}: ${reminder.text}.`
  }
  const name = reminder.kind === 'timer' ? (reminder.text ? `${reminder.text} timer` : 'timer') : 'alarm'
  const when = relative
    ? describeDuration(reminder.dueAt - now) + (reminder.kind === 'alarm' ? ' from now' : '')
    : describeMoment(reminder.dueAt, now, lang).replace(/^(?:at|on) /, '')
  return `${capitalize(name)} set for ${when}.`
}

/** One entry as it is read out: "Call Priya at 3:00 PM", "10 minute timer with 4 minutes left". */
export function describeReminder(reminder: Reminder, now: number, locale?: string): string {
  if (reminder.kind === 'timer' && reminder.durationMs) {
    return `${reminderLabel(reminder)} with ${describeRemaining(reminder.dueAt - now)} left`
  }
  return `${reminderLabel(reminder)} ${describeMoment(reminder.dueAt, now, locale)}`
}

const SPOKEN_ROWS = 5

function listed(items: Reminder[], now: number): string {
  const lang = deviceLang()
  const rows = items.slice(0, SPOKEN_ROWS).map((r) => describeReminder(r, now, lang))
  const more = items.length - rows.length
  return more > 0 ? `${rows.join('; ')}; and ${more} more in Settings` : rows.join('; ')
}

function counted(count: number, kind: ReminderKind | 'any'): string {
  const [one, many] = kind === 'any' ? ['coming up', 'coming up'] : NOUN[kind]
  return `${count === 1 ? 'one' : count} ${count === 1 ? one : many}`
}

/** How a single reminder is named when confirming it was cancelled. */
function named(reminder: Reminder, now: number): string {
  if (reminder.kind === 'timer') return `your ${timerName(reminder)}`
  if (reminder.kind === 'reminder' && reminder.text) return `your “${reminder.text}” reminder`
  return `your ${reminder.kind} ${describeMoment(reminder.dueAt, now, deviceLang())}`
}

type CancelCommand = Extract<ReminderCommand, { type: 'cancel' }>

/** Which pending ones a "cancel ..." is talking about. */
export function matchForCancel(command: CancelCommand, pending: Reminder[]): Reminder[] {
  let pool = pending.filter((r) => command.kind === 'any' || r.kind === command.kind)
  if (command.durationMs) {
    pool = pool.filter((r) => r.durationMs !== undefined && Math.abs(r.durationMs - command.durationMs!) < 1000)
  }
  if (command.clock) {
    const { hour, minute, certain } = command.clock
    pool = pool.filter((r) => {
      const due = new Date(r.dueAt)
      const sameHour = certain ? due.getHours() === hour : due.getHours() % 12 === hour % 12
      return sameHour && due.getMinutes() === minute
    })
  }
  const words = command.query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length) {
    pool = pool.filter((r) => {
      const haystack = `${r.text} ${reminderLabel(r)}`.toLowerCase()
      return words.every((word) => haystack.includes(word))
    })
  }
  if (command.pick && pool.length > 1) {
    const chosen = command.pick === 'next'
      ? pool.reduce((a, b) => (b.dueAt < a.dueAt ? b : a))
      : pool.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
    return [chosen]
  }
  return pool
}

/** What was said back, and whether a reminder now actually exists. */
export interface ScheduleOutcome {
  ok: boolean
  text: string
}

async function schedule(
  kind: ReminderKind, text: string, link: string, when: WhenSpec, now: number
): Promise<ScheduleOutcome> {
  const resolved = resolveWhen(when, now)
  if (!resolved.ok) return { ok: false, text: whenFailureReply(resolved) }
  const durationMs = when.type === 'in' ? when.ms : undefined
  const result = await window.senti.reminderAdd({ kind, text, dueAt: resolved.dueAt, durationMs })
  if (!result?.ok) return { ok: false, text: addFailureReply(result?.reason ?? 'storage') }
  return { ok: true, text: confirmation(result.reminder, link, when.type === 'in', now) }
}

/**
 * Carry out a reminder command and say what happened. null only when this
 * build has no reminder bridge at all (a browser preview, an older main
 * process) — then the turn goes on to the model as it always did.
 */
export async function answerReminderCommand(command: ReminderCommand, now = Date.now()): Promise<string | null> {
  const bridge = window.senti
  if (typeof bridge?.reminderAdd !== 'function' || typeof bridge.reminderList !== 'function') return null

  try {
    switch (command.type) {
      case 'unclear':
        return unclearReply(command.why, command.kind)

      case 'set':
        return (await schedule(command.kind, command.text, command.link, command.when, now)).text

      case 'list': {
        const pending = (await bridge.reminderList()).filter((r) => command.kind === 'any' || r.kind === command.kind)
        if (pending.length === 0) {
          return command.kind === 'timer' ? 'You have no timers running.' : `You have no ${NOUN[command.kind][1]} set.`
        }
        return `You have ${counted(pending.length, command.kind)}: ${listed(pending, now)}.`
      }

      case 'cancel': {
        const pending = await bridge.reminderList()
        const ofKind = pending.filter((r) => command.kind === 'any' || r.kind === command.kind)
        if (ofKind.length === 0) return `You don't have any ${NOUN[command.kind][1]} to cancel.`

        const matches = command.all ? ofKind : matchForCancel(command, pending)
        if (matches.length === 0) {
          return `I couldn't find that one. You have ${counted(ofKind.length, command.kind)}: ${listed(ofKind, now)}.`
        }
        // More than one fits and none was singled out: ask, and cancel nothing.
        if (matches.length > 1 && !command.all) {
          return `You have ${counted(matches.length, command.kind)}: ${listed(matches, now)}. Which one should I cancel?`
        }
        const cancelled: Reminder[] = []
        for (const reminder of matches) {
          if (await bridge.reminderCancel(reminder.id)) cancelled.push(reminder)
        }
        if (cancelled.length === 0) return 'That one has already gone off.'
        if (cancelled.length === 1) return `Okay — cancelled ${named(cancelled[0], now)}.`
        return `Okay — cancelled all ${cancelled.length} ${NOUN[command.kind][1].replace(' or ', ' and ')}.`
      }
    }
  } catch {
    return "Something went wrong with that reminder, so I haven't changed anything."
  }
}

/**
 * The same thing when the model did the listening: it passes the task and the
 * time exactly as they were said ("in 20 minutes", "3pm tomorrow"), and the
 * time goes through the same parser — so a time the model made up or mangled
 * is refused here, not scheduled.
 */
export async function scheduleFromModel(args: Record<string, unknown>, now = Date.now()): Promise<ScheduleOutcome> {
  if (typeof window.senti?.reminderAdd !== 'function') {
    return { ok: false, text: "I can't set reminders in this version of Sentinel." }
  }
  const kind: ReminderKind = args.kind === 'timer' || args.kind === 'alarm' ? args.kind : 'reminder'
  const text = String(args.task ?? '').replace(/\s+/g, ' ').trim().replace(/^to\s+/i, '').replace(/[.!]+$/, '')
  const when = parseWhenPhrase(String(args.when ?? ''))
  if (!when) return { ok: false, text: unclearReply('no-time', kind) }
  try {
    return await schedule(kind, text, '', when, now)
  } catch {
    return { ok: false, text: "Something went wrong with that reminder, so I haven't set it." }
  }
}
