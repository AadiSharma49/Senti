import { useEffect, useState } from 'react'
import { getPerformanceProfile, type PerformanceProfile } from './services/performanceProfile'
import SetupWizard from './components/onboarding/SetupWizard'
import WakeHud from './components/assistant/WakeHud'
import ScreenShareIndicator from './components/assistant/ScreenShareIndicator'
import VoiceFallbackNotice from './components/assistant/VoiceFallbackNotice'
import ControlledBanner from './components/remote/ControlledBanner'
import SettingsPanel from './components/common/SettingsPanel'
import { useSettingsStore } from './state/settingsStore'
import { useWakeStore } from './state/wakeStore'
import { useUiStore } from './state/uiStore'
import { useGreetingStore } from './state/greetingStore'
import { startReporting, stopReporting } from './services/statusReporter'
import { startCommandPolling, stopCommandPolling } from './services/commandPoller'
import { startClipboardSync, stopClipboardSync } from './services/clipboardSync'
import { startRemoteHost, stopRemoteHost } from './services/remoteHost'
import { startProactive, stopProactive } from './services/proactive'
import { startFileHost, stopFileHost } from './services/fileHost'
import { startScreenContext, stopScreenContext } from './services/screenContext'
import { AudioCapture } from './services/audioCapture'
import { shouldPromptForMic } from './services/micChoice'
import { deviceLang, verifySavedVoice } from './services/greetingService'

function App() {
  const settings = useSettingsStore((s) => s)
  const settingsOpen = useUiStore((s) => s.settingsOpen)
  const wakeHidden = useWakeStore((s) => s.hidden)
  const needsSetup = !settings.setupCompleted
  const [profile, setProfile] = useState<PerformanceProfile | null>(null)
  useEffect(() => {
    let mounted = true
    void getPerformanceProfile().then((result) => { if (mounted) setProfile(result) })
    return () => { mounted = false }
  }, [])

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
    const off = window.senti?.onTalk?.(() => useWakeStore.getState().engage('hotkey'))
    return () => off?.()
  }, [])

  // Greet once, when Senti comes online, and verify the saved voice is still available.
  useEffect(() => {
    if (!signedIn) return
    void verifySavedVoice(deviceLang())
    void useGreetingStore.getState().greet()
    return () => useGreetingStore.getState().reset()
  }, [signedIn])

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
    if (!signedIn) return
    startReporting()
    startCommandPolling()
    return () => {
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
  }, [signedIn, settings.permissions.proactive])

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
      <div className="relative h-full w-full overflow-hidden">
        <SetupWizard />
        <SettingsPanel lowResource={profile?.lowResource} />
      </div>
    )
  }

  // Signed in: the orb (hidden while the control center is open), plus Settings.
  return (
    <div className="relative h-full w-full overflow-hidden">
      {!settingsOpen && <WakeHud staticIdle={profile?.lowResource ?? true} />}
      <ScreenShareIndicator />
      <VoiceFallbackNotice />
      <ControlledBanner />
      <SettingsPanel lowResource={profile?.lowResource} />
    </div>
  )
}

export default App
