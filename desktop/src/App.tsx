import { useEffect } from 'react'
import SetupWizard from './components/onboarding/SetupWizard'
import WakeHud from './components/assistant/WakeHud'
import ActionConfirmationModal from './components/assistant/ActionConfirmationModal'
import QuickCommandPalette from './components/assistant/QuickCommandPalette'
import NotificationCenter from './components/assistant/NotificationCenter'
import ScreenShareIndicator from './components/assistant/ScreenShareIndicator'
import ControlledBanner from './components/remote/ControlledBanner'
import SettingsPanel from './components/common/SettingsPanel'
import { isQuietHours, useSettingsStore } from './state/settingsStore'
import { useWakeStore } from './state/wakeStore'
import { useUiStore } from './state/uiStore'
import { useGreetingStore } from './state/greetingStore'
import { useUpdateStore } from './state/updateStore'
import { useDeviceStore } from './state/deviceStore'
import { logAttempt } from './services/actionConsent'
import { stopShareFromControls } from './services/screenShareControls'
import { startReporting, stopReporting } from './services/statusReporter'
import { watchLinkedCommandPolling } from './services/commandPollingLifecycle'
import { startClipboardSync, stopClipboardSync } from './services/clipboardSync'
import { endControlSession, startRemoteHost, stopRemoteHost } from './services/remoteHost'
import { startProactive, stopProactive, withProactivePermission } from './services/proactive'
import { startReminderAlerts, stopReminderAlerts } from './services/reminderAlerts'
import { startNotificationCenter } from './services/notificationCenter'
import { useReminderStore } from './state/reminderStore'
import { useMacroStore } from './state/macroStore'
import { startFileHost, stopFileHost } from './services/fileHost'
import { startFocusMode } from './services/focusMode'
import { isManualSpeechActive } from './services/greetingService'
import { startConnectivity } from './services/connectivity'
import { startScreenContext, stopScreenContext } from './services/screenContext'
import { AudioCapture } from './services/audioCapture'
import { shouldPromptForMic } from './services/micChoice'

function App() {
  const settings = useSettingsStore((s) => s)
  const settingsOpen = useUiStore((s) => s.settingsOpen)
  const wakeHidden = useWakeStore((s) => s.hidden)
  const needsSetup = !settings.setupCompleted

  // Sentinel is NOT a lock screen: once first-time setup is done, you're in.
  const signedIn = !needsSetup

  /**
   * Window modes:
   *   setup — first run, a normal window
   *   panel — a normal window showing the Control Center (from tray/orb)
   *   hud   — the floating orb; listening
   */
  useEffect(() => {
    const mode = needsSetup ? 'setup' : settingsOpen ? 'panel' : 'hud'
    void window.senti?.setWindowMode?.(mode)
    // The orb window is transparent; nothing may paint a background over it.
    document.documentElement.classList.toggle('orb-mode', mode === 'hud')
  }, [needsSetup, settingsOpen])

  // The tray "Open Senti" opens the control center.
  useEffect(() => {
    const off = window.senti?.onOpenSettings?.(() => useUiStore.getState().openSettings())
    return () => off?.()
  }, [])

  // The native tray remains usable while the HUD passes mouse clicks through.
  useEffect(() => {
    const offStop = window.senti?.onTrayStopCapture?.(() => {
      useSettingsStore.getState().setPermissions({ watchScreen: false })
      void endControlSession()
      void stopShareFromControls()
    })
    const offReminder = window.senti?.onTrayReminderCancelled?.((ok) => {
      logAttempt('cancel_reminder', 'Reminders', 'local', ok ? 'executed' : 'failed',
        ok ? 'Cancelled a reminder from the tray.' : 'Could not confirm reminder cancellation from the tray.')
    })
    return () => { offStop?.(); offReminder?.() }
  }, [])

  // Tap-to-talk hotkey (Ctrl+Shift+Space): open a conversation from anywhere.
  useEffect(() => {
    const off = window.senti?.onTalk?.(() => useWakeStore.getState().engage())
    return () => off?.()
  }, [])

  // Know whether the server can be reached — before the first question, and
  // again on its own the moment the connection comes back. Local commands,
  // reminders and timers never depend on this.
  useEffect(() => startConnectivity(), [])

  // Mirror focus before updates or reminders can arrive. Automatic actions
  // stay suppressed while the first foreground sample is pending.
  useEffect(() => startFocusMode(), [])

  // Subscribe to background auto-updater state from main.
  useEffect(() => {
    return useUpdateStore.getState().init()
  }, [])

  // Reminders and timers are stored and timed by the main process. Mirror the
  // pending list for Settings, and say each one aloud when it comes due —
  // including any that came due while Sentinel was closed.
  useEffect(() => {
    const off = useReminderStore.getState().init()
    startReminderAlerts()
    const stopNotifications = startNotificationCenter()
    return () => {
      stopNotifications()
      off()
      stopReminderAlerts()
    }
  }, [])

  // Macros live in a local file owned by the main process; mirror them once so
  // "run my …" can find a macro by name without Settings having been opened.
  useEffect(() => {
    void useMacroStore.getState().refresh()
  }, [])

  // Listen for "Senti" in the background — hands-free from anywhere.
  useEffect(() => {
    const wake = useWakeStore.getState()
    if (signedIn && settings.permissions.alwaysListening) void wake.start()
    else wake.stop()
  }, [signedIn, settings.permissions.alwaysListening])

  // Installs set up before Sentinel asked which microphone to use have been
  // silently following the Windows default. Ask them once, by opening the
  // Control Center, where the question sits at the top; after that it stays
  // there until answered, but never pops up on its own again.
  useEffect(() => {
    const saved = AudioCapture.savedMic()
    const ask = shouldPromptForMic({
      signedIn,
      alwaysListening: settings.permissions.alwaysListening,
      confirmed: saved.confirmed,
      prompted: AudioCapture.micPrompted(),
    })
    if (!ask) return
    AudioCapture.markMicPrompted()
    useUiStore.getState().openSettings()
  }, [signedIn, settings.permissions.alwaysListening])

  // Remote commands are only accepted on a configured and linked desktop.
  useEffect(() => watchLinkedCommandPolling(), [])

  // Report live status while using the desktop.
  useEffect(() => {
    if (!signedIn) {
      stopReporting()
      return
    }
    startReporting()
    return stopReporting
  }, [signedIn])

  // Remote hosts stop synchronously on unlink, even if React batches UI updates.
  useEffect(() => {
    const sync = () => {
      const { linked, changingServer } = useDeviceStore.getState()
      const { setupCompleted, permissions } = useSettingsStore.getState()
      const allowed = setupCompleted && linked && !changingServer
      if (allowed && permissions.clipboardSync) startClipboardSync()
      else stopClipboardSync()
      if (allowed && permissions.remoteControl) startRemoteHost()
      else stopRemoteHost()
      if (allowed) startFileHost()
      else stopFileHost()
    }
    const offDevice = useDeviceStore.subscribe((state, previous) => {
      if (state.linked !== previous.linked || state.changingServer !== previous.changingServer) sync()
    })
    const offSettings = useSettingsStore.subscribe((state, previous) => {
      if (state.setupCompleted !== previous.setupCompleted || state.permissions.clipboardSync !== previous.permissions.clipboardSync ||
          state.permissions.remoteControl !== previous.permissions.remoteControl) sync()
    })
    sync()
    return () => { offDevice(); offSettings(); stopRemoteHost(); stopFileHost(); stopClipboardSync() }
  }, [])

  // Let Sentinel notice what you're up to and speak first now and then.
  useEffect(() => {
    if (signedIn && settings.permissions.proactive) startProactive()
    else stopProactive()
    return stopProactive
  }, [signedIn, settings.permissions.proactive])

  // Only the startup greeting waits for the first focus sample. The proactive
  // service subscribes first, so its permission is current when the sample arrives.
  useEffect(() => {
    if (!signedIn) return
    const greet = () => void withProactivePermission((signal, allowed) => useGreetingStore.getState().greet(signal, allowed))
    const reset = () => useGreetingStore.getState().reset()
    if (!useSettingsStore.getState().focusMode.pending) {
      greet()
      return reset
    }

    // The probe normally takes at most 5s. Don't greet after a long pause or clock rollback.
    const startedAt = Date.now()
    const eligible = () => {
      const elapsed = Date.now() - startedAt
      const { setupCompleted, permissions, quietHours } = useSettingsStore.getState()
      const { talking, hidden, state } = useWakeStore.getState()
      return elapsed >= 0 && elapsed < 10_000 && setupCompleted && permissions.proactive && !isQuietHours(quietHours) &&
        !isManualSpeechActive() && !talking && !hidden && (state === 'off' || state === 'listening')
    }
    if (!eligible()) return reset

    const cancel = () => {
      offSettings()
      offWake()
    }
    const offWake = useWakeStore.subscribe(() => { if (!eligible()) cancel() })
    const offSettings = useSettingsStore.subscribe((state, previous) => {
      if (state.quietHours !== previous.quietHours || !eligible()) return cancel()
      if (!state.focusMode.pending) {
        cancel()
        greet()
      }
    })
    return () => { cancel(); reset() }
  }, [signedIn])

  // Opt-in background screen context (off by default; paused while hidden).
  useEffect(() => {
    if (signedIn && settings.permissions.watchScreen && settings.permissions.seeScreen && !wakeHidden) {
      startScreenContext()
    } else {
      stopScreenContext()
    }
    return () => stopScreenContext()
  }, [signedIn, settings.permissions.watchScreen, settings.permissions.seeScreen, wakeHidden])

  // Setup wizard — its own full-window flow.
  if (needsSetup) {
    return (
      <div className="bg-ambient relative h-full w-full overflow-hidden">
        <SetupWizard />
        <SettingsPanel />
      </div>
    )
  }

  // Signed in: the orb (hidden while the control center is open), plus Settings.
  return (
    <div className="relative h-full w-full overflow-hidden">
      {!settingsOpen && <WakeHud />}
      {!settingsOpen && typeof window !== 'undefined' && !window.senti && (
        <button
          type="button"
          onClick={() => useUiStore.getState().openSettings()}
          className="fixed bottom-5 right-5 z-40 rounded-full border border-line-accent bg-bg-panel px-4 py-2 text-xs font-semibold text-accent shadow-ds-elevated backdrop-blur-md transition hover:bg-bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Open Control Center
        </button>
      )}
      <QuickCommandPalette />
      <ActionConfirmationModal />
      <NotificationCenter />
      <ScreenShareIndicator />
      <ControlledBanner />
      <SettingsPanel />
    </div>
  )
}

export default App
