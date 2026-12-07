import { useEffect, useState } from 'react'
import { clearScreenContext, refreshScreenContext } from '../../services/screenContext'
import {
  dismissScreenUploadIssue,
  onScreenCaptureChange,
  onScreenShareChange,
  onScreenUploadIssue,
  stopScreenShare,
  type ScreenUploadIssue,
} from '../../services/screenShare'
import { useScreenContextStore } from '../../state/screenContextStore'
import { useScreenContextUiStore } from '../../state/screenContextUiStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'

/**
 * Unmissable badge shown the entire time this PC's screen is being captured —
 * whether streaming live to another device or running opt-in background screen
 * context. When background context watching is active, it surfaces the current
 * context label and one-click Refresh, Clear, Ask/Inspect, and Stop controls.
 *
 * It is also where upload trouble surfaces: frames go up on a background timer,
 * so a share that is running degraded, not getting through, or that gave up
 * says so here instead of quietly showing your other devices a stale picture.
 */
export default function ScreenShareIndicator() {
  const [capturing, setCapturing] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [issue, setIssue] = useState<ScreenUploadIssue | null>(null)
  const current = useScreenContextStore((s) => s.current)
  const historyLength = useScreenContextStore((s) => s.history.length)
  const refreshing = useScreenContextUiStore((s) => s.refreshing)
  const lastShared = useScreenContextUiStore((s) => s.lastShared)
  const openSettings = useUiStore((s) => s.openSettings)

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
        className="fixed bottom-3 left-3 z-[60] max-w-sm rounded-2xl border border-amber-400/40 bg-black/80 px-3 py-2 text-left text-xs text-amber-100 backdrop-blur"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {issue.message} <span className="text-white/40">· dismiss</span>
      </button>
    )
  }

  const handleStop = () => {
    if (!sharing && useSettingsStore.getState().permissions.watchScreen) {
      useSettingsStore.getState().setPermissions({ watchScreen: false })
    }
    void stopScreenShare()
  }

  if (sharing) {
    const trouble = issue
    const note =
      trouble?.kind === 'reduced'
        ? 'reduced quality'
        : trouble?.kind === 'blocked'
        ? 'not getting through'
        : null

    return (
      <button
        onClick={handleStop}
        title={trouble ? `${trouble.message} Click to stop.` : 'Your screen is being shared — click to stop'}
        className="fixed bottom-3 left-3 z-[60] flex items-center gap-2 rounded-full border border-red-400/40 bg-black/70 px-3 py-1.5 text-xs text-white backdrop-blur"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
        </span>
        Sharing screen
        {note && <span className="text-amber-300">· {note}</span>}
        {' · stop'}
      </button>
    )
  }

  const hasContext = !!current || historyLength > 0 || !!lastShared
  const contextLabel = refreshing
    ? 'Refreshing…'
    : current?.label || current?.summary || 'No context captured yet'

  return (
    <div
      role="region"
      aria-label="Active screen context capture"
      className="fixed bottom-3 left-3 z-[60] flex max-w-[calc(100vw-1.5rem)] flex-wrap items-center gap-1.5 rounded-full border border-red-400/40 bg-black/80 px-3 py-1.5 text-xs text-white backdrop-blur"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <span className="relative flex h-2.5 w-2.5 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
      </span>
      <span className="font-medium text-red-200">Watching screen</span>
      <span className="text-white/35">·</span>
      <span
        className="max-w-[14rem] truncate text-white/85"
        title={current ? `${current.label}: ${current.summary}` : 'Waiting for screen context'}
      >
        {contextLabel}
      </span>
      <div className="ml-1 flex items-center gap-1">
        <button
          type="button"
          onClick={() => void refreshScreenContext()}
          disabled={refreshing}
          aria-label="Refresh screen context"
          className="rounded-full border border-accent/40 bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {refreshing ? 'Refreshing' : 'Refresh'}
        </button>
        <button
          type="button"
          onClick={clearScreenContext}
          disabled={!hasContext}
          aria-label="Clear screen context"
          className="rounded-full border border-white/15 bg-white/5 px-2 py-0.5 text-[11px] text-white/80 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-35"
        >
          Clear
        </button>
        <button
          type="button"
          onClick={openSettings}
          aria-label="Ask about screen or inspect shared context"
          className="rounded-full border border-white/15 bg-white/5 px-2 py-0.5 text-[11px] text-white/85 transition hover:border-accent/40 hover:text-accent"
        >
          Ask
        </button>
        <button
          type="button"
          onClick={handleStop}
          aria-label="Stop watching screen"
          className="rounded-full border border-red-400/40 bg-red-500/20 px-2 py-0.5 text-[11px] font-medium text-red-200 transition hover:bg-red-500/35"
        >
          Stop
        </button>
      </div>
    </div>
  )
}
