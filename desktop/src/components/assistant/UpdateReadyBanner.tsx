import React, { useEffect, useRef } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import { useUiStore } from '../../state/uiStore'
import { useUpdateStore } from '../../state/updateStore'
import { useWakeStore } from '../../state/wakeStore'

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
  const laterRef = useRef<HTMLButtonElement | null>(null)

  const midVoiceTurn =
    wakeTalking || wakeState === 'heard' || wakeState === 'working' || wakeState === 'speaking'
  // The prompt always names the staged installer — the one a restart will run.
  const stagedVersion = snapshot.stagedVersion
  const visible =
    snapshot.status === 'ready' &&
    stagedVersion !== null &&
    snapshot.promptVisible &&
    !midVoiceTurn &&
    !wakeHidden &&
    !pendingConfirm &&
    !settingsOpen

  useEffect(() => {
    if (!visible) return
    try {
      void window.senti?.setHudInteractive?.(true)
    } catch {
      // outside Electron
    }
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
        className="rounded-2xl border border-emerald-400/40 bg-[#0a1017]/95 p-4 text-white shadow-2xl backdrop-blur-md"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[0.65rem] font-semibold uppercase tracking-[0.22em] text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Update ready
          </span>
          <span className="font-mono text-[0.7rem] text-white/60">
            v{snapshot.currentVersion} → v{stagedVersion}
          </span>
        </div>

        <h3 id="senti-update-ready-title" className="mt-1.5 text-sm font-semibold text-white">
          Sentinel v{stagedVersion} is ready to install
        </h3>

        <p id="senti-update-ready-desc" className="mt-1 text-xs text-white/75">
          Downloaded and verified in the background. Restarting installs it and reopens Sentinel by itself, with no
          setup steps — or defer until later.
        </p>

        <div className="mt-3.5 flex items-center justify-end gap-2">
          <button
            ref={laterRef}
            type="button"
            onClick={() => void deferUpdate()}
            data-testid="update-banner-later"
            className="rounded-full border border-white/20 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-white/85 transition hover:bg-white/15"
          >
            Later
          </button>
          <button
            type="button"
            onClick={() => void applyUpdate(stagedVersion)}
            data-testid="update-banner-restart"
            className="rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-black transition hover:brightness-110"
          >
            Restart &amp; update
          </button>
        </div>
      </div>
    </div>
  )
}
