import { useEffect, useState } from 'react'
import { onControlledChange, endControlSession } from '../../services/remoteHost'

/**
 * Shown the whole time another machine is driving this one.
 *
 * Someone operating your computer must never be a silent state, so this is
 * loud and always on top — and its button ends the session immediately.
 * Whoever is physically at the machine always outranks whoever is remote.
 */
export default function ControlledBanner() {
  const [controlled, setControlled] = useState(false)
  useEffect(() => onControlledChange(setControlled), [])

  if (!controlled) return null

  return (
    <div
      role="alert"
      className="fixed left-1/2 top-3 z-[80] flex -translate-x-1/2 items-center gap-3 rounded-full border border-status-warning/55 bg-bg-panel px-4 py-2 text-sm font-medium text-primary shadow-ds-elevated backdrop-blur-md"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <span aria-hidden="true" className="relative flex h-2.5 w-2.5">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-warning opacity-75" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-status-warning" />
      </span>
      Someone is controlling this PC remotely
      <button
        type="button"
        onClick={() => void endControlSession()}
        aria-label="Stop remote control"
        className="rounded-full border border-status-danger/45 bg-status-danger/15 px-3 py-1 text-xs font-semibold text-status-danger-ink transition hover:bg-status-danger/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        Stop
      </button>
    </div>
  )
}
