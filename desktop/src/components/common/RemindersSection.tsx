import { memo, useEffect, useState } from 'react'
import {
  describeMoment,
  describeRemaining,
  reminderLabel,
  type Reminder,
  type ReminderKind,
} from '../../../../shared/reminderTypes'
import { useReminderStore } from '../../state/reminderStore'

/**
 * "Reminders & timers" — everything Sentinel has been asked to remind you of
 * and has not yet, soonest first, each with a Cancel. They are kept by the
 * main process in a file, so this list is the same after a restart; the
 * countdown here is only a display of it.
 */

const KIND_LABEL: Record<ReminderKind, string> = { reminder: 'Reminder', timer: 'Timer', alarm: 'Alarm' }

/** "in 19 minutes · at 3:00 PM" — how long is left, and the moment it is for. */
export function dueLine(reminder: Reminder, now: number): string {
  const left = reminder.dueAt - now
  const moment = describeMoment(reminder.dueAt, now)
  return left <= 0 ? `due now · ${moment}` : `in ${describeRemaining(left)} · ${moment}`
}

export interface RemindersListProps {
  reminders: Reminder[]
  now: number
  onCancel: (id: string) => void
  /** Ids whose cancel is in flight. */
  cancelling?: ReadonlySet<string>
  error?: string
}

export function RemindersList({ reminders, now, onCancel, cancelling, error }: RemindersListProps) {
  return (
    <section aria-labelledby="sentinel-reminders-title" data-testid="reminders-section" className="ds-card p-5">
      <div className="mb-3.5">
        <h4 id="sentinel-reminders-title" className="section-title">
          Reminders &amp; timers
        </h4>
        <p className="section-sub mt-1">
          What Sentinel will remind you of. Each one shows a notification and, when it&apos;s allowed
          to speak first, says it aloud — even with this window closed. They&apos;re kept through a
          restart.
        </p>
      </div>

      {error && (
        <div role="alert" data-testid="reminders-error" className="mb-2.5 text-xs text-status-danger-ink">
          {error}
        </div>
      )}

      {reminders.length === 0 ? (
        <div
          data-testid="reminders-empty"
          className="ds-well border-dashed p-4 text-xs leading-relaxed text-secondary"
        >
          Nothing pending. Say &ldquo;remind me to take a break in 20 minutes&rdquo;, &ldquo;set a timer
          for 10 minutes&rdquo; or &ldquo;remind me at 3 PM to call Sam&rdquo;.
        </div>
      ) : (
        <div className="grid gap-2">
          {reminders.map((reminder) => (
            <div
              key={reminder.id}
              data-testid="reminder-item"
              data-reminder-id={reminder.id}
              className="ds-well flex items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-primary" data-testid="reminder-text">
                  {reminderLabel(reminder)}
                </p>
                <p className="mt-0.5 font-mono text-xs tabular-nums text-muted" data-testid="reminder-due">
                  {KIND_LABEL[reminder.kind]} · {dueLine(reminder, now)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onCancel(reminder.id)}
                disabled={cancelling?.has(reminder.id)}
                data-testid="reminder-cancel"
                aria-label={`Cancel ${KIND_LABEL[reminder.kind].toLowerCase()}: ${reminderLabel(reminder)}`}
                className="ds-btn ds-btn-danger ds-btn-sm shrink-0"
              >
                Cancel
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** Tick often enough for a running timer to count down; idle when there is nothing to count. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function RemindersSection() {
  const pending = useReminderStore((s) => s.pending)
  const now = useNow(pending.length > 0)
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState('')

  // Opened later than the list last changed? Ask main again rather than trust the mirror.
  useEffect(() => {
    void useReminderStore.getState().refresh()
  }, [])

  const cancel = async (id: string) => {
    setError('')
    setCancelling((ids) => new Set(ids).add(id))
    const ok = await useReminderStore.getState().cancel(id)
    setCancelling((ids) => {
      const next = new Set(ids)
      next.delete(id)
      return next
    })
    // Still listed after a refresh means it really was not cancelled.
    if (!ok && useReminderStore.getState().pending.some((r) => r.id === id)) {
      setError("Couldn't cancel that one. Try again.")
    }
  }

  return (
    <RemindersList
      reminders={pending}
      now={now}
      onCancel={(id) => void cancel(id)}
      cancelling={cancelling}
      error={error}
    />
  )
}

export default memo(RemindersSection)
