import React, { useEffect, useId, useState } from 'react'
import {
  FOCUS_MODE_NOTICE,
  localDateKey,
  proactivePauseReasons,
  useSettingsStore,
} from '../../state/settingsStore'
import { PROACTIVE_LOG_LIMIT, useProactiveLogStore, type ProactiveLogEntry } from '../../state/proactiveLogStore'

interface ProactiveControlsProps {
  onMemoryUndone: (memoryId: string) => void
}

function ActivityRow({ entry, onMemoryUndone }: ProactiveControlsProps & { entry: ProactiveLogEntry }) {
  const textId = useId()
  const timestamp = new Date(entry.at)
  const [status, setStatus] = useState<'idle' | 'pending' | 'failed'>('idle')

  const act = async () => {
    const { dismiss, undo } = useProactiveLogStore.getState()
    if (!entry.memoryId) {
      dismiss(entry.id)
      return
    }
    if (status === 'pending') return
    setStatus('pending')
    try {
      if (await undo(entry.id)) onMemoryUndone(entry.memoryId)
      else setStatus('failed')
    } catch {
      setStatus('failed')
    }
  }

  return (
    <li className="ds-well space-y-1.5 p-3">
      {Number.isFinite(timestamp.getTime()) && (
        <time className="font-mono text-[0.7rem] text-muted" dateTime={timestamp.toISOString()}>
          {timestamp.toLocaleString()}
        </time>
      )}
      <p id={textId} className="break-words text-primary">
        {entry.text}
      </p>
      <p className="break-words text-secondary">Reason: {entry.reason}</p>
      <button
        type="button"
        aria-describedby={textId}
        disabled={status === 'pending'}
        onClick={() => void act()}
        className="ds-btn ds-btn-secondary ds-btn-sm"
      >
        {entry.memoryId ? (status === 'pending' ? 'Undoing…' : 'Undo') : 'Dismiss'}
      </button>
      {status === 'failed' && (
        <p role="alert" className="text-status-danger-ink">
          Couldn’t undo this memory. Try again.
        </p>
      )}
    </li>
  )
}

/**
 * Why Sentinel is or isn't acting on its own right now. "Paused" alone would
 * leave the user guessing which of three very different things to change — a
 * switch they turned off, a schedule they set, or a fullscreen window they
 * simply close — so every condition that holds is named, not just the first.
 */
function ProactiveStatus() {
  const permissions = useSettingsStore((s) => s.permissions)
  const quietHours = useSettingsStore((s) => s.quietHours)
  const focusMode = useSettingsStore((s) => s.focusMode)
  const [now, setNow] = useState(() => new Date())

  // Quiet hours begin and end on the clock, with no event to hang a render on.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(id)
  }, [])

  const reasons = proactivePauseReasons({ permissions, quietHours, focusMode }, now)

  return (
    <div data-testid="proactive-status" className="space-y-1.5">
      <div className="flex items-start gap-2">
        <span className="shrink-0 text-muted">Status:</span>
        {reasons.length === 0 ? (
          <span className="font-medium text-status-success-ink">Active — Sentinel may speak first.</span>
        ) : (
          <div className="space-y-1">
            <span className="font-medium text-status-warning-ink">Paused</span>
            <ul aria-label="Why proactive assistance is paused" className="space-y-1">
              {reasons.map((reason) => (
                <li key={reason.kind} data-testid={`proactive-pause-${reason.kind}`}>
                  <span className="font-medium text-primary">{reason.label}:</span> {reason.detail}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {focusMode.reason !== null && <p className="text-muted">{FOCUS_MODE_NOTICE}</p>}
    </div>
  )
}

export default function ProactiveControls({ onMemoryUndone }: ProactiveControlsProps) {
  const proactiveOn = useSettingsStore((s) => s.permissions.proactive)
  const quietHours = useSettingsStore((s) => s.quietHours)
  const setQuietHours = useSettingsStore((s) => s.setQuietHours)
  const dailyBriefing = useSettingsStore((s) => s.dailyBriefing)
  const setDailyBriefing = useSettingsStore((s) => s.setDailyBriefing)
  const skipDailyBriefingToday = useSettingsStore((s) => s.skipDailyBriefingToday)
  const resumeDailyBriefingToday = useSettingsStore((s) => s.resumeDailyBriefingToday)
  const saveFailed = useSettingsStore((s) => s.proactivePolicySaveFailed)
  const entries = useProactiveLogStore((s) => s.entries)
  const historyId = useId()

  const today = localDateKey()
  const skippedToday = dailyBriefing.skippedDate === today
  const deliveredToday = dailyBriefing.lastDeliveredDate === today
  const ranToday = dailyBriefing.lastRunDate === today || deliveredToday

  return (
    <div className="mt-3.5 space-y-3.5 border-t border-line-subtle pt-3.5 text-xs leading-relaxed text-secondary">
      <ProactiveStatus />
      {saveFailed && (
        <div className="ds-callout-warning space-y-2 p-3 text-status-warning-ink">
          <p role="alert">
            Your proactive settings couldn’t be saved reliably. Proactive assistance is off for this session.
            An older setting may return after restart.
          </p>
          <button
            type="button"
            onClick={() => useSettingsStore.getState().setPermissions({ proactive: false })}
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Retry saving with proactive assistance off
          </button>
        </div>
      )}
      <fieldset className="space-y-2.5">
        <legend className="font-semibold text-primary">Quiet hours (local time)</legend>
        <label className="flex items-center gap-2 text-primary">
          <input
            type="checkbox"
            checked={quietHours.enabled}
            onChange={(e) => setQuietHours({ enabled: e.currentTarget.checked })}
          />
          Use quiet hours
        </label>
        <div className="flex flex-wrap gap-3">
          {(['start', 'end'] as const).map((field) => (
            <label key={field} className="flex items-center gap-2 text-secondary">
              {field === 'start' ? 'Start' : 'End'}
              <input
                type="time"
                value={quietHours[field]}
                onChange={(e) => {
                  const value = e.currentTarget.value
                  if (value) setQuietHours({ [field]: value })
                }}
                className="ds-input w-auto px-2.5 py-1 text-xs [color-scheme:dark]"
              />
            </label>
          ))}
        </div>
        <p className="text-muted">
          Quiet hours pause automatic observation, learning, and suggestions, and skip the startup greeting.
          Sentinel still replies when you ask. Use matching start and end times for quiet hours all day.
        </p>
      </fieldset>

      <fieldset className="space-y-2.5 border-t border-line-subtle pt-3.5" data-testid="daily-briefing-controls">
        <legend className="font-semibold text-primary">Daily briefing (local time)</legend>
        <label className="flex items-center gap-2 text-primary">
          <input
            type="checkbox"
            checked={dailyBriefing.enabled}
            onChange={(e) => setDailyBriefing({ enabled: e.currentTarget.checked })}
          />
          Give me a daily briefing
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-secondary">
            Time
            <input
              type="time"
              aria-label="Daily briefing time"
              value={dailyBriefing.time}
              onChange={(e) => {
                const value = e.currentTarget.value
                if (value) setDailyBriefing({ time: value })
              }}
              className="ds-input w-auto px-2.5 py-1 text-xs [color-scheme:dark]"
            />
          </label>
          {dailyBriefing.enabled && (
            skippedToday ? (
              <button
                type="button"
                onClick={() => resumeDailyBriefingToday()}
                className="ds-btn ds-btn-secondary ds-btn-sm"
              >
                Include today’s briefing
              </button>
            ) : !ranToday ? (
              <button
                type="button"
                onClick={() => skipDailyBriefingToday()}
                className="ds-btn ds-btn-secondary ds-btn-sm"
              >
                Skip today’s briefing
              </button>
            ) : null
          )}
        </div>
        {dailyBriefing.enabled && !proactiveOn && (
          <p className="text-status-warning-ink">
            Paused while “Let Sentinel talk to me first” is off.
          </p>
        )}
        {dailyBriefing.enabled && proactiveOn && skippedToday && (
          <p className="text-secondary">
            Today’s briefing is skipped — resumes tomorrow at {dailyBriefing.time}.
          </p>
        )}
        {dailyBriefing.enabled && proactiveOn && !skippedToday && deliveredToday && (
          <p className="text-secondary">
            Delivered for today — next briefing tomorrow at {dailyBriefing.time}.
          </p>
        )}
        {dailyBriefing.enabled && proactiveOn && !skippedToday && !deliveredToday && ranToday && (
          <p className="text-secondary">
            Nothing needed reporting today — next check tomorrow at {dailyBriefing.time}.
          </p>
        )}
        <p className="text-muted">
          Off by default. Once a day, summarizes pending reminders, low disk space or a waiting update,
          and notable recent screen context (only when background screen watching is enabled). Skips
          silently when nothing needs your attention and stays quiet during quiet hours.
        </p>
      </fieldset>

      <div className="space-y-1.5 border-t border-line-subtle pt-3.5">
        <h5 id={historyId} className="font-semibold text-primary">
          Recent proactive activity
        </h5>
        <p className="text-muted">
          This history stays on this device: up to {PROACTIVE_LOG_LIMIT} entries, newest first.
        </p>
        {entries.length > 0 ? (
          <ol
            aria-labelledby={historyId}
            tabIndex={0}
            className="max-h-72 space-y-2 overflow-y-auto rounded-ds-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {entries.map((entry) => (
              <ActivityRow key={entry.id} entry={entry} onMemoryUndone={onMemoryUndone} />
            ))}
          </ol>
        ) : (
          <p className="text-muted">No proactive activity to show.</p>
        )}
      </div>
    </div>
  )
}
