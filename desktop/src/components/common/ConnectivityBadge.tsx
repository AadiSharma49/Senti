import React from 'react'
import { describeConnectivity, recheckConnectivity, useConnectivityStore } from '../../services/connectivity'
import type { ConnectivityMode } from '../../../../shared/connectivityTypes'

/**
 * Whether Sentinel is online, at a glance.
 *
 * Three states, told apart by shape and by word as well as by colour: a solid
 * dot (online), a half-filled one (limited — the server answers, the model
 * does not), and a struck-through ring (offline). The same glyph is used on
 * the orb, in its status line and in the Control Center header.
 */

const TONE: Record<ConnectivityMode, string> = {
  online: 'ds-badge-success',
  degraded: 'ds-badge-warning',
  offline: 'ds-badge-danger',
}

const INK: Record<ConnectivityMode, string> = {
  online: 'text-status-success',
  degraded: 'text-status-warning',
  offline: 'text-status-danger',
}

export function ConnectivityGlyph({ mode, size = 10 }: { mode: ConnectivityMode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 10 10"
      aria-hidden="true"
      className={`shrink-0 ${INK[mode]}`}
      fill="none"
      stroke="currentColor"
    >
      {mode === 'online' && <circle cx="5" cy="5" r="3.5" fill="currentColor" stroke="none" />}
      {mode === 'degraded' && (
        <>
          <circle cx="5" cy="5" r="3.6" strokeWidth="1.3" />
          <path d="M5 1.4a3.6 3.6 0 0 0 0 7.2Z" fill="currentColor" stroke="none" />
        </>
      )}
      {mode === 'offline' && (
        <>
          <circle cx="5" cy="5" r="3.6" strokeWidth="1.3" />
          <path d="M2.4 7.6 7.6 2.4" strokeWidth="1.3" strokeLinecap="round" />
        </>
      )}
    </svg>
  )
}

/** "Online" / "Limited · local only" / "Offline · local only". */
export function connectivityBadgeText(mode: ConnectivityMode, label: string): string {
  return mode === 'online' ? label : `${label} · local only`
}

/** A labelled pill — for the Control Center header and the orb's status line. */
export default function ConnectivityBadge({ className = '', testId = 'connectivity-indicator' }: { className?: string; testId?: string }) {
  const mode = useConnectivityStore((s) => s.mode)
  const cause = useConnectivityStore((s) => s.cause)
  const { label, detail } = describeConnectivity(mode, cause)
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid={testId}
      data-connectivity={mode}
      title={detail}
      className={`ds-badge ${TONE[mode]} ${className}`}
    >
      <ConnectivityGlyph mode={mode} />
      {connectivityBadgeText(mode, label)}
    </span>
  )
}

/**
 * The explanation, shown at the top of the Control Center only while Sentinel
 * is not fully online: what is unavailable, what still works, and a way to
 * check again without waiting for the next automatic look.
 */
export function ConnectivityNotice() {
  const mode = useConnectivityStore((s) => s.mode)
  const cause = useConnectivityStore((s) => s.cause)
  const checking = useConnectivityStore((s) => s.checking)
  if (mode === 'online') return null
  const { label, detail } = describeConnectivity(mode, cause)
  return (
    <section
      data-testid="connectivity-notice"
      data-connectivity={mode}
      aria-labelledby="connectivity-notice-title"
      className={`${mode === 'offline' ? 'ds-callout-danger' : 'ds-callout-warning'} flex flex-wrap items-center justify-between gap-3 p-4`}
    >
      <div className="min-w-0 flex-1">
        <h4 id="connectivity-notice-title" className="flex items-center gap-2 text-sm font-semibold text-primary">
          <ConnectivityGlyph mode={mode} size={12} />
          {mode === 'offline' ? `${label} — running on this PC only` : `${label} — the assistant service is unavailable`}
        </h4>
        <p className="mt-1 text-xs leading-relaxed text-secondary">{detail}</p>
      </div>
      <button
        type="button"
        onClick={() => void recheckConnectivity()}
        disabled={checking}
        className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
      >
        {checking ? 'Checking…' : 'Check again'}
      </button>
    </section>
  )
}
