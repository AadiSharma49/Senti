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
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      style={{ pointerEvents: 'auto' }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="senti-action-confirm-title"
        aria-describedby="senti-action-confirm-desc"
        data-testid="action-confirmation-modal"
        className="w-full max-w-sm rounded-2xl border border-accent/40 bg-[#0a1017] p-5 text-white shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[0.65rem] font-semibold uppercase tracking-[0.25em] text-accent">
            Confirm desktop action
          </span>
          <span className="rounded-full border border-white/15 bg-white/5 px-2 py-0.5 text-[0.65rem] uppercase tracking-wider text-white/70">
            {pending.source === 'remote' ? 'From remote' : 'Voice'}
          </span>
        </div>

        <h3 id="senti-action-confirm-title" className="mt-2 text-base font-semibold text-white">
          {pending.label}
        </h3>

        <p id="senti-action-confirm-desc" className="mt-1.5 text-sm text-white/80">
          {pending.summary}
        </p>

        {pending.target && (
          <div className="mt-3 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-xs text-white/70">
            <span className="text-white/40">Target: </span>
            <code className="break-all text-accent">{pending.target}</code>
          </div>
        )}

        {queueLength > 1 && (
          <p className="mt-2 text-[0.7rem] text-white/45">
            +{queueLength - 1} more pending request{queueLength - 1 === 1 ? '' : 's'}
          </p>
        )}

        <div className="mt-4 flex items-center justify-end gap-2.5">
          <button
            ref={denyRef}
            type="button"
            onClick={deny}
            data-testid="action-confirm-deny"
            className="rounded-full border border-white/20 bg-white/5 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-white/15"
          >
            Deny
          </button>
          <button
            type="button"
            onClick={approve}
            data-testid="action-confirm-allow"
            className="rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-black transition hover:brightness-110"
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  )
}
