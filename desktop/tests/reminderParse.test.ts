import { describe, expect, it } from 'vitest'
import {
  parseReminderCommand,
  parseWhenPhrase,
  resolveWhen,
  type DaySpec,
  type ReminderCommand,
  type WhenSpec,
} from '../src/services/reminderParse'

/**
 * What counts as a reminder, a timer or an alarm — and, more to the point,
 * what does not, and what is one but has no time that can be trusted.
 *
 * Three tables, because there are three ways to get this wrong: not hearing a
 * reminder that was asked for, hearing one in ordinary talk, and scheduling one
 * for a time nobody said.
 */

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const UNSET: DaySpec = { type: 'unset' }
const TOMORROW: DaySpec = { type: 'tomorrow' }
const weekday = (day: number, next = false): DaySpec => ({ type: 'weekday', weekday: day, next })

const inMs = (ms: number): WhenSpec => ({ type: 'in', ms })
/** A time of day whose half of the day is known: "3pm", "15:00", "noon". */
const at = (hour: number, minute = 0, day: DaySpec = UNSET): WhenSpec => ({ type: 'at', hour, minute, certain: true, day })
/** A bare hour — "at 3" — morning or afternoon still to be decided against the clock. */
const bare = (hour: number, minute = 0, day: DaySpec = UNSET): WhenSpec => ({ type: 'at', hour, minute, certain: false, day })

const remind = (text: string, link: 'to' | 'that' | 'about' | '', when: WhenSpec): ReminderCommand => ({
  type: 'set', kind: 'reminder', text, link, when,
})
const timer = (when: WhenSpec, text = ''): ReminderCommand => ({ type: 'set', kind: 'timer', text, link: '', when })
const alarm = (when: WhenSpec, text = ''): ReminderCommand => ({ type: 'set', kind: 'alarm', text, link: '', when })

describe('parseReminderCommand — setting one', () => {
  const SETS: [string, ReminderCommand][] = [
    // --- the three from the brief ---
    ['remind me to take a break in 20 minutes', remind('take a break', 'to', inMs(20 * MINUTE))],
    ['set a timer for 10 minutes', timer(inMs(10 * MINUTE))],
    ['remind me at 3pm to call Xavier', remind('call Xavier', 'to', at(15))],

    // --- relative times ---
    ['Remind me in twenty minutes to take a break.', remind('take a break', 'to', inMs(20 * MINUTE))],
    ['remind me in an hour and a half to check the oven', remind('check the oven', 'to', inMs(90 * MINUTE))],
    ['remind me in 1.5 hours to leave', remind('leave', 'to', inMs(90 * MINUTE))],
    ['remind me in a couple of hours to call the bank', remind('call the bank', 'to', inMs(2 * HOUR))],
    ['remind me to check the laundry in half an hour', remind('check the laundry', 'to', inMs(30 * MINUTE))],
    ['remind me in 90 seconds to flip the pancake', remind('flip the pancake', 'to', inMs(90 * SECOND))],
    ['remind me in ten minutes', remind('', '', inMs(10 * MINUTE))],
    ['remind me again in 10 minutes', remind('', '', inMs(10 * MINUTE))],
    ['can you remind me to drink water in 30 mins please', remind('drink water', 'to', inMs(30 * MINUTE))],
    ['hey remind me in 2 hours to move the car', remind('move the car', 'to', inMs(2 * HOUR))],
    ['set a reminder to stretch in 45 minutes', remind('stretch', 'to', inMs(45 * MINUTE))],
    // the time said first
    ['in 20 minutes remind me to stretch', remind('stretch', 'to', inMs(20 * MINUTE))],
    ['In an hour, remind me to call mom', remind('call mom', 'to', inMs(HOUR))],

    // --- clock times ---
    ['remind me to call my mom at 5:30 pm', remind('call my mom', 'to', at(17, 30))],
    ['remind me at 15:45 to join the call', remind('join the call', 'to', at(15, 45))],
    ['remind me at noon that the build is due', remind('the build is due', 'that', at(12))],
    ['remind me at midnight to sleep', remind('sleep', 'to', at(0))],
    ['remind me at half past four to leave', remind('leave', 'to', bare(4, 30))],
    ['remind me at 3 to call', remind('call', 'to', bare(3))],
    ['remind me at 9', remind('', '', bare(9))],
    ['set a reminder for 4pm to pick up the kids', remind('pick up the kids', 'to', at(16))],
    ['reminder to call mom at 5pm', remind('call mom', 'to', at(17))],
    ['at 3pm remind me to call Xavier', remind('call Xavier', 'to', at(15))],

    // --- a day as well ---
    ['remind me tomorrow at 9am to send the report', remind('send the report', 'to', at(9, 0, TOMORROW))],
    ['tomorrow at 9am remind me to send the report', remind('send the report', 'to', at(9, 0, TOMORROW))],
    ['remind me tomorrow morning at 8 to pack', remind('pack', 'to', at(8, 0, TOMORROW))],
    ['remind me tomorrow at noon to eat', remind('eat', 'to', at(12, 0, TOMORROW))],
    ['remind me tomorrow at 3 to call', remind('call', 'to', bare(3, 0, TOMORROW))],
    ['remind me at 3 tomorrow to call', remind('call', 'to', bare(3, 0, TOMORROW))],
    ['remind me to take out the trash tonight at 8', remind('take out the trash', 'to', at(20, 0, { type: 'tonight' }))],
    ['remind me this evening at 7 to cook', remind('cook', 'to', at(19, 0, { type: 'today' }))],
    ['remind me on friday at 2pm about the dentist', remind('the dentist', 'about', at(14, 0, weekday(5)))],
    ['remind me next monday at 10am about the review', remind('the review', 'about', at(10, 0, weekday(1, true)))],
    ['remind me monday at 9 to call', remind('call', 'to', bare(9, 0, weekday(1)))],

    // --- a time inside the task is the task's, not the reminder's ---
    ['remind me to book a table for 4 at 7pm', remind('book a table for 4', 'to', at(19))],
    ['remind me to run for 10 minutes at 6pm', remind('run for 10 minutes', 'to', at(18))],

    // --- timers ---
    ['set a 5 minute timer', timer(inMs(5 * MINUTE))],
    ['set a 30 second timer', timer(inMs(30 * SECOND))],
    ['set timer for 5 minutes', timer(inMs(5 * MINUTE))],
    ['set a timer for 10 minutes please', timer(inMs(10 * MINUTE))],
    ['start a timer for 90 seconds', timer(inMs(90 * SECOND))],
    ['set a timer for an hour and a half', timer(inMs(90 * MINUTE))],
    ['set a timer for 1 hour 30 minutes', timer(inMs(90 * MINUTE))],
    ['set a timer for two and a half minutes', timer(inMs(150 * SECOND))],
    ['timer for 25 minutes', timer(inMs(25 * MINUTE))],
    ['10 minute timer', timer(inMs(10 * MINUTE))],
    ['set a pasta timer for 12 minutes', timer(inMs(12 * MINUTE), 'pasta')],

    // --- alarms ---
    ['set an alarm for 7am', alarm(at(7))],
    ['set an alarm for 7', alarm(bare(7))],
    ['set an alarm for 6:30 tomorrow morning', alarm(at(6, 30, TOMORROW))],
    ['set an alarm for tomorrow at 6:30am', alarm(at(6, 30, TOMORROW))],
  ]

  it.each(SETS)('%j', (phrase, expected) => {
    expect(parseReminderCommand(phrase)).toEqual(expected)
  })
})

describe('parseReminderCommand — a reminder with no time that can be trusted', () => {
  const UNCLEAR: [string, ReminderCommand][] = [
    // no time at all
    ['remind me to call Sam', { type: 'unclear', kind: 'reminder', why: 'no-time' }],
    ['remind me', { type: 'unclear', kind: 'reminder', why: 'no-time' }],
    ['set a reminder', { type: 'unclear', kind: 'reminder', why: 'no-time' }],
    ['set a timer', { type: 'unclear', kind: 'timer', why: 'no-time' }],
    ['set a timer for the eggs', { type: 'unclear', kind: 'timer', why: 'no-time' }],
    ['set an alarm', { type: 'unclear', kind: 'alarm', why: 'no-time' }],
    // a number with no unit
    ['remind me in 20 to stretch', { type: 'unclear', kind: 'reminder', why: 'no-time' }],
    ['set a timer for 10', { type: 'unclear', kind: 'timer', why: 'no-time' }],
    // a place is not a time
    ['at the meeting remind me to mention the budget', { type: 'unclear', kind: 'reminder', why: 'no-time' }],
    // vague
    ['remind me later', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['later remind me to call', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me soon to call mom', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me in a while', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me in a few minutes to check the oven', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me tomorrow to call mom', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me tonight to call', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me next week to renew the domain', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me after lunch to call the bank', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    ['remind me on december 12th at 3pm to call', { type: 'unclear', kind: 'reminder', why: 'vague' }],
    // not a real time
    ['remind me at 25:00 to sleep', { type: 'unclear', kind: 'reminder', why: 'invalid-time' }],
    ['remind me at 13pm to eat', { type: 'unclear', kind: 'reminder', why: 'invalid-time' }],
    ['remind me at 7:75 to leave', { type: 'unclear', kind: 'reminder', why: 'invalid-time' }],
    // two times
    ['remind me at 3 in 20 minutes to call', { type: 'unclear', kind: 'reminder', why: 'two-times' }],
    ['remind me in 20 minutes to email Sam at 3', { type: 'unclear', kind: 'reminder', why: 'two-times' }],
    ['remind me tomorrow at 3pm on friday to call', { type: 'unclear', kind: 'reminder', why: 'invalid-time' }],
    // repeating
    ['remind me every day at 9 to take my pills', { type: 'unclear', kind: 'reminder', why: 'recurring' }],
  ]

  it.each(UNCLEAR)('%j', (phrase, expected) => {
    expect(parseReminderCommand(phrase)).toEqual(expected)
  })

  it('never returns a time for any of them', () => {
    for (const [phrase] of UNCLEAR) {
      expect(parseReminderCommand(phrase), phrase).not.toHaveProperty('when')
    }
  })
})

describe('parseReminderCommand — listing and cancelling', () => {
  const OTHERS: [string, ReminderCommand][] = [
    ['what reminders do I have', { type: 'list', kind: 'reminder' }],
    ['list my reminders', { type: 'list', kind: 'reminder' }],
    ['show my timers', { type: 'list', kind: 'timer' }],
    ['what timers do I have', { type: 'list', kind: 'timer' }],
    ['do I have any timers running', { type: 'list', kind: 'timer' }],
    ['is there a timer running', { type: 'list', kind: 'timer' }],
    ['how much time is left on the timer', { type: 'list', kind: 'timer' }],
    ['how long is left on my timer', { type: 'list', kind: 'timer' }],
    ['do I have any reminders or timers', { type: 'list', kind: 'any' }],

    ['cancel the timer', { type: 'cancel', kind: 'timer', all: false, query: '' }],
    ['stop the timer', { type: 'cancel', kind: 'timer', all: false, query: '' }],
    ['cancel the alarm', { type: 'cancel', kind: 'alarm', all: false, query: '' }],
    ['cancel my reminder', { type: 'cancel', kind: 'reminder', all: false, query: '' }],
    ['cancel my reminders', { type: 'cancel', kind: 'reminder', all: true, query: '' }],
    ['cancel all my reminders', { type: 'cancel', kind: 'reminder', all: true, query: '' }],
    ['cancel all timers', { type: 'cancel', kind: 'timer', all: true, query: '' }],
    ['stop the pasta timer', { type: 'cancel', kind: 'timer', all: false, query: 'pasta' }],
    ['cancel the reminder to call Xavier', { type: 'cancel', kind: 'reminder', all: false, query: 'call xavier' }],
    ['cancel the 10 minute timer', { type: 'cancel', kind: 'timer', all: false, query: '', durationMs: 10 * MINUTE }],
    ['cancel my 3pm reminder', { type: 'cancel', kind: 'reminder', all: false, query: '', clock: { hour: 15, minute: 0, certain: true } }],
    ['delete the next reminder', { type: 'cancel', kind: 'reminder', all: false, query: '', pick: 'next' }],
  ]

  it.each(OTHERS)('%j', (phrase, expected) => {
    expect(parseReminderCommand(phrase)).toEqual(expected)
  })
})

describe('parseReminderCommand — not about reminders at all', () => {
  const NOT_REMINDERS = [
    'remind me what he said',
    'remind me how to do this',
    'remind me of that song',
    'in that case remind me what the plan was',
    'how do I set a timer on my phone',
    'what is a timer',
    'the timer is annoying',
    'does windows have a timer app',
    'open the timer app',
    'I set a timer earlier',
    'my alarm did not go off this morning',
    'the reminder app is broken',
    'cancel my subscription',
    'cancel',
    'cancel that',
    'stop',
    'how much time is left',
    'set a date for the meeting',
    // a second request belongs to the model, which can do both
    'set a timer for 10 minutes and then open chrome',
    // a time alone is not a request
    'in 20 minutes',
    'at 3pm',
    'what time is it',
    '',
    '   ',
  ]

  it.each(NOT_REMINDERS)('leaves %j alone', (phrase) => {
    expect(parseReminderCommand(phrase)).toBeNull()
  })
})

describe('parseWhenPhrase — a time on its own, as the model passes it', () => {
  const TIMES: [string, WhenSpec][] = [
    ['in 20 minutes', inMs(20 * MINUTE)],
    ['10 minutes', inMs(10 * MINUTE)],
    ['half an hour', inMs(30 * MINUTE)],
    ['at 3pm', at(15)],
    ['3pm', at(15)],
    ['15:30', at(15, 30)],
    ['noon', at(12)],
    ['quarter past 4', bare(4, 15)],
    ['7', bare(7)],
    ['tomorrow at 9am', at(9, 0, TOMORROW)],
    ['3pm tomorrow', at(15, 0, TOMORROW)],
    ['tonight at 9', at(21, 0, { type: 'tonight' })],
    ['friday at 2pm', at(14, 0, weekday(5))],
  ]

  it.each(TIMES)('%j', (phrase, expected) => {
    expect(parseWhenPhrase(phrase)).toEqual(expected)
  })

  // The model made something up, converted it, or passed on what it was given.
  it.each(['', 'soon', 'later', 'next week', 'banana', 'in 20', 'at 25:00', '2026-12-10T15:00', 'in 20 minutes or so', 'whenever'])(
    'refuses %j',
    (phrase) => {
      expect(parseWhenPhrase(phrase)).toBeNull()
    }
  )
})

describe('resolveWhen — meeting the clock', () => {
  /** Wednesday 9 December 2026. */
  const on = (hour: number, minute = 0, dayOfMonth = 9) => new Date(2026, 11, dayOfMonth, hour, minute, 0, 0).getTime()
  const ONE_PM = on(13)

  it('counts a duration from now', () => {
    expect(resolveWhen(inMs(20 * MINUTE), ONE_PM)).toEqual({ ok: true, dueAt: ONE_PM + 20 * MINUTE })
    expect(resolveWhen(inMs(90 * SECOND), ONE_PM)).toEqual({ ok: true, dueAt: ONE_PM + 90 * SECOND })
  })

  it('refuses a duration that is nothing, or more than a year', () => {
    expect(resolveWhen(inMs(0), ONE_PM)).toEqual({ ok: false, reason: 'too-soon' })
    expect(resolveWhen(inMs(500), ONE_PM)).toEqual({ ok: false, reason: 'too-soon' })
    expect(resolveWhen(inMs(Number.NaN), ONE_PM)).toEqual({ ok: false, reason: 'too-soon' })
    expect(resolveWhen(inMs(367 * DAY), ONE_PM)).toEqual({ ok: false, reason: 'too-far' })
  })

  it('takes a clock time as its next occurrence', () => {
    expect(resolveWhen(at(15), ONE_PM)).toEqual({ ok: true, dueAt: on(15) })
    // Already gone today: tomorrow's.
    expect(resolveWhen(at(15), on(16))).toEqual({ ok: true, dueAt: on(15, 0, 10) })
    expect(resolveWhen(at(9), ONE_PM)).toEqual({ ok: true, dueAt: on(9, 0, 10) })
    expect(resolveWhen(at(0), ONE_PM)).toEqual({ ok: true, dueAt: on(0, 0, 10) })
    // The very minute it is said is not "next".
    expect(resolveWhen(at(13), ONE_PM)).toEqual({ ok: true, dueAt: on(13, 0, 10) })
  })

  it('reads a bare hour as the next time the clock shows it while you are awake', () => {
    expect(resolveWhen(bare(3), ONE_PM)).toEqual({ ok: true, dueAt: on(15) }) // "at 3", said at 1 PM
    expect(resolveWhen(bare(3), on(16))).toEqual({ ok: true, dueAt: on(15, 0, 10) }) // said at 4 PM: tomorrow, 3 PM — not 3 AM
    expect(resolveWhen(bare(9), ONE_PM)).toEqual({ ok: true, dueAt: on(21) }) // 9 this evening
    expect(resolveWhen(bare(9), on(8))).toEqual({ ok: true, dueAt: on(9) }) // said at 8 AM: this morning
    expect(resolveWhen(bare(9), on(22))).toEqual({ ok: true, dueAt: on(9, 0, 10) }) // said at 10 PM: tomorrow morning
    expect(resolveWhen(bare(4, 30), ONE_PM)).toEqual({ ok: true, dueAt: on(16, 30) })
    expect(resolveWhen(bare(12), ONE_PM)).toEqual({ ok: true, dueAt: on(12, 0, 10) }) // noon, never midnight
  })

  it('refuses a time today that has already passed', () => {
    expect(resolveWhen(at(9, 0, { type: 'today' }), ONE_PM)).toEqual({ ok: false, reason: 'past' })
    expect(resolveWhen(bare(11, 0, { type: 'today' }), on(23, 30))).toEqual({ ok: false, reason: 'past' })
    expect(resolveWhen(bare(3, 0, { type: 'today' }), ONE_PM)).toEqual({ ok: true, dueAt: on(15) })
  })

  it('puts "tonight" in the evening, and its small hours after midnight', () => {
    expect(resolveWhen(bare(8, 0, { type: 'tonight' }), ONE_PM)).toEqual({ ok: true, dueAt: on(20) })
    expect(resolveWhen(at(20, 0, { type: 'tonight' }), ONE_PM)).toEqual({ ok: true, dueAt: on(20) })
    expect(resolveWhen(bare(1, 0, { type: 'tonight' }), ONE_PM)).toEqual({ ok: true, dueAt: on(1, 0, 10) })
    expect(resolveWhen(bare(12, 0, { type: 'tonight' }), ONE_PM)).toEqual({ ok: true, dueAt: on(0, 0, 10) })
    expect(resolveWhen(at(20, 0, { type: 'tonight' }), on(21))).toEqual({ ok: false, reason: 'past' })
  })

  it('asks morning or evening for a bare hour on another day, instead of picking one', () => {
    expect(resolveWhen(bare(8, 0, TOMORROW), ONE_PM)).toEqual({ ok: false, reason: 'ampm', hour: 8 })
    expect(resolveWhen(bare(9, 0, weekday(1)), ONE_PM)).toEqual({ ok: false, reason: 'ampm', hour: 9 })
    // Nobody means 3 AM or midnight by "tomorrow at 3" / "tomorrow at 12".
    expect(resolveWhen(bare(3, 0, TOMORROW), ONE_PM)).toEqual({ ok: true, dueAt: on(15, 0, 10) })
    expect(resolveWhen(bare(12, 0, TOMORROW), ONE_PM)).toEqual({ ok: true, dueAt: on(12, 0, 10) })
    expect(resolveWhen(at(8, 0, TOMORROW), ONE_PM)).toEqual({ ok: true, dueAt: on(8, 0, 10) })
    expect(resolveWhen(at(20, 0, TOMORROW), ONE_PM)).toEqual({ ok: true, dueAt: on(20, 0, 10) })
  })

  it('finds the coming weekday', () => {
    // Said on a Wednesday.
    expect(resolveWhen(at(14, 0, weekday(5)), ONE_PM)).toEqual({ ok: true, dueAt: on(14, 0, 11) }) // Friday
    expect(resolveWhen(at(10, 0, weekday(1)), ONE_PM)).toEqual({ ok: true, dueAt: on(10, 0, 14) }) // Monday
    expect(resolveWhen(at(15, 0, weekday(3)), ONE_PM)).toEqual({ ok: true, dueAt: on(15) }) // "Wednesday at 3pm": later today
    expect(resolveWhen(at(9, 0, weekday(3)), ONE_PM)).toEqual({ ok: true, dueAt: on(9, 0, 16) }) // gone today: next week
    expect(resolveWhen(at(15, 0, weekday(3, true)), ONE_PM)).toEqual({ ok: true, dueAt: on(15, 0, 16) }) // "next Wednesday"
  })

  it('crosses a month and a year end on the calendar, not by adding hours', () => {
    const newYearsEve = new Date(2026, 11, 31, 23, 0, 0).getTime()
    expect(resolveWhen(at(9, 0, TOMORROW), newYearsEve)).toEqual({ ok: true, dueAt: new Date(2027, 0, 1, 9, 0, 0).getTime() })
    expect(resolveWhen(bare(7), newYearsEve)).toEqual({ ok: true, dueAt: new Date(2027, 0, 1, 7, 0, 0).getTime() })
  })
})
