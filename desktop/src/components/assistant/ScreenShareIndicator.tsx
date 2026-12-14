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

  if (!capturing) {
    // Sharing ended on its own. Keep the reason up until it has been read.
    if (issue?.kind !== 'stopped') return null
    return (
      <button
        onClick={dismissScreenUploadIssue}
        role="alert"
        title="Click to dismiss"
        className="fixed bottom-3 left-3 z-[60] max-w-sm rounded-ds-lg border border-status-warning/45 bg-bg-panel px-3.5 py-2.5 text-left text-xs text-status-warning-ink shadow-ds-elevated backdrop-blur-md"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {issue.message} <span className="text-secondary">· dismiss</span>
      </button>
    )
  }

  const handleStop = () => {
    if (!sharing && useSettingsStore.getState().permissions.watchScreen) {
      useSettingsStore.getState().setPermissions({ watchScreen: false })
    }
    void stopShareFromControls()
  }

  const trouble = sharing && issue ? issue : null
  const note = trouble?.kind === 'reduced' ? 'reduced quality' : trouble?.kind === 'blocked' ? 'not getting through' : null

  return (
    <button
      onClick={handleStop}
      title={
        trouble
          ? `${trouble.message} Click to stop.`
          : sharing
          ? 'Your screen is being shared — click to stop'
          : 'Sentinel is watching your screen in the background — click to stop'
      }
      className="fixed bottom-3 left-3 z-[60] flex items-center gap-2 rounded-full border border-status-danger/50 bg-bg-panel px-3.5 py-1.5 text-xs font-medium text-primary shadow-ds-elevated backdrop-blur-md transition hover:bg-bg-elevated"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <span className="relative flex h-2.5 w-2.5">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-danger opacity-75" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-status-danger" />
      </span>
      {sharing ? 'Sharing screen' : 'Watching screen'}
      {note && <span className="text-status-warning-ink">· {note}</span>}
      <span className="text-secondary">· stop</span>
    </button>
  )
}
