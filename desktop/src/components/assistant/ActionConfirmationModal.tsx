import React, { useEffect, useRef, useState } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { holdConfirmationInput } from './confirmationInputLease'

type InputLease = ReturnType<typeof holdConfirmationInput>
type InputState = { requestId: string; lease: InputLease | null; armedAt: number | null }

/**
 * Interactive consent prompt shown before Sentinel executes a state-changing
 * desktop action while `confirmActions` is enabled.
 *
 * Focus lands on "Deny" when opened (matching DevicesManager's destructive
 * confirmation pattern) so a stray Enter or Space press cannot approve an
 * action unintentionally, Escape always cancels, and Tab is trapped inside the
 * dialog so keyboard users cannot wander into the app behind it.
 */
export default function ActionConfirmationModal() {
  const pending = useActionConfirmStore((s) => s.pending)
  const queueLength = useActionConfirmStore((s) => s.queueLength)
  const approve = useActionConfirmStore((s) => s.approveCurrent)
  const deny = useActionConfirmStore((s) => s.denyCurrent)
  const denyRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const currentLease = useRef<InputLease | null>(null)
  const [inputState, setInputState] = useState<InputState | null>(null)
  const requestId = pending?.id

  useEffect(() => {
    if (!requestId) return
    let lease: InputLease
    try {
      lease = holdConfirmationInput(window.senti, crypto.randomUUID())
    } catch {
      setInputState({ requestId, lease: null, armedAt: null })
      return
    }
    currentLease.current = lease
    void lease.ready.then((ready) => {
      if (currentLease.current !== lease || useActionConfirmStore.getState().pending?.id !== requestId) return
      setInputState({ requestId, lease, armedAt: ready ? performance.now() : null })
    })
    return () => {
      currentLease.current = null
      lease.release()
    }
  }, [requestId])

  useEffect(() => {
    if (!pending) return
    // Remember who asked, so closing the dialog does not drop focus on <body>.
    const opener =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
    denyRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        deny(pending.id)
        return
      }
      if (e.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => {
        if (el.hasAttribute('hidden')) return false
        if (el.getAttribute('aria-hidden') === 'true') return false
        if (el.getClientRects().length > 0) return true
        // No layout (or display:none) — fall back to the computed style.
        const style = window.getComputedStyle(el)
        return style.display !== 'none' && style.visibility !== 'hidden'
      })
      if (focusable.length === 0) return
      // The tab order is computed here rather than left to the browser, so
      // focus cycles through the dialog's own controls in either direction
      // and can never step out into the app behind it.
      const active = document.activeElement as HTMLElement | null
      const index = active ? focusable.indexOf(active) : -1
      let next: number
      if (index === -1) next = e.shiftKey ? focusable.length - 1 : 0
      else if (e.shiftKey) next = index === 0 ? focusable.length - 1 : index - 1
      else next = index === focusable.length - 1 ? 0 : index + 1
      e.preventDefault()
      focusable[next].focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      opener?.focus()
    }
  }, [pending, deny])

  if (!pending) return null
  const gate = inputState?.requestId === pending.id ? inputState : null
  const canAllow = gate !== null && gate.armedAt !== null

  return (
    <div
      key={pending.id}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      style={{ pointerEvents: 'auto' }}
    >
      <div
        ref={dialogRef}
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
            {pending.source === 'remote' ? 'From remote' : pending.source === 'macro' ? 'Macro' : pending.source === 'quick' ? 'Quick command' : 'Voice'}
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

        <p role="status" className="mt-2 text-xs text-muted">
          {!gate ? 'Pausing Sentinel remote input…' : canAllow
            ? 'Sentinel remote input paused.'
            : 'Allow is unavailable because Sentinel could not safely pause remote input.'}
        </p>

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            ref={denyRef}
            type="button"
            onClick={() => deny(pending.id)}
            data-testid="action-confirm-deny"
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!canAllow}
            onClick={(event) => {
              if (gate?.armedAt == null || gate.lease !== currentLease.current ||
                useActionConfirmStore.getState().pending?.id !== pending.id) return
              // Discard older browser-queued activations; this is not OS input authentication.
              if (event.timeStamp < gate.armedAt) return
              if (!gate.lease?.canApprove()) {
                setInputState({ ...gate, armedAt: null })
                return
              }
              approve(pending.id)
            }}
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
