import React, { useEffect, useRef } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'

/**
 * Interactive consent prompt shown before Sentinel executes a state-changing
 * desktop action while `confirmActions` is enabled.
 *
 * Focus lands on "Deny" when opened (matching DevicesManager's destructive
 * confirmation pattern) so a stray Enter or Space press cannot approve an
 * action unintentionally, and Escape always cancels.
 */
export default function ActionConfirmationModal() {
  const pending = useActionConfirmStore((s) => s.pending)
  const queueLength = useActionConfirmStore((s) => s.queueLength)
  const approve = useActionConfirmStore((s) => s.approveCurrent)
  const deny = useActionConfirmStore((s) => s.denyCurrent)
  const denyRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!pending) return
    denyRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        deny()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pending, deny])

  if (!pending) return null

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      style={{ pointerEvents: 'auto' }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="senti-action-confirm-title"
        aria-describedby="senti-action-confirm-desc"
        data-testid="action-confirmation-modal"
        className="ds-shell w-full max-w-sm border-line-accent p-5 text-primary"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="ds-eyebrow">Confirm desktop action</span>
          <span className="ds-badge ds-badge-neutral font-mono uppercase tracking-[0.1em]">
            {pending.source === 'remote' ? 'From remote' : 'Voice'}
          </span>
        </div>

        <h3 id="senti-action-confirm-title" className="mt-2.5 font-display text-base font-semibold text-primary">
          {pending.label}
        </h3>

        <p id="senti-action-confirm-desc" className="mt-1.5 text-sm leading-relaxed text-secondary">
          {pending.summary}
        </p>

        {pending.target && (
          <div className="ds-well mt-3 px-3 py-2 text-xs text-secondary">
            <span className="text-muted">Target: </span>
            <code className="break-all font-mono text-accent">{pending.target}</code>
          </div>
        )}

        {queueLength > 1 && (
          <p className="mt-2 font-mono text-xs text-muted">
            +{queueLength - 1} more pending request{queueLength - 1 === 1 ? '' : 's'}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            ref={denyRef}
            type="button"
            onClick={deny}
            data-testid="action-confirm-deny"
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Deny
          </button>
          <button
            type="button"
            onClick={approve}
            data-testid="action-confirm-allow"
            className="ds-btn ds-btn-primary ds-btn-sm"
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  )
}
