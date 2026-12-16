import { useEffect, useState } from 'react'
import {
  dismissScreenUploadIssue,
  onScreenCaptureChange,
  onScreenShareChange,
  onScreenUploadIssue,
  type ScreenUploadIssue,
} from '../../services/screenShare'
import { stopShareFromControls } from '../../services/screenShareControls'
import { useSettingsStore } from '../../state/settingsStore'

/**
 * Unmissable badge shown the entire time this PC's screen is being captured —
 * whether streaming live to another device or running opt-in background screen
 * context. Clicking stops capture immediately (and turns off background screen
 * watching if that was what opened the stream).
 *
 * It is also where upload trouble surfaces: frames go up on a background timer,
 * so a share that is running degraded, not getting through, or that gave up
 * says so here instead of quietly showing your other devices a stale picture.
 */
export default function ScreenShareIndicator() {
  const [capturing, setCapturing] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [issue, setIssue] = useState<ScreenUploadIssue | null>(null)
  useEffect(() => onScreenCaptureChange(setCapturing), [])
  useEffect(() => onScreenShareChange(setSharing), [])
  useEffect(() => onScreenUploadIssue(setIssue), [])

  const handleStop = () => {
    if (!sharing && useSettingsStore.getState().permissions.watchScreen) {
      useSettingsStore.getState().setPermissions({ watchScreen: false })
    }
    void stopShareFromControls()
  }

  const trouble = capturing && sharing && issue ? issue : null
  const note = trouble?.kind === 'reduced' ? 'reduced quality' : trouble?.kind === 'blocked' ? 'not getting through' : null
  // Kept mounted even when idle so a change from watching/sharing/stopped is
  // actually announced rather than appearing in a brand-new live region.
  const liveText = capturing
    ? `${sharing ? 'Screen sharing active' : 'Screen watching active'}${note ? ` — ${note}` : ''}`
    : ''

  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveText}
      </div>
      {!capturing ? (
        // Sharing ended on its own. Keep the reason up until it has been read.
        issue?.kind === 'stopped' ? (
          <div
            role="alert"
            className="fixed bottom-3 left-3 z-[60] flex max-w-sm items-start gap-2 rounded-ds-lg border border-status-warning/45 bg-bg-panel px-3.5 py-2.5 text-left text-xs text-status-warning-ink shadow-ds-elevated backdrop-blur-md"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <span className="min-w-0 flex-1">{issue.message}</span>
            <button
              type="button"
              onClick={dismissScreenUploadIssue}
              aria-label="Dismiss screen sharing notice"
              className="shrink-0 rounded-ds-sm px-1 text-secondary underline transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Dismiss
            </button>
          </div>
        ) : null
      ) : (
        <div
          className="fixed bottom-3 left-3 z-[60] flex items-center gap-2 rounded-full border border-status-danger/50 bg-bg-panel px-3.5 py-1.5 text-xs font-medium text-primary shadow-ds-elevated backdrop-blur-md"
          style={{ WebKitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <span aria-hidden="true" className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-danger opacity-75" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-status-danger" />
          </span>
          <span>
            {sharing ? 'Sharing screen' : 'Watching screen'}
            {note && <span className="text-status-warning-ink"> · {note}</span>}
          </span>
          <button
            type="button"
            onClick={handleStop}
            aria-label={
              trouble
                ? `Stop screen capture — ${trouble.message}`
                : sharing
                ? 'Stop sharing screen'
                : 'Stop watching screen'
            }
            title={
              trouble
                ? `${trouble.message} Click to stop.`
                : sharing
                ? 'Your screen is being shared — click to stop'
                : 'Sentinel is watching your screen in the background — click to stop'
            }
            className="rounded-full px-1 text-secondary underline transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            stop
          </button>
        </div>
      )}
    </>
  )
}
