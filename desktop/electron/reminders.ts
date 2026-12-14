import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  REMINDER_KINDS,
  REMINDER_LIMIT,
  REMINDER_MAX_AHEAD_MS,
  REMINDER_TEXT_MAX,
  isReminder,
  type Reminder,
  type ReminderAddResult,
  type ReminderKind,
} from '../../shared/reminderTypes'

/**
 * Reminders and timers that survive the app.
 *
 * Everything pending lives in one small JSON file and is written through on
 * every change, so the in-memory timer is only ever a convenience: quit,
 * crash or reboot, and the next launch reads the file back and carries on. One
 * that came due while the app was closed fires as soon as it starts again
 * (flagged late, so the alert can say it was missed) instead of being dropped.
 *
 * It lives in the main process on purpose. The window can be hidden, minimised
 * or throttled; the tray process is what is always there.
 */

/**
 * Never sleep longer than this in one go. A timer armed for "3 PM" is measured
 * in elapsed milliseconds, which drift from the wall clock whenever the PC
 * sleeps or the clock is changed — so wake regularly and look at the real time.
 * It also keeps far-off reminders under setTimeout's 24.8-day ceiling.
 */
const MAX_SLEEP_MS = 30_000

type TimerHandle = ReturnType<typeof setTimeout>

export interface ReminderSchedulerOptions {
  file: () => string
  /** A reminder has come due. Called once per reminder, after which it is gone. */
  onDue: (reminder: Reminder, lateMs: number) => void
  /** The pending list changed (added, cancelled or fired). */
  onChange?: (pending: Reminder[]) => void
  now?: () => number
}

const byDueTime = (a: Reminder, b: Reminder) => a.dueAt - b.dueAt || a.createdAt - b.createdAt

export class ReminderScheduler {
  private pending: Reminder[] = []
  private timer: TimerHandle | null = null
  private started = false
  private loaded = false
  private readonly now: () => number

  constructor(private readonly options: ReminderSchedulerOptions) {
    this.now = options.now ?? Date.now
  }

  /** Read what was pending when the app last ran, fire anything overdue, arm the rest. */
  start(): void {
    if (this.started) return
    this.started = true
    this.restore()
    this.check()
  }

  /** Stop the clock. Nothing is forgotten: the file still holds every pending one. */
  stop(): void {
    this.started = false
    this.disarm()
  }

  list(): Reminder[] {
    this.restore()
    return this.pending.map((r) => ({ ...r }))
  }

  add(input: unknown): ReminderAddResult {
    this.restore()
    const request = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const { kind, dueAt, durationMs } = request
    const text = typeof request.text === 'string' ? request.text.replace(/\s+/g, ' ').trim() : null
    if (!REMINDER_KINDS.includes(kind as ReminderKind) || text === null || text.length > REMINDER_TEXT_MAX) {
      return { ok: false, reason: 'invalid' }
    }
    if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return { ok: false, reason: 'invalid' }
    if (durationMs !== undefined && !(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0)) {
      return { ok: false, reason: 'invalid' }
    }
    const now = this.now()
    // The renderer worked the time out a moment ago; a time that is already
    // behind us was never a valid request and must not fire the instant it lands.
    if (dueAt <= now) return { ok: false, reason: 'past' }
    if (dueAt - now > REMINDER_MAX_AHEAD_MS) return { ok: false, reason: 'too-far' }
    if (this.pending.length >= REMINDER_LIMIT) return { ok: false, reason: 'full' }

    const reminder: Reminder = {
      id: randomUUID(),
      kind: kind as ReminderKind,
      text,
      dueAt: Math.round(dueAt),
      createdAt: now,
      ...(durationMs !== undefined ? { durationMs: Math.round(durationMs as number) } : {}),
    }
    const next = [...this.pending, reminder].sort(byDueTime)
    // Saved first: never confirm a reminder that would not survive a restart.
    try { this.save(next) } catch { return { ok: false, reason: 'storage' } }
    this.pending = next
    this.changed()
    this.arm()
    return { ok: true, reminder: { ...reminder } }
  }

  /** Cancel one before it fires. Returns it, or null when there is no such reminder. */
  cancel(id: unknown): Reminder | null {
    this.restore()
    const found = typeof id === 'string' ? this.pending.find((r) => r.id === id) : undefined
    if (!found) return null
    // Gone from memory first, so it cannot fire in this session whatever the disk does.
    this.pending = this.pending.filter((r) => r !== found)
    this.persist()
    this.changed()
    this.arm()
    return { ...found }
  }

  /**
   * Replace the whole pending list — used by a backup restore, and to put the
   * previous list back if one fails. Saved first, so a list that cannot be
   * written leaves both memory and the clock untouched; the caller rolls back
   * on the thrown error.
   */
  replaceAll(list: unknown): void {
    this.restore()
    if (!Array.isArray(list)) throw new Error('Invalid reminder list')
    const seen = new Set<string>()
    const next = list
      .filter((r): r is Reminder => isReminder(r) && !seen.has(r.id) && !!seen.add(r.id))
      .slice(0, REMINDER_LIMIT)
      .sort(byDueTime)
    this.save(next)
    this.pending = next
    this.changed()
    this.arm()
  }

  /** Fire everything that is due by the real clock, then sleep until the next one. */
  check(): void {
    if (!this.started) return
    const now = this.now()
    const due = this.pending.filter((r) => r.dueAt <= now).sort(byDueTime)
    if (due.length) {
      this.pending = this.pending.filter((r) => r.dueAt > now)
      for (const reminder of due) {
        try { this.options.onDue({ ...reminder }, Math.max(0, now - reminder.dueAt)) }
        catch (err) { console.error('[Reminders] Alert failed:', err) }
      }
      // After the alert, not before: a crash in between repeats a reminder on
      // the next launch, which is the right way round — never a lost one.
      this.persist()
      this.changed()
    }
    this.arm()
  }

  private arm(): void {
    this.disarm()
    if (!this.started || this.pending.length === 0) return
    const wait = Math.min(Math.max(0, this.pending[0].dueAt - this.now()), MAX_SLEEP_MS)
    this.timer = setTimeout(() => {
      this.timer = null
      this.check()
    }, wait)
    // Never the reason the process stays alive.
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private disarm(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  private changed(): void {
    try { this.options.onChange?.(this.list()) }
    catch (err) { console.error('[Reminders] Change listener failed:', err) }
  }

  /** The file is read once; after that memory and disk are kept in step by every change. */
  private restore(): void {
    if (this.loaded) return
    this.loaded = true
    this.pending = this.load()
  }

  private load(): Reminder[] {
    try {
      const parsed = JSON.parse(readFileSync(this.options.file(), 'utf8'))
      if (!Array.isArray(parsed)) return []
      // A hand-edited or damaged entry is dropped on its own; the rest still fire.
      const seen = new Set<string>()
      return parsed
        .filter((r): r is Reminder => isReminder(r) && !seen.has(r.id) && !!seen.add(r.id))
        .slice(0, REMINDER_LIMIT)
        .sort(byDueTime)
    } catch {
      return []
    }
  }

  private save(list: Reminder[]): void {
    const file = this.options.file()
    const tmp = file + '.tmp'
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(tmp, JSON.stringify(list))
      renameSync(tmp, file)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
      throw err
    }
  }

  private persist(): void {
    try { this.save(this.pending) }
    catch (err) { console.error('[Reminders] Could not save:', err) }
  }
}
