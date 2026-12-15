import React from 'react'
import { permissionInfo, togglePermission, type PermissionName } from '../../services/permissionCatalog'
import { useSettingsStore } from '../../state/settingsStore'

/**
 * The onboarding "optional features" step: screen awareness, the recent-changes
 * recap, clipboard sync and the daily briefing — each explained in plain
 * language and each switched with the SAME toggle the Control Center uses.
 *
 * Nothing here invents a flag. Screen and clipboard go through
 * `togglePermission` (so the screen coupling and the clipboard opt-in marker
 * behave exactly as they do later), and the briefing uses the existing
 * `dailyBriefing` settings. Recent changes has no switch on purpose: it is a
 * read-only summary of what is already on this PC, so there is nothing to
 * consent to and nothing to turn on.
 */

function Switch({ permission }: { permission: PermissionName }) {
  const on = useSettingsStore((s) => s.permissions[permission])
  const info = permissionInfo(permission)
  return (
    <button
      onClick={() => togglePermission(permission)}
      aria-pressed={on}
      aria-label={info.title}
      className="ds-switch"
    >
      <span className="ds-switch-thumb" />
    </button>
  )
}

function PermissionFeature({ permission }: { permission: PermissionName }) {
  const info = permissionInfo(permission)
  return (
    <div className="ds-card p-4" data-testid={`onboarding-feature-${permission}`}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[0.9375rem] font-semibold text-primary">{info.title}</div>
          <div className="mt-1 text-xs leading-relaxed text-secondary">{info.what}</div>
          <div className="mt-1 text-xs leading-relaxed text-muted">{info.why}</div>
          {info.requires && (
            <div className="mt-1.5 font-mono text-[0.65rem] uppercase tracking-[0.12em] text-muted">
              Also turns on “{permissionInfo(info.requires).title}”
            </div>
          )}
        </div>
        <Switch permission={permission} />
      </div>
    </div>
  )
}

function RecentChangesFeature() {
  return (
    <div className="ds-card p-4" data-testid="onboarding-feature-recent_changes">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[0.9375rem] font-semibold text-primary">Recent changes recap</div>
          <div className="mt-1 text-xs leading-relaxed text-secondary">
            Ask “what changed yesterday” — or let the daily briefing include it — and Sentinel reads
            back a short summary of the memories and reminders it already keeps on this PC.
          </div>
          <div className="mt-1 text-xs leading-relaxed text-muted">
            Read-only, and there is no switch to turn on: it reads the files already on this machine
            and never uploads them.
          </div>
        </div>
        <span className="ds-badge ds-badge-neutral shrink-0 font-mono uppercase tracking-[0.12em]">
          Always on
        </span>
      </div>
    </div>
  )
}

function DailyBriefingFeature() {
  const briefing = useSettingsStore((s) => s.dailyBriefing)
  const setDailyBriefing = useSettingsStore((s) => s.setDailyBriefing)
  const proactiveOn = useSettingsStore((s) => s.permissions.proactive)

  return (
    <div className="ds-card p-4" data-testid="onboarding-feature-daily_briefing">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[0.9375rem] font-semibold text-primary">Daily briefing</div>
          <div className="mt-1 text-xs leading-relaxed text-secondary">
            Once a day, a short spoken and on-screen summary: reminders due today, yesterday’s
            changes, quiet hours and focus mode for the day ahead. You can also ask “give me my
            briefing” at any time.
          </div>
          <div className="mt-1 text-xs leading-relaxed text-muted">
            Off by default. It never fires on its own while “Let Sentinel talk to me first” is off,
            during quiet hours, or in focus mode.
          </div>
        </div>
        <button
          onClick={() => setDailyBriefing({ enabled: !briefing.enabled })}
          aria-pressed={briefing.enabled}
          aria-label="Daily briefing"
          className="ds-switch"
        >
          <span className="ds-switch-thumb" />
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line-subtle pt-3">
        <label className="flex items-center gap-2 text-xs text-secondary">
          Time
          <input
            type="time"
            aria-label="Daily briefing time"
            value={briefing.time}
            onChange={(e) => {
              const value = e.currentTarget.value
              if (value) setDailyBriefing({ time: value })
            }}
            className="ds-input w-auto px-2.5 py-1 text-xs [color-scheme:dark]"
          />
        </label>
        {briefing.enabled && !proactiveOn && (
          <span className="text-xs text-status-warning-ink">
            Paused while “Let Sentinel talk to me first” is off.
          </span>
        )}
      </div>
    </div>
  )
}

export default function FeaturesStep() {
  return (
    <div>
      <p className="mb-2 text-sm leading-relaxed text-secondary">
        These are optional. Every one of them stays exactly as it is until you switch it on here,
        and the same switch is waiting for you in the Control Center if you change your mind.
      </p>
      <p className="mb-4 text-xs leading-relaxed text-muted">
        Nothing on this page starts anything by itself: the screen is only looked at when you ask
        (or watched in the background if you switch that on), and the clipboard is never read or
        uploaded until clipboard sync is on.
      </p>
      <div className="grid max-h-[46vh] gap-2.5 overflow-auto pr-1.5">
        <PermissionFeature permission="seeScreen" />
        <PermissionFeature permission="watchScreen" />
        <RecentChangesFeature />
        <PermissionFeature permission="clipboardSync" />
        <DailyBriefingFeature />
      </div>
    </div>
  )
}
