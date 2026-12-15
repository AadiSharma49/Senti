import React from 'react'
import { permissionInfo, togglePermission } from '../../services/permissionCatalog'
import { FOCUS_MODE_NOTICE, useSettingsStore } from '../../state/settingsStore'

/**
 * The onboarding quiet-hours / focus-mode step.
 *
 * Both are defaults for the day ahead, and both reuse what already exists:
 * quiet hours go through `setQuietHours` (the same main-owned policy the
 * Control Center edits) and "talk to me first" is the existing `proactive`
 * permission. Focus mode has no switch to invent — it is detected
 * automatically, and this step only explains it.
 */
export default function QuietHoursStep() {
  const quietHours = useSettingsStore((s) => s.quietHours)
  const setQuietHours = useSettingsStore((s) => s.setQuietHours)
  const proactiveOn = useSettingsStore((s) => s.permissions.proactive)
  const proactive = permissionInfo('proactive')

  return (
    <div className="grid gap-4">
      <p className="text-sm leading-relaxed text-secondary">
        Sentinel can speak first — a heads-up when it notices something worth saying. Quiet hours
        and focus mode are how it knows when not to.
      </p>

      <div className="ds-card p-4" data-testid="onboarding-proactive">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-[0.9375rem] font-semibold text-primary">{proactive.title}</div>
            <div className="mt-1 text-xs leading-relaxed text-secondary">{proactive.what}</div>
          </div>
          <button
            onClick={() => togglePermission('proactive')}
            aria-pressed={proactiveOn}
            aria-label={proactive.title}
            className="ds-switch"
          >
            <span className="ds-switch-thumb" />
          </button>
        </div>
      </div>

      <fieldset className="ds-card space-y-2.5 p-4" data-testid="onboarding-quiet-hours">
        <legend className="font-semibold text-primary">Quiet hours (local time)</legend>
        <label className="flex items-center gap-2 text-xs text-primary">
          <input
            type="checkbox"
            checked={quietHours.enabled}
            onChange={(e) => setQuietHours({ enabled: e.currentTarget.checked })}
          />
          Use quiet hours
        </label>
        <div className="flex flex-wrap gap-3">
          {(['start', 'end'] as const).map((field) => (
            <label key={field} className="flex items-center gap-2 text-xs text-secondary">
              {field === 'start' ? 'Start' : 'End'}
              <input
                type="time"
                aria-label={field === 'start' ? 'Quiet hours start' : 'Quiet hours end'}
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
        <p className="text-xs leading-relaxed text-muted">
          Quiet hours pause automatic observation, learning, suggestions and the daily briefing.
          Sentinel still answers when you ask. Use matching start and end times for quiet hours all
          day.
        </p>
      </fieldset>

      <div className="ds-well p-4 text-xs leading-relaxed text-secondary" data-testid="onboarding-focus-mode">
        <div className="font-semibold text-primary">Focus mode is automatic</div>
        <p className="mt-1 text-muted">{FOCUS_MODE_NOTICE}</p>
        <p className="mt-1 text-muted">
          There is nothing to switch on: it is detected from the foreground window. Turning off “Let
          Sentinel talk to me first” above stops focus mode too.
        </p>
      </div>
    </div>
  )
}
