import React, { useEffect, useState } from 'react'
import { dismissVoiceNotice, getVoiceNotice, onVoiceNotice } from '../../services/greetingService'
import type { VoiceNotice } from '../../services/voiceChoice'
import { useUiStore } from '../../state/uiStore'

/**
 * Visible fallback notice shown whenever the user's saved voice (system or
 * custom) is unavailable and Sentinel fell back to the default voice.
 *
 * Shown outside Settings so a missing voice after restart is never silent;
 * includes a one-click jump into Settings to pick a replacement.
 */
export default function VoiceFallbackNotice() {
  const [notice, setNotice] = useState<VoiceNotice | null>(() => getVoiceNotice())
  const settingsOpen = useUiStore((s) => s.settingsOpen)
  const openSettings = useUiStore((s) => s.openSettings)

  useEffect(() => onVoiceNotice(setNotice), [])

  if (!notice || settingsOpen) return null

  return (
    <div
      role="alert"
      className="fixed bottom-3 right-3 z-[60] flex max-w-sm items-center gap-2.5 rounded-2xl border border-amber-400/40 bg-black/85 px-3.5 py-2.5 text-xs text-amber-100 shadow-lg backdrop-blur"
      style={{ pointerEvents: 'auto', WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <span className="min-w-0 flex-1 leading-snug">{notice.message}</span>
      <button
        type="button"
        onClick={openSettings}
        className="shrink-0 rounded-full border border-amber-300/40 bg-amber-500/20 px-2.5 py-1 text-[0.7rem] font-medium text-amber-100 hover:bg-amber-500/30"
      >
        Voices
      </button>
      <button
        type="button"
        onClick={dismissVoiceNotice}
        aria-label="Dismiss voice fallback notice"
        className="shrink-0 text-white/50 hover:text-white"
      >
        ✕
      </button>
    </div>
  )
}
