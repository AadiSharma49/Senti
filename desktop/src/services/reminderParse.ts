import type { ReminderKind } from '../../../shared/reminderTypes'

/**
 * Hearing a reminder, timer or alarm in what was said — purely as text.
 *
 * Two halves, kept apart on purpose:
 *
 *   parseReminderCommand  text in, intent out. No clock, no side effects, so
 *                         every accepted and rejected phrasing can be tabled.
 *   resolveWhen           the one place a spoken time meets the real clock.
 *
 * The rule that matters most is what happens when the time is NOT clear.
 * "Remind me to call Sam" (no time), "at 25 o'clock" (no such time), "in a
 * while" (vague), "at 3 in 20 minutes" (two times) all come back as `unclear`
 * — which the caller answers with "I didn't catch when" — and never as a
 * reminder scheduled for a time somebody guessed.
 */

// --- What was asked ---------------------------------------------------

export type DaySpec =
  | { type: 'unset' }
  | { type: 'today' }
  | { type: 'tonight' }
  | { type: 'tomorrow' }
  | { type: 'weekday'; weekday: number; next: boolean }

export type WhenSpec =
  | { type: 'in'; ms: number }
  /**
   * A time of day. `certain` hours are 0-23. An uncertain hour is 1-12 as it
   * was said ("at 3"), and whether that is morning or afternoon is decided
   * against the clock in resolveWhen.
   */
  | { type: 'at'; hour: number; minute: number; certain: boolean; day: DaySpec }

export type Unclear =
  /** A reminder was asked for, with no time at all. */
  | 'no-time'
  /** More than one time ("at 3 in 20 minutes"). */
  | 'two-times'
  /** Something time-shaped that is not a time ("at 25:00", "13 pm"). */
  | 'invalid-time'
  /** "Later", "soon", "tomorrow" with no hour, a calendar date. */
  | 'vague'
  /** "Every day at 9" — only one-off reminders exist. */
  | 'recurring'

export type ReminderCommand =
  | { type: 'set'; kind: ReminderKind; text: string; link: 'to' | 'that' | 'about' | ''; when: WhenSpec }
  | { type: 'unclear'; kind: ReminderKind; why: Unclear }
  | { type: 'list'; kind: ReminderKind | 'any' }
  | {
      type: 'cancel'
      kind: ReminderKind | 'any'
      all: boolean
      /** Words that pick one out: "call priya", "pasta". */
      query: string
      /** "the 10 minute timer". */
      durationMs?: number
      /** "the 3pm reminder". */
      clock?: { hour: number; minute: number; certain: boolean }
      /** "the next one" / "the last one I set". */
      pick?: 'next' | 'last'
    }

// --- Numbers and durations --------------------------------------------

const ONES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
const TEENS = ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const WORD_VALUE: Record<string, number> = Object.fromEntries([
  ...ONES.map((w, i) => [w, i + 1]),
  ...TEENS.map((w, i) => [w, i + 10]),
  ...TENS.map((w, i) => [w, (i + 2) * 10]),
])
const WORD_NUM = `(?:(?:${TENS.join('|')})(?:[ -](?:${ONES.join('|')}))?|${TEENS.join('|')}|${ONES.join('|')})`
/** "20", "1.5", "twenty five", "a", "a couple of", "half an", "a quarter of an". */
const NUM = `(?:\\d+(?:\\.\\d+)?|${WORD_NUM}|a couple(?: of)?|half an?|a half|a quarter(?: of an?)?|an?)`
const UNIT = '(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)'
const PART = `${NUM}(?: and a half)?[ -]?${UNIT}(?![a-z])(?: and a half\\b)?`
const DUR = `${PART}(?:(?:,? and |, | )${PART})*`

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

function numberValue(raw: string): number {
  const text = raw.toLowerCase().trim()
  if (/^\d/.test(text)) return Number.parseFloat(text)
  if (text.startsWith('a couple')) return 2
  if (text.startsWith('half') || text === 'a half') return 0.5
  if (text.startsWith('a quarter')) return 0.25
  if (text === 'a' || text === 'an') return 1
  return text.split(/[ -]/).reduce((sum, word) => sum + (WORD_VALUE[word] ?? 0), 0)
}

const PART_RE = new RegExp(`(${NUM})( and a half)?[ -]?(${UNIT})(?![a-z])( and a half\\b)?`, 'gi')

/** "an hour and a half" → 5 400 000. The text must already be a duration. */
function durationMs(text: string): number {
  let total = 0
  for (const part of text.matchAll(PART_RE)) {
    const unit = UNIT_MS[part[3][0].toLowerCase()]
    total += (numberValue(part[1]) + (part[2] ? 0.5 : 0)) * unit + (part[4] ? unit / 2 : 0)
  }
  return Math.round(total)
}

// --- Times of day -----------------------------------------------------

const HOUR_WORDS = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve'
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const PART_OF_DAY = '(?:morning|afternoon|evening|night)'
const day = (name: string) =>
  `(?<${name}>today|tonight|this (?:morning|afternoon|evening)|tomorrow(?: ${PART_OF_DAY})?|(?:(?:on|this|next|this coming) )?(?:${WEEKDAYS.join('|')})(?: ${PART_OF_DAY})?)`
const CLOCK =
  `(?:(?<frac>half past|(?:a )?quarter past|(?:a )?quarter to) (?<fh>\\d{1,2}|${HOUR_WORDS})` +
  `|(?<h>\\d{1,2})(?:[:.](?<m>\\d{2}))?` +
  `|(?<hw>${HOUR_WORDS})(?: (?<mw>${WORD_NUM}))?` +
  `|(?<named>noon|midday|midnight))` +
  `(?<oc> o'?clock)?(?: ?(?<mer>[ap]\\.? ?m\\.?)(?![a-z0-9]))?`
const POD = '(?<pod>in the (?:morning|afternoon|evening)|at night|this (?:morning|afternoon|evening))'
const PREPS = 'at about|at around|at|around|for'

const REL_RE = new RegExp(
  `\\b(?:(?<lead>in|after|for|of|lasting)(?: (?:about|around|roughly|approximately|just))? (?<d1>${DUR})(?: from now|(?:'s)? time)?` +
    `|(?<d2>${DUR}) from now|(?<d3>${DUR}))(?![\\w])`,
  'gi'
)
const ABS_RE = new RegExp(
  `(?:\\b${day('day1')},? (?:(?<prep1>${PREPS}) )?|\\b(?<prep>${PREPS}) )${CLOCK}(?: ${POD})?(?:,? ${day('day2')})?(?![\\w:])`,
  'gi'
)
const CLOCK_ONLY_RE = new RegExp(`^(?:(?:${PREPS}) )?${CLOCK}(?: ${POD})?$`, 'i')

type Clock = { hour: number; minute: number; certain: boolean }

function daySpec(raw: string | undefined): { spec: DaySpec; part: string | null } {
  if (!raw) return { spec: { type: 'unset' }, part: null }
  const text = raw.toLowerCase()
  const part = /(morning|afternoon|evening|night)$/.exec(text)?.[1] ?? null
  if (text === 'today' || /^this (?:morning|afternoon|evening)$/.test(text)) return { spec: { type: 'today' }, part }
  if (text === 'tonight') return { spec: { type: 'tonight' }, part: 'night' }
  if (text.startsWith('tomorrow')) return { spec: { type: 'tomorrow' }, part }
  const weekday = WEEKDAYS.findIndex((name) => text.includes(name))
  return { spec: { type: 'weekday', weekday, next: /^next /.test(text) }, part }
}

/** Read the named groups of a CLOCK match. null when it is not a real time of day. */
function clockOf(groups: Record<string, string | undefined>, partOfDay: string | null): Clock | null {
  let hour: number
  let minute = 0
  let certain = false

  if (groups.named) {
    hour = groups.named.toLowerCase() === 'midnight' ? 0 : 12
    certain = true
  } else if (groups.frac) {
    const base = /^\d/.test(groups.fh!) ? Number(groups.fh) : WORD_VALUE[groups.fh!.toLowerCase()]
    if (!(base >= 1 && base <= 12)) return null
    const frac = groups.frac.toLowerCase()
    minute = frac.startsWith('half') ? 30 : frac.endsWith('past') ? 15 : 45
    hour = frac.endsWith('to') ? (base === 1 ? 12 : base - 1) : base
  } else if (groups.hw) {
    hour = WORD_VALUE[groups.hw.toLowerCase()]
    if (groups.mw) {
      minute = numberValue(groups.mw)
      if (minute < 10 || minute > 59) return null
    }
  } else {
    hour = Number(groups.h)
    minute = groups.m ? Number(groups.m) : 0
    if (hour > 23 || minute > 59) return null
    // "at 0" is not a time anyone says; "00:30" is.
    if (hour === 0 && !groups.m) return null
    if (hour === 0 || hour >= 13) certain = true
  }

  const meridiem = groups.mer ? (groups.mer.toLowerCase().startsWith('a') ? 'am' : 'pm') : null
  if (meridiem) {
    // "13 pm" and "0 am" are not times. Noon and midnight need no am/pm.
    if (certain && !groups.named) return null
    if (!groups.named) {
      hour = meridiem === 'am' ? hour % 12 : (hour % 12) + 12
      certain = true
    }
  } else if (!certain && partOfDay) {
    if (partOfDay === 'morning') {
      if (hour === 12) return null // midnight or noon? Neither is "morning".
    } else if (partOfDay === 'night') {
      // "11 at night" is 23:00; "2 at night" is the small hours; "12" is midnight.
      hour = hour === 12 ? 0 : hour <= 4 ? hour : hour + 12
    } else {
      hour = (hour % 12) + 12
    }
    certain = true
  }
  return { hour, minute, certain }
}

interface Found {
  start: number
  end: number
  /** null: time-shaped, but not a real time. */
  when: WhenSpec | null
}

type Where = boolean | 'at-start'
interface TimeContext {
  /** "for 10 minutes" is the time itself (a timer), not part of the task ("run for 10 minutes"). */
  forDuration: Where
  /** "for 7" is a time of day (an alarm), not a table for seven. */
  forClock: Where
  /** A bare "10 minutes" is the time (timers only). */
  bareDuration: boolean
}

/** Every time expression in the text, left to right, overlaps resolved to the longest. */
function findTimes(text: string, context: TimeContext): Found[] {
  const found: Found[] = []
  const allowed = (where: Where, start: number) => where === true || (where === 'at-start' && start === 0)

  for (const m of text.matchAll(REL_RE)) {
    const g = m.groups!
    const lead = g.lead?.toLowerCase()
    const start = m.index!
    if (g.d3 !== undefined && !context.bareDuration) continue
    if ((lead === 'for' || lead === 'of' || lead === 'lasting') && !allowed(context.forDuration, start)) continue
    found.push({ start, end: start + m[0].length, when: { type: 'in', ms: durationMs(g.d1 ?? g.d2 ?? g.d3!) } })
  }

  for (const m of text.matchAll(ABS_RE)) {
    const g = m.groups as Record<string, string | undefined>
    const start = m.index!
    const end = start + m[0].length
    const prep = (g.prep ?? g.prep1)?.toLowerCase()
    const explicit = !!(g.m || g.mer || g.named || g.frac || g.oc || g.mw || g.pod)
    // "For 4" and "around 3" are far more often part of the task ("a table
    // for 4") than a time, unless something marks them as a clock.
    if ((prep === 'for' && !explicit && !allowed(context.forClock, start)) || (prep === 'around' && !explicit)) continue
    // "tomorrow 9am" needs no "at"; "tomorrow 5 things" is not a time.
    if (!prep && !explicit) continue
    // A spelled-out hour on its own ("at one point") only counts where a time
    // would naturally end.
    if (g.hw && !explicit && !g.day1 && !g.day2 && !/^(?:$|,| to | that | about )/i.test(text.slice(end))) continue

    const first = daySpec(g.day1)
    const second = daySpec(g.day2)
    const pod = g.pod ? /(morning|afternoon|evening|night)$/.exec(g.pod.toLowerCase())![1] : null
    const partOfDay = pod ?? first.part ?? second.part
    const clock = clockOf(g, partOfDay)
    // "tomorrow at 3 on friday" names two days.
    const twoDays = first.spec.type !== 'unset' && second.spec.type !== 'unset'
    const spec = first.spec.type !== 'unset' ? first.spec : second.spec
    found.push({
      start,
      end,
      when: clock && !twoDays
        ? { type: 'at', ...clock, day: spec.type === 'unset' && /this (?:morning|afternoon|evening)/i.test(g.pod ?? '') ? { type: 'today' } : spec }
        : null,
    })
  }

  found.sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: Found[] = []
  for (const item of found) {
    const last = kept[kept.length - 1]
    if (last && item.start < last.end) {
      if (item.end - item.start > last.end - last.start) kept[kept.length - 1] = item
      continue
    }
    kept.push(item)
  }
  return kept
}

/** Time words the grammar above does not turn into a time — a sign the request was not fully understood. */
const RECURRING_RE = new RegExp(
  `\\b(?:every|each) (?:\\w+ )?(?:day|night|morning|afternoon|evening|week|weekday|weekend|month|year|hour|minute|${WEEKDAYS.join('|')}|\\d+)s?\\b` +
    `|\\b(?:every ?day|daily|hourly|weekly|monthly|nightly)$`,
  'i'
)
const VAGUE_RE = new RegExp(
  `\\b(?:tomorrow|tonight|today(?!')|later|soon|shortly|eventually|sometime|some time|at some point|someday` +
    `|next (?:week|month|year|weekend|time)|this (?:week|weekend|month|morning|afternoon|evening)|the day after|day after tomorrow` +
    `|in (?:a|an|the|some|a few|a little|just a) (?:bit|while|moment|sec|jiffy|minute or two|few|morning|afternoon|evening|future)` +
    `|in a few|in a couple|in the (?:morning|afternoon|evening)|after (?:lunch|dinner|breakfast|work|school)|at (?:lunch|dinner|breakfast)(?:time)?` +
    `|(?:on|next|this|by) (?:${WEEKDAYS.join('|')})` +
    `|(?:on|in|by) (?:january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)` +
    `|(?:on|in|by) may \\d|on the \\d+(?:st|nd|rd|th)?)\\b`,
  'i'
)

function leftoverProblem(text: string): Unclear | null {
  if (RECURRING_RE.test(text)) return 'recurring'
  if (VAGUE_RE.test(text)) return 'vague'
  return null
}

// --- The utterance ----------------------------------------------------

const LEAD_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|um|uh|er|so|well|right|please|pls|and|also)[,\s]+)+/i
const POLITE_LEAD = /^(?:(?:can|could|would|will|shall) (?:you|ya|u) |just |i need you to |i want you to |i'd like you to )(?:please )?/i
const TRAILING = /(?:[,\s]+(?:please|pls|thanks|thank you|senti|sentinel|buddy|bro|mate|assistant))+$/i

/** Trimmed for matching, but in the speaker's own capitals — the task text is kept as said. */
function clean(raw: string): string {
  let text = raw.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  text = text.replace(/[.!?…,;:]+$/g, '')
  text = text.replace(LEAD_FILLERS, '').replace(POLITE_LEAD, '')
  text = text.replace(TRAILING, '').replace(/[.!?…,;:]+$/g, '')
  return text.trim()
}

const tidy = (text: string) => text.replace(/\s+/g, ' ').replace(/^[\s,;:.\-–—]+|[\s,;:.\-–—]+$/g, '').trim()
const without = (text: string, span: Found) => tidy(`${text.slice(0, span.start)} ${text.slice(span.end)}`)

const NOUN = '(?:reminders?|timers?|alarms?|countdowns?)'
const NOUNS = `${NOUN}(?: (?:and|or) ${NOUN})*`
const STATE = '(?:set|active|running|going|pending|left|on|coming up|scheduled|right now|now|today|at the moment|currently)'
const LIST_PATTERNS = [
  new RegExp(`^(?:what|which|how many) (?:other )?${NOUNS} (?:do i have|have i got|did i set|are there|are|is)(?: ${STATE})*$`),
  new RegExp(`^(?:what are|what's|whats|show(?: me)?|list|tell me|read(?: me| out)?|check|see|view|display|give me) (?:all )?(?:of )?(?:my |the |our |any )?(?:active |current |pending |upcoming |running )?${NOUNS}(?: ${STATE})*$`),
  new RegExp(`^(?:do i have|have i got|are there|is there|any|got)(?: any| a| an)?(?: active| current| pending| upcoming| running)? ${NOUNS}(?: ${STATE})*$`),
  new RegExp(`^(?:my |active |current |pending |upcoming )?${NOUNS}$`),
  /^how (?:much|long)(?: more)?(?: time)?(?: is| do i have| have i got|'s)? (?:left|remaining|to go) (?:on|for|in) (?:the|my|that) (?:\w+ ){0,3}(?:timer|countdown|alarm)$/,
  /^how (?:much|long)(?: more)?(?: time)? (?:is|does) (?:the|my|that) (?:\w+ ){0,3}(?:timer|countdown) (?:have |got )?(?:left|remaining|to go)$/,
]
const CANCEL_RE = new RegExp(
  `^(?:cancel|stop|delete|remove|clear|dismiss|kill|forget|scrap|drop|end|turn off|switch off|get rid of|never ?mind)(?: about)? ` +
    `(?:(all|every|both)(?: of)? )?(?:(?:my|the|that|this|those|these|our|a|an) )?(?:(.+?) )??(${NOUNS})` +
    `(?: (?:i set )?(?:to|for|about|called|named|that says|at|in) (.+))?$`
)
const QUERY_FILLER = /\b(?:active|current|running|pending|upcoming|existing|other|one|ones|the|my|a|an|to|for|about|of|i set|please)\b/g

function kindOf(nouns: string): ReminderKind | 'any' {
  const kinds = new Set<ReminderKind>()
  if (/reminder/.test(nouns)) kinds.add('reminder')
  if (/timer|countdown/.test(nouns)) kinds.add('timer')
  if (/alarm/.test(nouns)) kinds.add('alarm')
  return kinds.size === 1 ? [...kinds][0] : 'any'
}

function matchList(lower: string): ReminderCommand | null {
  if (!LIST_PATTERNS.some((p) => p.test(lower))) return null
  return { type: 'list', kind: kindOf(lower) }
}

function matchCancel(lower: string): ReminderCommand | null {
  const m = CANCEL_RE.exec(lower)
  if (!m) return null
  const [, every, before = '', nouns, after = ''] = m
  const command: Extract<ReminderCommand, { type: 'cancel' }> = { type: 'cancel', kind: kindOf(nouns), all: false, query: '' }
  let query = `${before} ${after}`.trim()

  const pick = /^(next|first|soonest|upcoming|last|latest|newest|most recent)$/.exec(before.trim())?.[1]
  if (pick) {
    command.pick = /^(?:last|latest|newest|most recent)$/.test(pick) ? 'last' : 'next'
    query = after.trim()
  }
  if (new RegExp(`^${DUR}$`, 'i').test(query)) {
    command.durationMs = durationMs(query)
    query = ''
  } else {
    const clock = CLOCK_ONLY_RE.exec(query)
    const time = clock && (clock.groups!.mer || clock.groups!.m || clock.groups!.named || after) ? clockOf(clock.groups!, null) : null
    if (time) {
      command.clock = time
      query = ''
    }
  }
  command.query = query.replace(QUERY_FILLER, ' ').replace(/\s+/g, ' ').trim()
  const specific = !!(command.query || command.durationMs || command.clock || command.pick)
  // "Cancel my reminders" means all of them; "cancel my reminder" means the one.
  command.all = !specific && (!!every || /s\b/.test(nouns))
  return command
}

const REMIND_RE =
  /^(?:(?<plain>remind me)|(?<made>(?:set|create|add|make|schedule|put|leave)(?: me)?(?: up)? (?:a|another|one more) reminder|(?:i need|i want|i'd like|give me) (?:a|another) reminder|reminder))\b[,:]?\s*(?<rest>.*)$/i
/** "Remind me what he said" is a question, not a reminder. */
const NOT_A_REMINDER = /^(?:what|how|who|whom|whose|why|where|which|whether)\b/i

function matchReminder(text: string): ReminderCommand | null {
  const m = REMIND_RE.exec(text)
  if (!m) return null
  const rest = m.groups!.rest.trim()
  if (NOT_A_REMINDER.test(rest)) return null
  // A bare "reminder ..." with nothing reminder-shaped after it is just a sentence.
  if (!m.groups!.plain && /^reminder\b/i.test(text) && !/^(?:to|that|about|for|in|at|tomorrow|tonight|today)\b/i.test(rest)) return null

  const made = m.groups!.made ? 'at-start' : false
  const times = findTimes(rest, { forDuration: made, forClock: made, bareDuration: false })
  // "Remind me of that song" is a question unless a time makes it a reminder.
  if (times.length === 0 && /^(?:of|again)\b/i.test(rest)) return null
  const unclear = (why: Unclear): ReminderCommand => ({ type: 'unclear', kind: 'reminder', why })
  if (times.length > 1) return unclear('two-times')
  // "Remind me again in ten minutes": "again" is not the thing to be reminded of.
  const task = (times.length ? without(rest, times[0]) : tidy(rest)).replace(/^again\b[\s,]*/i, '')
  const problem = leftoverProblem(task)
  if (problem) return unclear(problem)
  if (times.length === 0) return unclear('no-time')
  if (!times[0].when) return unclear('invalid-time')

  const linked = /^(to|that|about|for|of)\s+(.*)$/i.exec(task)
  const word = linked?.[1].toLowerCase()
  return {
    type: 'set',
    kind: 'reminder',
    text: tidy(linked ? linked[2] : task),
    link: !task ? '' : word === 'to' || word === 'that' ? word : 'about',
    when: times[0].when,
  }
}

const SET_VERB = "(?:set|start|create|make|add|put on|give me|i need|i want|i'd like|let's (?:set|start)|lets (?:set|start))"
const TIMER_SET_RE = new RegExp(`^${SET_VERB}(?: me)?(?: up)? (?:(?:a|an|another|the|my|one more) )?(.*?)\\b(timer|countdown|alarm)\\b(.*)$`, 'i')
const TIMER_BARE_RE = /^(?:(?:a|an) )?(.*?)\b(timer|countdown)\b(.*)$/i
const LABEL_INTRO = /\b(?:for|called|named|labelled|labeled|the|my|a|an|on|to|of|it)\b/gi
/** Words that mean there is a second request in there, which belongs to the model. */
const COMPOUND = /\b(?:and|then|also|but|remind|open|close|play|tell|when|if|so|because|until|while)\b/i

function matchTimer(text: string): ReminderCommand | null {
  const set = TIMER_SET_RE.exec(text)
  const m = set ?? TIMER_BARE_RE.exec(text)
  if (!m) return null
  const kind: ReminderKind = m[2].toLowerCase() === 'alarm' ? 'alarm' : 'timer'
  // "set a 10 minute timer", "set a pasta timer for 10 minutes": the words
  // either side of "timer" are the time and, optionally, a short name for it.
  const around = `${m[1].trim()} , ${m[3].trim()}`
  const times = findTimes(around, { forDuration: true, forClock: kind === 'alarm', bareDuration: true })
  const unclear = (why: Unclear): ReminderCommand | null => (set ? { type: 'unclear', kind, why } : null)

  const leftover = times.reduceRight((rest, span) => `${rest.slice(0, span.start)} , ${rest.slice(span.end)}`, around)
  if (COMPOUND.test(leftover)) return null
  const label = tidy(leftover.replace(LABEL_INTRO, ' ').replace(/[,;:]+/g, ' '))
  if (label.split(' ').filter(Boolean).length > 3) return null
  // Without "set a ...", it has to open like one: "timer for ...", "10 minute timer".
  if (!set && (tidy(m[1]) !== '' && !new RegExp(`^${DUR}$`, 'i').test(tidy(m[1])))) return null

  if (times.length > 1) return unclear('two-times')
  const problem = leftoverProblem(label)
  if (problem) return unclear(problem)
  if (times.length === 0) return unclear('no-time')
  if (!times[0].when) return unclear('invalid-time')
  return { type: 'set', kind, text: label, link: '', when: times[0].when }
}

const TIME_FIRST_RE =
  /^((?:in|at|after|around|tomorrow|tonight|today|this|on|next|later|every)\b[^,]{0,40}?),? (?:please )?(remind me\b.*)$/i

/**
 * Is this a request about reminders, timers or alarms? null means no — the
 * transcript goes on to everything else exactly as before.
 */
export function parseReminderCommand(raw: string): ReminderCommand | null {
  let text = clean(raw)
  if (!text) return null
  // "In 20 minutes, remind me to stretch": the time said first. Put it where
  // everything below expects it; it is still parsed, and refused, the same way.
  const timeFirst = TIME_FIRST_RE.exec(text)
  if (timeFirst) text = `${timeFirst[2]} ${timeFirst[1]}`
  const lower = text.toLowerCase()
  return matchList(lower) ?? matchCancel(lower) ?? matchReminder(text) ?? matchTimer(text)
}

/**
 * A time on its own — "in 20 minutes", "3pm tomorrow", "half an hour" — as
 * the model hands it over when it has done the listening instead.
 */
export function parseWhenPhrase(raw: string): WhenSpec | null {
  const text = clean(raw)
  if (!text) return null
  for (const candidate of [text, `at ${text}`]) {
    const times = findTimes(candidate, { forDuration: true, forClock: true, bareDuration: true })
    if (times.length !== 1 || !times[0].when) continue
    // Anything left over is something this did not understand: refuse it.
    if (without(candidate, times[0]) === '') return times[0].when
  }
  return null
}

// --- Meeting the clock ------------------------------------------------

export type WhenFailure =
  /** "Today at 3" when it is already 4. */
  | { reason: 'past' }
  /** "Tomorrow at 8" — morning or evening? */
  | { reason: 'ampm'; hour: number }
  | { reason: 'too-far' }
  | { reason: 'too-soon' }

export type Resolved = { ok: true; dueAt: number } | ({ ok: false } & WhenFailure)

const MIN_AHEAD_MS = 1000
const MAX_AHEAD_MS = 366 * 86_400_000
/** People are awake for a reminder from six in the morning. */
const WAKING_FROM = 6

/**
 * Turn what was said into a moment, against the real clock.
 *
 * An hour given without am/pm ("at 3") means the next time the clock shows it
 * during waking hours: at 1 PM that is 3 PM today, at 4 PM it is 3 PM
 * tomorrow, at 10 PM "at 9" is 9 the next morning. Where that still leaves two
 * honest readings — "tomorrow at 8" — it asks rather than picks one.
 */
export function resolveWhen(when: WhenSpec, now: number): Resolved {
  if (when.type === 'in') {
    if (!(when.ms >= MIN_AHEAD_MS)) return { ok: false, reason: 'too-soon' }
    if (when.ms > MAX_AHEAD_MS) return { ok: false, reason: 'too-far' }
    return { ok: true, dueAt: now + when.ms }
  }

  const today = new Date(now)
  const at = (offset: number, hour: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, hour, when.minute, 0, 0).getTime()
  const morning = when.hour % 12
  const evening = morning + 12
  const done = (dueAt: number): Resolved => (dueAt > now ? { ok: true, dueAt } : { ok: false, reason: 'past' })
  /** On a day that is not today, "at 3" is the afternoon and "at 12" is noon; "at 8" could be either. */
  const onAnotherDay = (offset: number): Resolved => {
    if (when.certain) return done(at(offset, when.hour))
    if (when.hour === 12 || when.hour < WAKING_FROM) return done(at(offset, evening))
    return { ok: false, reason: 'ampm', hour: when.hour }
  }
  const soonest = (offsets: number[]): Resolved => {
    const hours = when.certain ? [when.hour] : [morning, evening].filter((h) => h >= WAKING_FROM)
    const upcoming = offsets.flatMap((offset) => hours.map((hour) => at(offset, hour))).filter((t) => t > now)
    return upcoming.length ? { ok: true, dueAt: Math.min(...upcoming) } : { ok: false, reason: 'past' }
  }

  switch (when.day.type) {
    case 'unset':
      return soonest([0, 1])
    case 'today':
      return soonest([0])
    case 'tonight': {
      // The small hours of "tonight" are after midnight.
      if (when.certain) return done(at(when.hour < 5 ? 1 : 0, when.hour))
      if (when.hour === 12) return done(at(1, 0))
      return done(when.hour < 5 ? at(1, when.hour) : at(0, evening))
    }
    case 'tomorrow':
      return onAnotherDay(1)
    case 'weekday': {
      const ahead = (when.day.weekday - today.getDay() + 7) % 7
      if (ahead !== 0) return onAnotherDay(ahead)
      // Said on the day itself: later today if that is still to come, else next week.
      if (when.day.next) return onAnotherDay(7)
      const laterToday = soonest([0])
      return laterToday.ok ? laterToday : onAnotherDay(7)
    }
  }
}
