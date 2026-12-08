import React, { useId, useState } from 'react'
import { useSettingsStore } from '../../state/settingsStore'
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
    <li className="space-y-1 rounded-lg border border-white/10 p-3">
      {Number.isFinite(timestamp.getTime()) && (
        <time className="text-white/65" dateTime={timestamp.toISOString()}>{timestamp.toLocaleString()}</time>
      )}
      <p id={textId} className="break-words text-white">{entry.text}</p>
      <p className="break-words">Reason: {entry.reason}</p>
      <button type="button" aria-describedby={textId} disabled={status === 'pending'}
        onClick={() => void act()}
        className="rounded-full border border-white/20 px-3 py-1 hover:bg-white/10 disabled:opacity-50">
        {entry.memoryId ? (status === 'pending' ? 'Undoing…' : 'Undo') : 'Dismiss'}
      </button>
      {status === 'failed' && <p role="alert">Couldn’t undo this memory. Try again.</p>}
    </li>
  )
}

export default function ProactiveControls({ onMemoryUndone }: ProactiveControlsProps) {
  const quietHours = useSettingsStore((s) => s.quietHours)
  const setQuietHours = useSettingsStore((s) => s.setQuietHours)
  const saveFailed = useSettingsStore((s) => s.proactivePolicySaveFailed)
  const entries = useProactiveLogStore((s) => s.entries)
  const historyId = useId()

  return (
    <div className="mt-3 space-y-3 border-t border-white/10 pt-3 text-xs text-white/80">
      {saveFailed && (
        <div className="space-y-2 text-amber-200">
          <p role="alert">
            Your proactive settings couldn’t be saved reliably. Proactive assistance is off for this session.
            An older setting may return after restart.
          </p>
          <button type="button" onClick={() => useSettingsStore.getState().setPermissions({ proactive: false })}
            className="rounded-full border border-white/20 px-3 py-1 hover:bg-white/10">
            Retry saving with proactive assistance off
          </button>
        </div>
      )}
      <fieldset className="space-y-2">
        <legend className="font-semibold text-white">Quiet hours (local time)</legend>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={quietHours.enabled}
            onChange={(e) => setQuietHours({ enabled: e.currentTarget.checked })} />
          Use quiet hours
        </label>
        <div className="flex flex-wrap gap-3">
          {(['start', 'end'] as const).map((field) => (
            <label key={field} className="flex items-center gap-2">
              {field === 'start' ? 'Start' : 'End'}
              <input type="time" value={quietHours[field]}
                onChange={(e) => {
                  const value = e.currentTarget.value
                  if (value) setQuietHours({ [field]: value })
                }}
                className="rounded-md border border-white/15 bg-white/5 px-2 py-1 [color-scheme:dark]" />
            </label>
          ))}
        </div>
        <p>
          Quiet hours pause automatic observation, learning, and suggestions, and skip the startup greeting.
          Sentinel still replies when you ask. Use matching start and end times for quiet hours all day.
        </p>
      </fieldset>

      <div className="space-y-1 border-t border-white/10 pt-3">
        <h5 id={historyId} className="font-semibold text-white">Recent proactive activity</h5>
        <p>This history stays on this device: up to {PROACTIVE_LOG_LIMIT} entries, newest first.</p>
        {entries.length > 0 ? (
          <ol aria-labelledby={historyId} tabIndex={0}
            className="max-h-72 space-y-2 overflow-y-auto rounded-lg pr-1 focus-visible:outline-accent">
            {entries.map((entry) => (
              <ActivityRow key={entry.id} entry={entry} onMemoryUndone={onMemoryUndone} />
            ))}
          </ol>
        ) : <p>No proactive activity to show.</p>}
      </div>
    </div>
  )
}
