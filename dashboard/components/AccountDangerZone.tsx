'use client'

import { useEffect, useRef, useState, type FormEvent, type MutableRefObject } from 'react'
import { useClerk } from '@clerk/nextjs'

/**
 * Mounted ONLY when `ClerkProvider` wraps the app (`clerkEnabled === true`) so
 * local/unconfigured dev renders never call `useClerk()` outside a provider.
 */
function ClerkSignOutBridge({
  signOutRef,
}: {
  signOutRef: MutableRefObject<(() => Promise<void>) | null>
}) {
  const { signOut } = useClerk()
  useEffect(() => {
    signOutRef.current = async () => {
      await signOut()
    }
    return () => {
      signOutRef.current = null
    }
  }, [signOut, signOutRef])
  return null
}

type Mode = 'idle' | 'confirm-signout' | 'confirm-delete'

const SIGN_OUT_TIMEOUT_MS = 2500

export default function AccountDangerZone({ clerkEnabled }: { clerkEnabled: boolean }) {
  const signOutRef = useRef<(() => Promise<void>) | null>(null)
  const [mode, setMode] = useState<Mode>('idle')
  const [confirmText, setConfirmText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const signOutToggleRef = useRef<HTMLButtonElement | null>(null)
  const deleteToggleRef = useRef<HTMLButtonElement | null>(null)
  const signOutCancelRef = useRef<HTMLButtonElement | null>(null)
  const deleteCancelRef = useRef<HTMLButtonElement | null>(null)

  /** Closing a confirmation puts focus back on the button that opened it. */
  const closeMode = (trigger: { current: HTMLButtonElement | null }) => {
    setMode('idle')
    trigger.current?.focus()
  }

  // Opening a confirmation moves focus into it (to Cancel, matching the
  // DevicesManager pattern), and Escape closes it from anywhere — including
  // after Tab has walked past the panel.
  useEffect(() => {
    if (mode === 'idle') return
    const trigger = mode === 'confirm-signout' ? signOutToggleRef : deleteToggleRef
    const cancel = mode === 'confirm-signout' ? signOutCancelRef : deleteCancelRef
    cancel.current?.focus()
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      closeMode(trigger)
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const finishRedirect = async (redirectUrl: string) => {
    // Server already revoked all sessions / deleted the user and expired the
    // session cookies. Best-effort clear Clerk's browser FAPI state with a
    // short timeout, then always perform a hard navigation so we can never
    // stall in `busy: true` if ClerkJS isn't mounted or the session is gone.
    if (signOutRef.current) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          signOutRef.current(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SIGN_OUT_TIMEOUT_MS)
          }),
        ])
      } catch {
        // Session/user was already revoked server-side; continue to redirect.
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    window.location.assign(redirectUrl)
  }

  const handleSignOutAll = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sign_out_all' }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error || 'Could not sign out all devices.')
        setBusy(false)
        return
      }
      await finishRedirect('/login')
    } catch {
      setError('Network error while signing out all devices.')
      setBusy(false)
    }
  }

  const handleDeleteAccount = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy || confirmText !== 'DELETE') return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: confirmText }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error || 'Could not delete account.')
        setBusy(false)
        return
      }
      await finishRedirect('/')
    } catch {
      setError('Network error while deleting account.')
      setBusy(false)
    }
  }

  if (!clerkEnabled) {
    return (
      <p className="mt-3 text-sm text-muted">
        Account session revocation and deletion become available once Clerk authentication is configured.
      </p>
    )
  }

  return (
    <div className="mt-4">
      <ClerkSignOutBridge signOutRef={signOutRef} />

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          ref={signOutToggleRef}
          disabled={busy}
          aria-expanded={mode === 'confirm-signout'}
          aria-controls="danger-zone-signout-panel"
          onClick={() => {
            setError(null)
            setMode(mode === 'confirm-signout' ? 'idle' : 'confirm-signout')
          }}
          className="ds-btn ds-btn-danger"
        >
          Sign out all devices
        </button>
        <button
          type="button"
          ref={deleteToggleRef}
          disabled={busy}
          aria-expanded={mode === 'confirm-delete'}
          aria-controls="danger-zone-delete-panel"
          onClick={() => {
            setError(null)
            setConfirmText('')
            setMode(mode === 'confirm-delete' ? 'idle' : 'confirm-delete')
          }}
          className="ds-btn ds-btn-danger"
        >
          Delete account
        </button>
      </div>

      {mode === 'confirm-signout' && (
        <div
          id="danger-zone-signout-panel"
          role="group"
          aria-label="Confirm sign out of all devices"
          className="ds-callout-danger mt-4 p-4"
        >
          <p className="text-sm leading-relaxed text-primary">
            This signs out every active browser session and unlinks all paired Sentinel PCs (revoking
            their device tokens and ending any live remote sessions). You will need to sign back in and
            re-link your PCs.
          </p>
          <div className="mt-3.5 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSignOutAll()}
              className="ds-btn ds-btn-danger-solid ds-btn-sm"
            >
              {busy ? 'Signing out everywhere…' : 'Confirm sign out everywhere'}
            </button>
            <button
              type="button"
              ref={signOutCancelRef}
              disabled={busy}
              onClick={() => closeMode(signOutToggleRef)}
              className="ds-btn ds-btn-secondary ds-btn-sm"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {mode === 'confirm-delete' && (
        <form
          id="danger-zone-delete-panel"
          aria-label="Confirm account deletion"
          aria-busy={busy}
          onSubmit={(e) => void handleDeleteAccount(e)}
          className="ds-callout-danger mt-4 p-4"
        >
          <p className="text-sm leading-relaxed text-primary">
            This permanently deletes your Sentinel account, unlinks every paired PC, and removes all
            devices, remote sessions, and shared clipboard data stored on the server. Type{' '}
            <span className="font-mono font-semibold text-status-danger-ink">DELETE</span> to confirm.
          </p>
          <div className="mt-3.5 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={confirmText}
              disabled={busy}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="Type DELETE"
              aria-label="Type DELETE to confirm account deletion"
              className="ds-input w-40 px-3 py-1.5 font-mono text-xs focus:border-status-danger"
            />
            <button
              type="submit"
              disabled={busy || confirmText !== 'DELETE'}
              className="ds-btn ds-btn-danger-solid ds-btn-sm"
            >
              {busy ? 'Deleting account…' : 'Permanently delete account'}
            </button>
            <button
              type="button"
              ref={deleteCancelRef}
              disabled={busy}
              onClick={() => {
                setConfirmText('')
                closeMode(deleteToggleRef)
              }}
              className="ds-btn ds-btn-secondary ds-btn-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-3 text-xs text-status-danger-ink">
          {error}
        </p>
      )}
    </div>
  )
}
