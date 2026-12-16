import React, { useEffect, useRef } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { proactivePolicyAllows, useSettingsStore } from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'
import { useUpdateStore } from '../../state/updateStore'
import { useWakeStore } from '../../state/wakeStore'
import { useMinuteTick } from '../common/useMinuteTick'

/**
 * Non-interrupting "Update ready" prompt.
 *
 * Only appears once an update has finished downloading AND passed checksum and
 * signature verification (`status === 'ready' && promptVisible === true`), and
 * waits while Sentinel is actively in a voice turn or showing a desktop action
 * confirmation prompt so it never disrupts the user mid-task.
 *
 * Focus lands on "Later" (safe default) and Escape always defers.
 */
export default function UpdateReadyBanner() {
  const snapshot = useUpdateStore((s) => s.snapshot)
  const applyUpdate = useUpdateStore((s) => s.applyUpdate)
  const deferUpdate = useUpdateStore((s) => s.deferUpdate)
  const wakeState = useWakeStore((s) => s.state)
  const wakeTalking = useWakeStore((s) => s.talking)
  const wakeHidden = useWakeStore((s) => s.hidden)
  const pendingConfirm = useActionConfirmStore((s) => s.pending)
  const settingsOpen = useUiStore((s) => s.settingsOpen)
  const focusMode = useSettingsStore((s) => s.focusMode)
  const quietHours = useSettingsStore((s) => s.quietHours)
  const permissions = useSettingsStore((s) => s.permissions)
  const laterRef = useRef<HTMLButtonElement | null>(null)

  const midVoiceTurn =
    wakeTalking || wakeState === 'heard' || wakeState === 'working' || wakeState === 'speaking'
  // The prompt always names the staged installer — the one a restart will run.
  const stagedVersion = snapshot.stagedVersion
  const promptPending = snapshot.status === 'ready' && stagedVersion !== null && snapshot.promptVisible
  useMinuteTick(promptPending && quietHours.enabled)

  const visible =
    promptPending &&
    !midVoiceTurn &&
    !wakeHidden &&
    !pendingConfirm &&
    !settingsOpen &&
    proactivePolicyAllows({ focusMode, quietHours, permissions })

  useEffect(() => {
    if (!visible) return
    try {
      void window.senti?.setHudInteractive?.(true, true)
    } catch {
      // outside Electron
    }
    // Where focus goes when the banner is dismissed — never <body>.
    const opener =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
    laterRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void deferUpdate()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      opener?.focus()
      // Do not disable HUD interactivity or shrink the HUD if an action
      // confirmation dialog or active conversation owns it.
      if (!useActionConfirmStore.getState().pending) {
        try {
          void window.senti?.setHudInteractive?.(false)
          if (!useWakeStore.getState().talking) {
            void window.senti?.hudHide?.()
          }
        } catch {
          // outside Electron
        }
      }
    }
  }, [visible, deferUpdate])

  if (!visible) return null

  return (
    <div
      className="fixed bottom-4 right-4 z-[70] w-full max-w-sm"
      style={{ pointerEvents: 'auto' }}
    >
      <div
        role="dialog"
        aria-modal="false"
        aria-labelledby="senti-update-ready-title"
        aria-describedby="senti-update-ready-desc"
        data-testid="update-ready-banner"
        className="ds-shell border-status-success/40 p-4 text-primary backdrop-blur-md"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="ds-badge ds-badge-success font-mono uppercase tracking-[0.14em]">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-status-success" />
            Update ready
          </span>
          <span className="font-mono text-xs text-secondary">
            v{snapshot.currentVersion} → v{stagedVersion}
          </span>
        </div>

        <h3 id="senti-update-ready-title" className="mt-2.5 font-display text-sm font-semibold text-primary">
          Sentinel v{stagedVersion} is ready to install
        </h3>

        <p id="senti-update-ready-desc" className="mt-1 text-xs leading-relaxed text-secondary">
          Downloaded and verified in the background. Restarting installs it and reopens Sentinel by itself, with no
          setup steps — or defer until later.
        </p>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            ref={laterRef}
            type="button"
            onClick={() => void deferUpdate()}
            data-testid="update-banner-later"
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Later
          </button>
          <button
            type="button"
            onClick={() => void applyUpdate(stagedVersion)}
            data-testid="update-banner-restart"
            className="ds-btn ds-btn-primary ds-btn-sm"
          >
            Restart &amp; update
          </button>
        </div>
      </div>
    </div>
  )
}
