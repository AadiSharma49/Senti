import { describe, it, expect } from 'vitest'
import { parseWake, parseDismiss } from '../wakeParse'

/**
 * The wake parser fails SILENTLY when it breaks — Sentinel simply doesn't answer,
 * and there's no error anywhere to notice. That's exactly the shape of bug
 * that costs days, so it's pinned here in both directions: what must wake it,
 * and what must never.
 */
describe('parseWake — addressed to Sentinel', () => {
  const wakes: [string, string][] = [
    ['hey sentinel', ''],
    ['sentinel', ''],
    ['hello', ''],
    ['wake up', ''],
    ['buddy', ''],
    ['wake up buddy', ''],
    ['Hey Sentinel, delete temporary files', 'delete temporary files'],
    ['hey sentinel can you hear me', 'can you hear me'],
    ['buddy clean my system', 'clean my system'],
    ['wake up buddy, open VS Code', 'open VS Code'],
    ['hello clean my system', 'clean my system'],
    ['hey sentinel buddy lock my pc', 'lock my pc'],
    ['yo centennial turn it up', 'turn it up'],
  ]

  it.each(wakes)('wakes on %j', (input, command) => {
    const r = parseWake(input)
    expect(r.woke).toBe(true)
    expect(r.command).toBe(command)
  })

  it('keeps apostrophes and case in the command', () => {
    // The command is sliced from the ORIGINAL text, so "what's" must survive
    // the lowercase/strip pass used for matching.
    const r = parseWake("Okay Sentinel, what's my RAM usage?")
    expect(r.command).toBe("what's my RAM usage?")
  })
})

describe('parseWake — bare commands need no wake word', () => {
  /**
   * The command keeps its politeness. "Can you open Chrome" is stepped over
   * only far enough to SEE the verb; the assistant reads the whole phrase
   * fine, and trimming it risks mangling sentences that were never orders.
   */
  const commands: [string, string][] = [
    ['open chrome', 'open chrome'],
    ['Can you open Chrome?', 'Can you open Chrome?'],
    ['could you clean my system', 'could you clean my system'],
    ['i want you to open chrome', 'i want you to open chrome'],
    ['mute', 'mute'],
    ['close spotify', 'close spotify'],
    ['pull up youtube', 'pull up youtube'],
    ['read my active file', 'read my active file'],
    ['Can you run my tests?', 'Can you run my tests?'],
    ['Hey Senti, list workspace files', 'list workspace files'],
    ['give me my briefing', 'give me my briefing'],
    ['Can you give me my daily briefing?', 'Can you give me my daily briefing?'],
  ]

  it.each(commands)('runs %j directly', (input, command) => {
    const r = parseWake(input)
    expect(r.woke).toBe(true)
    expect(r.command).toBe(command)
  })

  it('does not eat politeness out of a real question', () => {
    // The regression that motivated this: "can you hear me" is a question,
    // not a command wrapped in politeness.
    expect(parseWake('hey sentinel can you hear me').command).toBe('can you hear me')
  })
})

describe('parseWake — things only ever said to a listener', () => {
  /**
   * The regression that motivated these: "can you hear me" is the first thing
   * anyone says to test an assistant, and it did nothing. Politeness
   * stripping reduced it to "hear me", which isn't a command verb, so Sentinel
   * stayed silent while the Control Center displayed the exact words it had
   * just heard back at the user.
   */
  const addressed = [
    'can you hear me',
    'do you hear me',
    'can u hear me',
    'are you listening',
    'you awake',
    'are you working',
  ]

  it.each(addressed)('wakes on %j', (input) => {
    expect(parseWake(input).woke).toBe(true)
  })

  it('passes the phrase through so Sentinel can answer it', () => {
    // Not an empty command: "can you hear me" deserves "yeah, loud and clear",
    // not an expectant silence waiting for orders.
    expect(parseWake('can you hear me').command).toBe('can you hear me')
  })
})

describe('parseWake — the name at the end', () => {
  it.each([
    ['open chrome sentinel', 'open chrome'],
    ['can you hear me sentinel', 'can you hear me sentinel'],
  ])('accepts %j', (input, command) => {
    const r = parseWake(input)
    expect(r.woke).toBe(true)
    expect(r.command).toBe(command)
  })

  it('still ignores talk ABOUT Sentinel', () => {
    // The name is in there, but not as an address — this is a sentence to
    // another person, and answering it would be eavesdropping.
    expect(parseWake('tell Sentinel I said hi').woke).toBe(false)
    expect(parseWake('I was telling my friend about Sentinel yesterday').woke).toBe(false)
  })
})

describe('parseWake — must stay quiet', () => {
  /**
   * Every one of these would make Sentinel answer a conversation it wasn't part
   * of. The homophones matter most: "sentimental" and "centennial" are real
   * words that Whisper produces when it mishears the name.
   */
  const silent = [
    'how are you doing',
    'what time is it',
    'send it to me later',
    'that old photo felt very sentimental to him',
    'the centennial celebration was long',
    'set me up with a meeting',
    'can you send it over',
    'hello how are you',
    'so um I was thinking',
    'okay',
    'tell Sentinel I said hi',
    'i think we should open a new office',
    'read my book',
    'run to the store',
    'the briefing went well',
    'give me a minute',
    '',
    '   ',
  ]

  it.each(silent)('ignores %j', (input) => {
    expect(parseWake(input).woke).toBe(false)
  })
})

describe('parseWake — a screenshot is only ever asked of a machine', () => {
  const asks: [string, string][] = [
    ['take a screenshot', 'take a screenshot'],
    ['Take a screenshot?', 'Take a screenshot?'],
    ['grab my screen', 'grab my screen'],
    ['screenshot this', 'screenshot this'],
    ['capture the screen', 'capture the screen'],
    ['can you take a screenshot of my screen', 'can you take a screenshot of my screen'],
  ]

  it.each(asks)('runs %j directly', (input, command) => {
    const r = parseWake(input)
    expect(r.woke).toBe(true)
    expect(r.command).toBe(command)
  })

  it('does not mistake talk ABOUT a screen for a request to capture one', () => {
    for (const talk of [
      'my screen is frozen',
      'how do I take a screenshot',
      'where do screenshots go',
      'can you see my screen',
      'take a screenshot and email it to John',
      'grab me a coffee',
      'capture the flag',
      'take a picture of the dog',
    ]) {
      expect(parseWake(talk).woke, talk).toBe(false)
    }
  })
})

describe('parseWake — a timer or a timed reminder is an order', () => {
  const orders: [string, string][] = [
    ['set a timer for 10 minutes', 'set a timer for 10 minutes'],
    ['Set a timer for 10 minutes.', 'Set a timer for 10 minutes.'],
    ['10 minute timer', '10 minute timer'],
    ['remind me to take a break in 20 minutes', 'remind me to take a break in 20 minutes'],
    ['remind me at 3pm to call Xavier', 'remind me at 3pm to call Xavier'],
    ['in 20 minutes remind me to stretch', 'in 20 minutes remind me to stretch'],
    ['can you remind me in an hour to call mom', 'can you remind me in an hour to call mom'],
    ['set an alarm for 7am', 'set an alarm for 7am'],
    ['cancel the timer', 'cancel the timer'],
    ['stop the timer', 'stop the timer'],
    ['cancel my reminders', 'cancel my reminders'],
    // A timer asked for without a length still gets an answer ("how long?"), not silence.
    ['set a timer', 'set a timer'],
    ['Hey Senti, remind me in an hour to call mom', 'remind me in an hour to call mom'],
  ]

  it.each(orders)('runs %j directly', (input, command) => {
    const r = parseWake(input)
    expect(r.woke).toBe(true)
    expect(r.command).toBe(command)
  })

  it('still needs the name for what you might be saying to someone else', () => {
    for (const talk of [
      // No time on it: this is how you ask the person next to you.
      'remind me to call Sam',
      'remind me later',
      'at the meeting remind me to mention the budget',
      // Questions and talk about reminders and timers.
      'remind me what he said',
      'what reminders do I have',
      'how much time is left on the timer',
      'the timer went off',
      'my alarm did not go off this morning',
      'how do I set a timer on my phone',
      // Reported speech and suggestions are not orders.
      'i told him to set a timer for 10 minutes',
      'she said remind me at 3pm to call',
      'we should set an alarm for 7am',
      'cancel my subscription',
    ]) {
      expect(parseWake(talk).woke, talk).toBe(false)
    }
  })

  it('answers the same things once it is named', () => {
    expect(parseWake('Senti, remind me to call Sam')).toEqual({ woke: true, command: 'remind me to call Sam' })
    expect(parseWake('hey sentinel what reminders do I have')).toEqual({ woke: true, command: 'what reminders do I have' })
  })

  it('does not take "stop the timer" for being told to go away', () => {
    expect(parseDismiss('stop the timer').dismissed).toBe(false)
    expect(parseDismiss('cancel the alarm').dismissed).toBe(false)
  })
})

describe('parseDismiss', () => {
  const shouldDismiss = [
    'close',
    'Close',
    'shut up',
    'shut it',
    'go away',
    'go to sleep',
    'hide',
    'disappear',
    'leave me alone',
    'stop listening',
    'stop',
    'be quiet',
    'quiet',
    'silence',
    'hush',
    'go hide',
    'go dormant',
    'go background',
    'get out',
    'dismiss',
    'leave me be',
    'let me work',
    'let me play',
    'let me be',
    'stop talking',
    'enough',
    'okay that is enough',
    'vanish',
  ]

  it.each(shouldDismiss)('dismisses on %j', (input) => {
    expect(parseDismiss(input).dismissed).toBe(true)
  })

  const shouldNotDismiss = [
    'hello',
    'how are you',
    'I will close this later',
    'close the door slowly',
    'I want to hide the files',
    'stop by the store',
    'let me think about it',
    'go for a walk',
    '',
    '   ',
  ]

  it.each(shouldNotDismiss)('does not dismiss on %j', (input) => {
    expect(parseDismiss(input).dismissed).toBe(false)
  })
})
