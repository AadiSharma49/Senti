import { useEffect } from 'react'
import SetupWizard from './components/onboarding/SetupWizard'
import WakeHud from './components/assistant/WakeHud'
import ActionConfirmationModal from './components/assistant/ActionConfirmationModal'
import UpdateReadyBanner from './components/assistant/UpdateReadyBanner'
import ScreenShareIndicator from './components/assistant/ScreenShareIndicator'
import ControlledBanner from './components/remote/ControlledBanner'
import SettingsPanel from './components/common/SettingsPanel'
import { useSettingsStore } from './state/settingsStore'
import { useWakeStore } from './state/wakeStore'
import { useUiStore } from './state/uiStore'
import { useGreetingStore } from './state/greetingStore'
import { useUpdateStore } from './state/updateStore'
import { startReporting, stopReporting } from './services/statusReporter'
import { startCommandPolling, stopCommandPolling } from './services/commandPoller'
import { startClipboardSync, stopClipboardSync } from './services/clipboardSync'
import { startRemoteHost, stopRemoteHost } from './services/remoteHost'
import { startProactive, stopProactive, withProactivePermission } from './services/proactive'
import { startReminderAlerts, stopReminderAlerts } from './services/reminderAlerts'
import { useReminderStore } from './state/reminderStore'
import { startFileHost, stopFileHost } from './services/fileHost'
import { startFocusMode } from './services/focusMode'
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

  // Tap-to-talk hotkey (Ctrl+Shift+Space): open a conversation from anywhere.
  useEffect(() => {
    const off = window.senti?.onTalk?.(() => useWakeStore.getState().engage())
    return () => off?.()
  }, [])

  // Know whether the server can be reached — before the first question, and
  // again on its own the moment the connection comes back. Local commands,
  // reminders and timers never depend on this.
  useEffect(() => startConnectivity(), [])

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
    return () => {
      off()
      stopReminderAlerts()
    }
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

  // Report live status, and watch for commands sent from your phone.
  useEffect(() => {
    if (signedIn) {
      startReporting()
      startCommandPolling()
    } else {
      stopReporting()
      stopCommandPolling()
    }
  }, [signedIn])

  // Copy here, paste on your other machines — opt-in (off by default).
  useEffect(() => {
    if (signedIn && settings.permissions.clipboardSync) startClipboardSync()
    else stopClipboardSync()
    return () => stopClipboardSync()
  }, [signedIn, settings.permissions.clipboardSync])

  // Listen for another of your machines asking to drive this one. The session
  // still can't do anything until its PIN is verified.
  useEffect(() => {
    if (signedIn && settings.permissions.remoteControl) startRemoteHost()
    else stopRemoteHost()
  }, [signedIn, settings.permissions.remoteControl])

  // Serve files to your other machines, while you allow file access at all.
  useEffect(() => {
    if (signedIn && settings.permissions.files) startFileHost()
    else stopFileHost()
  }, [signedIn, settings.permissions.files])

  // Let Sentinel notice what you're up to and speak first now and then.
  useEffect(() => {
    if (signedIn && settings.permissions.proactive) startProactive()
    else stopProactive()
    return stopProactive
  }, [signedIn, settings.permissions.proactive])

  // Try once on startup, after the service starts. Enabling it later is not a startup.
  useEffect(() => {
    if (!signedIn) return
    void withProactivePermission((signal, allowed) => useGreetingStore.getState().greet(signal, allowed))
    return () => useGreetingStore.getState().reset()
  }, [signedIn])

  // Fullscreen apps, calls and presentations hold proactive actions while they
  // are in front. Settings shows this as the reason whenever it applies.
  useEffect(() => startFocusMode(), [])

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
      <ActionConfirmationModal />
      <UpdateReadyBanner />
      <ScreenShareIndicator />
      <ControlledBanner />
      <SettingsPanel />
    </div>
  )
}

export default App
