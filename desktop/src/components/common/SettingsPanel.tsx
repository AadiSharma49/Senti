import React, { useEffect, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useUiStore } from '../../state/uiStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useOnboardingStore } from '../../state/onboardingStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useDeviceStore } from '../../state/deviceStore'
import { useWakeStore } from '../../state/wakeStore'
import { syncPolicyFromDashboard } from '../../services/policySync'
import { apiBase, apiOverride } from '../../config'
import {
  onScreenShareChange, onScreenUploadIssue, type ScreenUploadIssue,
} from '../../services/screenShare'
import { startShareFromControls, stopShareFromControls } from '../../services/screenShareControls'
import { hasRemoteInput, onControlledChange } from '../../services/remoteHost'
import { listPeers, commandPeer, peerScreen, type PeerDevice } from '../../services/peers'
import { api } from '../../services/api'
import { AudioCapture } from '../../services/audioCapture'
import { defaultOptionLabel, type MicInventory } from '../../services/micChoice'
import MicPicker from './MicPicker'
import { reflect } from '../../services/reflection'
import { LANGUAGES, savedLang, setLang } from '../../services/greetingService'
import { getTurn, setTurn } from '../../services/webrtc'
import RemoteControlWindow from '../remote/RemoteControlWindow'
import RemoteFiles from '../remote/RemoteFiles'
import CodeBridgeSettings from './CodeBridgeSettings'
import ScreenContextHistory from './ScreenContextHistory'
import ClipboardContextHistory from './ClipboardContextHistory'
import DocumentReaderPanel from './DocumentReaderPanel'
import EditorContextHistory from './EditorContextHistory'
import ScreenshotFolderLink from './ScreenshotFolderLink'
import DesktopActionLog from './DesktopActionLog'
import PermissionList from './PermissionList'
import StatusMessage from './StatusMessage'
import UnifiedSearch from './UnifiedSearch'
import ConversationHistory from './ConversationHistory'
import PrivacyLog from './PrivacyLog'
import BackupSection from './BackupSection'
import SettingsTransferSection from './SettingsTransferSection'
import MemorySection from './MemorySection'
import RemindersSection from './RemindersSection'
import MacrosSection from './MacrosSection'
import CustomShortcutsSection from './CustomShortcutsSection'
import QuickCommandsSection from './QuickCommandsSection'
import ProactiveControls from './ProactiveControls'
import UpdateSection from './UpdateSection'
import NotificationCenterPanel from './NotificationCenterPanel'
import ConnectivityBadge, { ConnectivityNotice } from './ConnectivityBadge'
import { useUpdateStore } from '../../state/updateStore'
import { selectUnreadCount, useNotificationStore } from '../../state/notificationStore'
import { useConversationLogStore } from '../../state/conversationLogStore'
import type { SentinelMemory } from '../../vite-env'

/**
 * Control Center — local permissions, microphone & language diagnostics,
 * memories, remote peer control, and server/account linking.
 */
export default function SettingsPanel() {
  const open = useUiStore((s) => s.settingsOpen)
  const close = useUiStore((s) => s.closeSettings)
  // Changes whenever preferences are replaced from outside this panel (a restore).
  const settingsEpoch = useUiStore((s) => s.settingsEpoch)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  // Which device we're driving right now (opens the control window).
  const [controlling, setControlling] = useState<{ id: string; name: string } | null>(null)
  const controllingRef = useRef(false)
  controllingRef.current = controlling !== null
  // Peer-command confirmation, opened from a per-device action button.
  const [pendingPeerCmd, setPendingPeerCmd] = useState<{
    deviceId: string
    label: string
    action: string
    args?: Record<string, string | boolean>
  } | null>(null)
  const pendingPeerOpenRef = useRef(false)
  const pendingPeerTriggerRef = useRef<HTMLButtonElement | null>(null)
  const pendingPeerCancelRef = useRef<HTMLButtonElement | null>(null)

  // Opening a peer-command confirmation lands on the safe choice (Cancel),
  // matching the other destructive/remote confirmations.
  useEffect(() => {
    if (!pendingPeerCmd) return
    pendingPeerOpenRef.current = true
    pendingPeerCancelRef.current?.focus()
  }, [pendingPeerCmd])

  const cancelPeerCmd = () => {
    pendingPeerOpenRef.current = false
    setPendingPeerCmd(null)
    pendingPeerTriggerRef.current?.focus()
  }

  /**
   * The Control Center covers the whole window, so it behaves like a modal:
   * focus moves in when it opens, Tab cycles inside it instead of wandering
   * into the app behind, Escape closes it, and focus returns to whatever
   * opened it so the keyboard user is not dropped back on <body>.
   */
  useEffect(() => {
    if (!open) return
    openerRef.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
    panelRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      // The remote-control window is a separate modal layer on top of the
      // Control Center; it owns its own focus trap and Escape handling.
      if (controllingRef.current) return
      if (e.key === 'Escape') {
        // A pending remote-command confirmation is the innermost surface:
        // Escape cancels it and returns focus before the panel can close.
        if (pendingPeerOpenRef.current) {
          e.preventDefault()
          pendingPeerOpenRef.current = false
          setPendingPeerCmd(null)
          pendingPeerTriggerRef.current?.focus()
          return
        }
        // A control that handles Escape itself while in use — the search box
        // clearing its text — keeps the Control Center open.
        if (e.target instanceof HTMLElement && e.target.closest('[data-keep-open-on-escape]')) return
        e.preventDefault()
        close()
        return
      }
      // Ctrl+K (or Ctrl+F) goes straight to search from anywhere in the panel.
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'f')) {
        e.preventDefault()
        document.getElementById('sentinel-search-input')?.focus()
        return
      }
      if (e.key !== 'Tab') return
      // A surface over the panel that manages its own keys — the quick-command
      // palette — keeps the focus; the panel's Tab cycle is not its concern.
      if (e.target instanceof HTMLElement && e.target.closest('[data-keep-open-on-escape]')) return
      const panel = panelRef.current
      if (!panel) return
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => {
        if (el.hasAttribute('hidden')) return false
        if (el.getAttribute('aria-hidden') === 'true') return false
        if (el.getClientRects().length > 0) return true
        const style = window.getComputedStyle(el)
        return style.display !== 'none' && style.visibility !== 'hidden'
      })
      if (focusable.length === 0) return
      // Computed here rather than left to the browser, so Tab cycles through
      // the panel's own controls instead of walking into the app behind it.
      const active = document.activeElement as HTMLElement | null
      const index = active ? focusable.indexOf(active) : -1
      let next: number
      if (index === -1) next = e.shiftKey ? focusable.length - 1 : 0
      else if (e.shiftKey) next = index === 0 ? focusable.length - 1 : index - 1
      else next = index === focusable.length - 1 ? 0 : index + 1
      e.preventDefault()
      focusable[next].focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      openerRef.current?.focus()
    }
  }, [open, close])

  const resetConfiguration = useSettingsStore((s) => s.resetConfiguration)
  const permissions = useSettingsStore((s) => s.permissions)
  const showWork = useSettingsStore((s) => s.showWork)
  const setShowWork = useSettingsStore((s) => s.setShowWork)
  const confirmActions = useSettingsStore((s) => s.confirmActions)
  const setConfirmActions = useSettingsStore((s) => s.setConfirmActions)
  const quietHours = useSettingsStore((s) => s.quietHours)
  const focusMode = useSettingsStore((s) => s.focusMode)
  const notificationItems = useNotificationStore((s) => s.items)
  const unreadNotifications = selectUnreadCount(notificationItems, { quietHours, focusMode })
  const updateSnapshot = useUpdateStore((s) => s.snapshot)
  const lastHeard = useWakeStore((s) => s.lastHeard)
  const wakeStatus = useWakeStore((s) => s.status)
  const micLevel = useWakeStore((s) => s.micLevel)
  const micThreshold = useWakeStore((s) => s.micThreshold)
  const speaking = useWakeStore((s) => s.speaking)
  const [screenSharing, setScreenSharing] = useState(false)
  const [remoteInput, setRemoteInput] = useState(hasRemoteInput)
  useEffect(() => onControlledChange(setRemoteInput), [])
  const [screenIssue, setScreenIssue] = useState<ScreenUploadIssue | null>(null)
  useEffect(() => onScreenShareChange(setScreenSharing), [])
  useEffect(() => onScreenUploadIssue(setScreenIssue), [])

  // Note: we only ever know WHETHER this device is linked. The pairing token
  // lives in the Electron main process, encrypted by the OS keystore, and is
  // never readable from here.
  const deviceLinked = useDeviceStore((s) => s.linked)
  const link = useDeviceStore((s) => s.link)
  const unlinkDevice = useDeviceStore((s) => s.unlink)
  const [tokenInput, setTokenInput] = useState('')
  const [linkMsg, setLinkMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const [serverInput, setServerInput] = useState(apiOverride())
  const [serverMsg, setServerMsg] = useState<{ ok: boolean; text: string } | null>(null)

  // What Sentinel remembers about you — loaded fresh whenever the panel opens,
  // and again after a restore replaced the file.
  const [memories, setMemories] = useState<SentinelMemory[]>([])
  useEffect(() => {
    if (!open) return
    let alive = true
    window.senti
      ?.memoryList?.()
      .then((m) => alive && Array.isArray(m) && setMemories(m))
      .catch(() => {})
    // The conversation log lives in main; pick up anything written since the panel was last open.
    void useConversationLogStore.getState().refresh()
    return () => {
      alive = false
    }
  }, [open, settingsEpoch])

  // Microphone choice. Windows' default input is frequently the wrong device,
  // and that — not the wake word — is usually why Sentinel "can't hear you".
  const [lang, setLangState] = useState(savedLang())
  // A restore can change the reply language behind this panel's back.
  useEffect(() => {
    setLangState(savedLang())
  }, [settingsEpoch])
  const [micInventory, setMicInventory] = useState<MicInventory>({ inputs: [], windowsDefault: null })
  const [savedMic, setSavedMic] = useState(AudioCapture.savedMic())
  useEffect(() => {
    if (!open) return
    let alive = true
    const refresh = async () => {
      const inv = await AudioCapture.inventory()
      if (!alive) return
      setMicInventory(inv)
      setSavedMic(AudioCapture.savedMic())
    }
    void refresh()
    const md = navigator.mediaDevices
    md?.addEventListener?.('devicechange', refresh)
    return () => {
      alive = false
      md?.removeEventListener?.('devicechange', refresh)
    }
  }, [open])
  const micId = savedMic.id === 'default' ? '' : savedMic.id
  const micMissing = !!micId && micId !== 'communications' && !micInventory.inputs.some((m) => m.id === micId)
  // A settings import can choose a microphone behind this panel's back: show
  // it, and re-open the mic on it now rather than on the next restart.
  const shownMicId = useRef(savedMic.id)
  shownMicId.current = savedMic.id
  useEffect(() => {
    if (settingsEpoch === 0) return
    const next = AudioCapture.savedMic()
    if (next.id === shownMicId.current) return
    setSavedMic(next)
    void useWakeStore.getState().switchMic()
  }, [settingsEpoch])

  const changeMic = async (id: string) => {
    AudioCapture.chooseMic(id, micInventory.inputs.find((m) => m.id === id)?.label ?? '')
    setSavedMic(AudioCapture.savedMic())
    // Re-open the mic on the new device so the change takes effect now,
    // not on the next restart.
    await useWakeStore.getState().switchMic()
  }

  // The PIN another device must enter to drive THIS machine. We only ever
  // learn whether one is set — never what it is.
  const [remotePinSet, setRemotePinSet] = useState(false)
  const [pinInput, setPinInput] = useState('')
  const [pinMsg, setPinMsg] = useState('')
  useEffect(() => {
    if (!open || !deviceLinked) return
    let alive = true
    void (async () => {
      const res = await api<{ set?: boolean }>('/api/device/remote/pin')
      if (alive && res.ok) setRemotePinSet(!!res.data?.set)
    })()
    return () => {
      alive = false
    }
  }, [open, deviceLinked])

  const saveRemotePin = async () => {
    const res = await api<{ ok?: boolean; error?: string }>('/api/device/remote/pin', {
      method: 'POST',
      body: { pin: pinInput },
    })
    setPinInput('')
    if (res.ok) {
      setRemotePinSet(true)
      setPinMsg('Remote PIN saved. Your other devices will need it to connect.')
    } else {
      setPinMsg(res.data?.error || "Couldn't save that PIN.")
    }
    setTimeout(() => setPinMsg(''), 6000)
  }

  const clearRemotePin = async () => {
    const res = await api('/api/device/remote/pin', { method: 'DELETE' })
    if (res.ok) {
      setRemotePinSet(false)
      setPinMsg('Remote control turned off for this PC.')
      setTimeout(() => setPinMsg(''), 6000)
    }
  }

  // Which monitor gets shared/controlled, when this PC has more than one.
  const [screens, setScreens] = useState<{ id: string; name: string; displayId: string; selected: boolean }[]>([])
  useEffect(() => {
    if (!open) return
    let alive = true
    void (async () => {
      const list = await window.senti?.screenSources?.()
      if (alive && list) setScreens(list)
    })()
    return () => {
      alive = false
    }
  }, [open])

  const chooseScreen = async (displayId: string) => {
    const ok = await window.senti?.setScreenSource?.(displayId)
    if (ok) setScreens((prev) => prev.map((s) => ({ ...s, selected: s.displayId === displayId })))
  }

  // Optional TURN relay for networks that block a direct peer connection.
  const [turnUrls, setTurnUrls] = useState(getTurn()?.urls ?? '')
  const [turnUser, setTurnUser] = useState(getTurn()?.username ?? '')
  const [turnPass, setTurnPass] = useState(getTurn()?.credential ?? '')
  const [turnMsg, setTurnMsg] = useState('')
  // A settings import can save a relay behind this panel's back.
  useEffect(() => {
    if (settingsEpoch === 0) return
    const turn = getTurn()
    setTurnUrls(turn?.urls ?? '')
    setTurnUser(turn?.username ?? '')
    setTurnPass(turn?.credential ?? '')
  }, [settingsEpoch])
  const saveTurn = () => {
    setTurn(turnUrls ? { urls: turnUrls, username: turnUser, credential: turnPass } : null)
    setTurnMsg(turnUrls ? 'Relay saved — it will be used on the next connection.' : 'Relay cleared.')
    setTimeout(() => setTurnMsg(''), 6000)
  }
  const clearTurn = () => {
    setTurn(null)
    setTurnUrls('')
    setTurnUser('')
    setTurnPass('')
    setTurnMsg('Relay cleared.')
    setTimeout(() => setTurnMsg(''), 6000)
  }

  // My Devices — every machine on this account, controllable from right here.
  const [peers, setPeers] = useState<PeerDevice[]>([])
  const [peerMsg, setPeerMsg] = useState<Record<string, string>>({})
  const [watchingId, setWatchingId] = useState<string | null>(null)
  const [browsingId, setBrowsingId] = useState<string | null>(null)
  const [watchFrame, setWatchFrame] = useState<{ deviceId: string; frame: string } | null>(null)
  useEffect(() => {
    if (!open || !deviceLinked) return
    let alive = true
    const poll = async () => {
      const list = await listPeers()
      if (alive) setPeers(list)
    }
    void poll()
    const t = setInterval(() => void poll(), 5000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [open, deviceLinked])

  // A slow, older poll must not restore a frame after a newer poll saw sharing stop.
  useEffect(() => {
    setWatchFrame(null)
    if (!open || !deviceLinked || !watchingId) return
    let alive = true
    let requested = 0
    let applied = 0
    const pull = async () => {
      const id = ++requested
      const s = await peerScreen(watchingId).catch(() => ({ frame: null }))
      if (!alive || id < applied) return
      applied = id
      setWatchFrame(s.frame ? { deviceId: watchingId, frame: s.frame } : null)
    }
    void pull()
    const t = setInterval(() => void pull(), 1200)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [open, deviceLinked, watchingId])

  const sendToPeer = async (
    d: PeerDevice,
    label: string,
    action: string,
    args?: Record<string, string | boolean>
  ) => {
    setPeerMsg((m) => ({ ...m, [d.id]: `Sending ${label}…` }))
    const ok = await commandPeer(d.id, action, args)
    setPeerMsg((m) => ({
      ...m,
      [d.id]: ok ? `${label} sent — ${d.name} will pick it up in a few seconds.` : `Couldn't send ${label}.`,
    }))
    setTimeout(() => setPeerMsg((m) => ({ ...m, [d.id]: '' })), 6000)
  }

  const hasLoggedMemories = useProactiveLogStore((s) => s.entries.some((entry) => !!entry.memoryId))
  const [forgetError, setForgetError] = useState('')
  const forgetMemories = async (id?: string) => {
    const all = id === undefined
    if (all && !window.confirm('Make Sentinel forget everything it knows about you?')) return
    setForgetError('')
    // Use the log, not just the disk list: an evicted memory may still have a history row.
    const ids = all
      ? useProactiveLogStore.getState().entries.flatMap((entry) => entry.memoryId ? [entry.memoryId] : [])
      : [id]
    try {
      const remaining = all ? await window.senti?.memoryClear?.() : await window.senti?.memoryForget?.(id)
      const confirmed = Array.isArray(remaining) && (all
        ? remaining.length === 0
        : remaining.every((memory) => typeof memory?.id === 'string' && memory.id !== id))
      if (!confirmed) throw new Error('Deletion not confirmed')
      setMemories(remaining)
      useProactiveLogStore.getState().forgetLoggedMemories(ids)
    } catch {
      setForgetError(all ? 'Couldn’t forget all memories. Try again.' : 'Couldn’t forget this memory. Try again.')
    }
  }
  // Editing from the audit view. Main keeps the original "learned on" date and
  // returns false (via a list without the new text) if it refused the write.
  const editMemory = async (id: string, text: string): Promise<boolean> => {
    const trimmed = text.trim().slice(0, 300)
    if (!trimmed) return false
    try {
      const list = await window.senti?.memoryUpdate?.(id, trimmed)
      if (!Array.isArray(list)) return false
      setMemories(list)
      return list.some((m) => m.id === id && m.text === trimmed)
    } catch {
      return false
    }
  }
  // Reflect on demand, so you can watch it learn instead of waiting hours.
  const [learning, setLearning] = useState(false)
  const [learnMsg, setLearnMsg] = useState('')
  const learnNow = async () => {
    setLearning(true)
    setLearnMsg('')
    try {
      const facts = await reflect(true)
      const m = await window.senti?.memoryList?.()
      if (Array.isArray(m)) setMemories(m)
      setLearnMsg(
        facts.length
          ? `Learned ${facts.length} new thing${facts.length === 1 ? '' : 's'} about you.`
          : "Nothing new yet — Sentinel needs more time watching how you work."
      )
    } catch {
      setLearnMsg("Couldn't reflect just now.")
    }
    setLearning(false)
    setTimeout(() => setLearnMsg(''), 8000)
  }

  const saveServer = async () => {
    const res = await useDeviceStore.getState().changeServerOrigin(serverInput)
    if (!res.ok) {
      setServerMsg({ ok: false, text: res.error || 'Invalid server URL.' })
      return
    }
    setServerInput(res.override)
    if (res.unlinked) setLinkMsg(null)
    setServerMsg({
      ok: true,
      text: res.unlinked
        ? `Now talking to ${res.baseUrl}. Unlinked previous server token — link this device again for the new server.`
        : `Now talking to ${res.baseUrl}`,
    })
  }

  const linkDevice = async () => {
    if (!tokenInput.trim()) return
    const stored = await link(tokenInput)
    setTokenInput('')
    if (!stored) {
      setLinkMsg({ ok: false, text: 'This system refused to store the token securely. Cannot link.' })
      return
    }

    const result = await syncPolicyFromDashboard()
    if (!result.ok) {
      // A bad token is worse than none — don't leave it sitting there.
      await unlinkDevice()
    }

    setLinkMsg(
      result.ok
        ? { ok: true, text: 'Linked. Synced with your account.' }
        : {
            ok: false,
            text:
              result.error ||
              'Could not link. Check the token, and that the Sentinel server is reachable.',
          }
    )
  }

  const unlink = async () => {
    await unlinkDevice()
    setLinkMsg(null)
  }

  const handleReset = () => {
    const ok = window.confirm('Reset this device? This re-runs first-time setup.')
    if (!ok) return
    useNotificationStore.getState().reset()
    resetConfiguration()
    close()
  }

  /**
   * "Redo onboarding" re-runs the walkthrough without touching the choices
   * already made. Every automatic capability is suspended until each step is
   * consented to again, so nothing (microphone, screen, clipboard) can start
   * before the step that explains it.
   */
  const handleRedoOnboarding = () => {
    const ok = window.confirm(
      'Redo onboarding? Sentinel pauses listening, proactive nudges, clipboard sync and screen watching until you go through the steps again. Your existing choices are kept.',
    )
    if (!ok) return
    useOnboardingStore.getState().restart()
    close()
  }

  const sectionVariant = {
    hidden: { opacity: 0, y: 6 },
    visible: { opacity: 1, y: 0 },
  }

  const updateFeedUnavailable = updateSnapshot.status === 'error' && updateSnapshot.error?.code === 'update-feed-unavailable'
  // The header names the staged installer (what a restart would run), which a
  // failed check must not hide. A newer release still downloading is shown
  // as a download instead.
  const stagedUpdateVersion =
    updateSnapshot.status === 'ready' || updateSnapshot.status === 'error' ? updateSnapshot.stagedVersion : null

  const panel = (
    <motion.div
      initial={{ opacity: 0, scale: 0.985 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.99 }}
      transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sentinel-control-center-title"
      tabIndex={-1}
      className="bg-ambient fixed inset-0 z-50 flex flex-col text-primary outline-none"
      style={{ pointerEvents: 'auto' }}
    >
      {/* Home header */}
      <div
        className={`flex items-center justify-between border-b border-line-subtle bg-bg-soft px-7 py-4 backdrop-blur-md${
          updateFeedUnavailable ? ' flex-wrap gap-2' : ''
        }`}
      >
        <div className="flex items-center gap-3">
          <span className="relative flex h-9 w-9 shrink-0 items-center justify-center text-accent" aria-hidden="true">
            <svg width="36" height="36" viewBox="0 0 36 36" fill="none" className="absolute inset-0">
              <circle cx="18" cy="18" r="16" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.25" />
              <circle
                cx="18"
                cy="18"
                r="16"
                stroke="currentColor"
                strokeOpacity="0.88"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeDasharray="20 82"
              />
              <circle cx="18" cy="18" r="10.5" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1" />
            </svg>
            <span className="h-2.5 w-2.5 rounded-full bg-accent shadow-[0_0_12px_rgba(240,164,41,0.5)]" />
          </span>
          <div>
            <div className="font-display text-base font-semibold tracking-[0.12em] text-primary">SENTINEL</div>
            <div id="sentinel-control-center-title" className="font-mono text-[0.625rem] font-semibold uppercase tracking-[0.22em] text-accent">
              Control Center
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2.5">
          <ConnectivityBadge />
          <button
            type="button"
            data-testid="settings-header-notifications-pill"
            onClick={() => document.getElementById('sentinel-notifications-title')?.scrollIntoView({ block: 'start' })}
            className={`ds-badge transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              unreadNotifications > 0 ? 'ds-badge-accent' : 'ds-badge-neutral'
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                unreadNotifications > 0 ? 'bg-accent' : 'bg-line-strong'
              }`}
            />
            {unreadNotifications > 0 ? `Notifications (${unreadNotifications})` : 'Notifications'}
          </button>
          {updateFeedUnavailable ? (
            <button
              type="button"
              data-testid="settings-header-update-pill"
              onClick={() => document.getElementById('sentinel-updates-title')?.scrollIntoView({ block: 'start' })}
              className="ds-badge ds-badge-warning transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-warning" />
              Update feed unavailable
            </button>
          ) : (updateSnapshot.status === 'checking' ||
            updateSnapshot.status === 'up-to-date' ||
            updateSnapshot.status === 'downloading' ||
            updateSnapshot.status === 'ready' ||
            updateSnapshot.status === 'error') && (
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid="settings-header-update-pill"
              className={`ds-badge hidden sm:inline-flex ${
                stagedUpdateVersion !== null || updateSnapshot.status === 'up-to-date'
                  ? 'ds-badge-success'
                  : updateSnapshot.status === 'error'
                  ? 'ds-badge-danger'
                  : 'ds-badge-accent'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  stagedUpdateVersion !== null || updateSnapshot.status === 'up-to-date'
                    ? 'bg-status-success'
                    : updateSnapshot.status === 'error'
                    ? 'bg-status-danger'
                    : 'animate-pulse bg-accent'
                }`}
              />
              {updateSnapshot.status === 'checking'
                ? 'Checking for updates'
                : updateSnapshot.status === 'downloading'
                ? `Downloading v${updateSnapshot.availableVersion}`
                : stagedUpdateVersion !== null
                ? `Update ready · v${stagedUpdateVersion}`
                : updateSnapshot.status === 'error'
                ? 'Update issue'
                : 'Up to date'}
            </span>
          )}
          <button
            onClick={close}
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Done
          </button>
        </div>
      </div>

      <div className="mx-auto w-full max-w-3xl flex-1 space-y-6 overflow-auto px-7 py-7">
        {/* Only while not fully online: what is out, what still works. */}
        <ConnectivityNotice />

        <UnifiedSearch memories={memories} />

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <NotificationCenterPanel variant="section" />
        </motion.section>

        {/* Never asked which mic to use (set up before Sentinel asked, or
            skipped it): ask here, first thing, rather than keep guessing. */}
        {permissions.alwaysListening && !savedMic.confirmed && (
          <motion.section
            variants={sectionVariant}
            initial="hidden"
            animate="visible"
            className="ds-callout-accent p-5"
          >
            <div className="ds-eyebrow mb-1">Audio Setup</div>
            <h4 className="section-title">Which microphone should Sentinel listen on?</h4>
            <p className="section-sub mb-4 mt-1">
              Right now it just uses whatever Windows calls the default — often a webcam or a
              headset you&apos;re not wearing. Pick one and say something to check it hears you.
            </p>
            <MicPicker
              onChosen={() => {
                setSavedMic(AudioCapture.savedMic())
                void useWakeStore.getState().switchMic()
              }}
            />
          </motion.section>
        )}

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <div className="mb-3.5">
            <div className="ds-eyebrow mb-1">Access Dial</div>
            <h4 className="section-title">What Sentinel can do</h4>
            <p className="section-sub mt-1">
              Sentinel only ever does what you switch on here — the same list you saw during
              setup. Changes apply immediately; no restart needed.
            </p>
          </div>
          <PermissionList
            renderExtra={(key) => (
              <>
                {key === 'watchScreen' && <ScreenContextHistory />}
                {key === 'seeScreen' && <ScreenshotFolderLink />}
                {key === 'proactive' && (
                  <ProactiveControls
                    onMemoryUndone={(id) => setMemories((prev) => prev.filter((memory) => memory.id !== id))}
                  />
                )}

                {/* Proof it is actually hearing you — the answer to "it ignored me". */}
                {key === 'alwaysListening' && permissions.alwaysListening && (
                  <div className="mt-3.5 space-y-2.5 border-t border-line-subtle pt-3.5 text-xs">
                    <div>
                      <span className="text-muted">Status: </span>
                      <span
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                        className={
                          wakeStatus === 'Listening.'
                            ? 'font-medium text-status-success-ink'
                            : 'font-medium text-status-warning-ink'
                        }
                      >
                        {wakeStatus}
                      </span>
                    </div>

                    {/* Which microphone. The usual cause of "it can't hear me"
                        is Windows defaulting to the wrong input entirely. */}
                    <div className="flex items-center gap-2.5">
                      <span className="w-16 shrink-0 text-muted">Input</span>
                      <select
                        value={micId}
                        aria-label="Microphone input"
                        onChange={(e) => void changeMic(e.target.value)}
                        className="ds-select min-w-0 flex-1 py-1.5 text-xs"
                      >
                        <option value="">{defaultOptionLabel(micInventory)}</option>
                        {micId === 'communications' && <option value="communications">Windows communications device</option>}
                        {micMissing && (
                          <option value={micId}>{savedMic.label || 'Your chosen microphone'} — not connected</option>
                        )}
                        {micInventory.inputs.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Speech is transcribed on-device and auto-detects the
                        language; this is which one Sentinel replies in. */}
                    <div className="flex items-center gap-2.5">
                      <span className="w-16 shrink-0 text-muted">Language</span>
                      <select
                        value={lang}
                        aria-label="Reply language"
                        onChange={(e) => {
                          setLangState(e.target.value)
                          setLang(e.target.value)
                        }}
                        className="ds-select min-w-0 flex-1 py-1.5 text-xs"
                      >
                        {LANGUAGES.map((l) => (
                          <option key={l.tag} value={l.tag}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Talk and watch it move: separates a dead mic from a misheard name. */}
                    <div className="flex items-center gap-2.5">
                      <span className="w-16 shrink-0 text-muted" aria-hidden="true">Mic</span>
                      <div
                        aria-hidden="true"
                        className="relative h-2 flex-1 overflow-hidden rounded-full border border-line-subtle bg-bg-inset"
                      >
                        <div
                          className={`h-full rounded-full transition-[width] duration-100 ${
                            speaking ? 'bg-status-success' : 'bg-accent'
                          }`}
                          style={{ width: `${Math.round(micLevel * 100)}%` }}
                        />
                        {/* The line your voice has to cross to count as speech.
                            Without it the bar shows the mic works but not
                            whether Sentinel considers you audible. */}
                        <div
                          className="absolute top-0 h-full w-px bg-[color:var(--ds-text-primary)] opacity-80"
                          style={{ left: `${Math.round(micThreshold * 100)}%` }}
                        />
                      </div>
                      <span
                        className={`w-14 shrink-0 text-right font-mono ${
                          speaking ? 'text-status-success-ink' : 'text-muted'
                        }`}
                      >
                        {speaking ? 'speech' : 'quiet'}
                      </span>
                    </div>

                    <div>
                      <span className="text-muted">Last heard: </span>
                      <span className="text-primary">
                        {lastHeard ? `“${lastHeard}”` : 'nothing yet — say something.'}
                      </span>
                    </div>

                    <div className="leading-relaxed text-muted">
                      Stays on this PC. If the bar moves but nothing lands here, it can hear
                      you and can&apos;t make out words. To start talking, say &ldquo;hey
                      Sentinel&rdquo; or just &ldquo;hello&rdquo;, give it an order like
                      &ldquo;open Chrome&rdquo;, or press Ctrl+Shift+Space — then keep
                      talking, no name needed. Say &ldquo;stop&rdquo; when you&apos;re done.
                    </div>
                  </div>
                )}

                {/* A real click here, so starting the stream never depends on
                    the OS honoring a request that came from voice or the phone. */}
                {key === 'screenShare' && permissions.screenShare && (
                  <div className="mt-3.5 border-t border-line-subtle pt-3.5">
                    <button
                      disabled={remoteInput && !screenSharing}
                      onClick={() => void (screenSharing ? stopShareFromControls() : startShareFromControls())}
                      className={`ds-btn w-full ${
                        screenSharing ? 'ds-btn-danger' : 'ds-btn-accent'
                      }`}
                    >
                      {screenSharing ? 'Stop sharing' : 'Share my screen now'}
                    </button>
                    {screenIssue && (
                      <div role="status" className="mt-2 text-xs text-status-warning-ink">
                        {screenIssue.message}
                      </div>
                    )}
                    <div className="mt-2 text-xs leading-relaxed text-muted">
                      {remoteInput ? 'End remote control before starting a manual share.'
                        : 'Start sharing here if Windows requires a direct click.'}
                    </div>
                  </div>
                )}
              </>
            )}
          />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <DocumentReaderPanel />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <ClipboardContextHistory />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <EditorContextHistory />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <DesktopActionLog />
        </motion.section>

        <CodeBridgeSettings />

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <RemindersSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <MacrosSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <CustomShortcutsSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <QuickCommandsSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <ConversationHistory />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <PrivacyLog />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <MemorySection
            memories={memories}
            canForgetAll={memories.length > 0 || hasLoggedMemories}
            onForget={(id) => void forgetMemories(id)}
            onForgetAll={() => void forgetMemories()}
            onEdit={editMemory}
            onLearnNow={() => void learnNow()}
            learning={learning}
            notice={learnMsg}
            error={forgetError}
          />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <div className="mb-3.5">
            <div className="ds-eyebrow mb-1">Execution Policy</div>
            <h4 className="section-title">How Sentinel works</h4>
            <p className="section-sub mt-1">Consent, confirmation, and whether you watch tasks happen.</p>
          </div>
          <div className="grid gap-2.5">
            <div className="ds-card p-4">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-[0.9375rem] font-semibold text-primary">Ask before running desktop actions</div>
                  <div className="mt-1 text-xs leading-relaxed text-secondary">
                    Show an explicit Allow / Deny prompt before Sentinel carries out a request to
                    open a file, capture a screen, use clipboard content, set a reminder, or run another desktop action.
                  </div>
                </div>
                <button
                  onClick={() => {
                    if (!hasRemoteInput() || !useSettingsStore.getState().confirmActions) setConfirmActions(!useSettingsStore.getState().confirmActions)
                  }}
                  disabled={remoteInput && confirmActions}
                  aria-pressed={confirmActions}
                  aria-label="Ask before running desktop actions"
                  className="ds-switch"
                >
                  <span className="ds-switch-thumb" />
                </button>
              </div>
            </div>

            <div className="ds-card p-4">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-[0.9375rem] font-semibold text-primary">Show me the work</div>
                  <div className="mt-1 text-xs leading-relaxed text-secondary">
                    Sentinel opens the folder and clears it on screen, instead of doing it silently
                    and reporting back. Slower, and moving your mouse mid-task can interrupt it —
                    it falls back to doing it quietly if that happens.
                  </div>
                </div>
                <button
                  onClick={() => setShowWork(!showWork)}
                  aria-pressed={showWork}
                  aria-label="Show me the work"
                  className="ds-switch"
                >
                  <span className="ds-switch-thumb" />
                </button>
              </div>
            </div>
          </div>
        </motion.section>

        {deviceLinked && (
          <motion.section variants={sectionVariant} initial="hidden" animate="visible">
            <div className="mb-3.5">
              <div className="ds-eyebrow mb-1">Fleet &amp; Remote</div>
              <h4 className="section-title">My devices</h4>
              <p className="section-sub mt-1">
                Every machine on your account — watch and control them from right here. Install
                Sentinel on your laptop, link the same account, and it shows up too.
              </p>
            </div>
            {peers.length <= 1 ? (
              <div role="status" className="ds-card border-dashed p-4 text-xs leading-relaxed text-secondary">
                {peers.length === 0
                  ? 'Loading your devices…'
                  : 'Just this machine so far. Install Sentinel on another device and link the same account to control it from here.'}
              </div>
            ) : (
              <div className="grid gap-2.5">
                {peers.map((d) => {
                  const t = d.reportedAt || d.lastSeen
                  const live = !!t && Date.now() - new Date(t).getTime() < 90_000
                  return (
                    <div key={d.id} className="ds-card p-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              aria-hidden="true"
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                live ? (d.status === 'working' ? 'bg-accent' : 'bg-status-success') : 'bg-line-strong'
                              }`}
                            />
                            <span className="truncate font-semibold text-primary">{d.name}</span>
                            <span className="font-mono text-xs text-muted">{d.os}</span>
                            {d.self && (
                              <span className="ds-badge ds-badge-accent font-mono uppercase tracking-[0.1em]">
                                This PC
                              </span>
                            )}
                          </div>
                          <div className="mt-1 truncate text-xs text-secondary">
                            {live ? d.activity || 'Idle' : 'Offline'}
                            {live && d.vitals ? ` · ${d.vitals}` : ''}
                          </div>
                        </div>
                      </div>

                      {!d.self && (
                        <>
                          <div className="mt-3.5 flex flex-wrap gap-2 border-t border-line-subtle pt-3.5">
                            {([
                              { label: 'Lock', action: 'lock_workstation' },
                              { label: 'Sleep', action: 'power', args: { mode: 'sleep' } },
                              { label: 'Restart', action: 'power', args: { mode: 'restart' } },
                              { label: 'Shut down', action: 'power', args: { mode: 'shutdown' } },
                              { label: 'Clean up', action: 'clean_temp' },
                              {
                                label: 'Share screen',
                                action: 'screen_share',
                                args: { on: true },
                              },
                            ] as { label: string; action: string; args?: Record<string, string | boolean> }[]).map(
                              (s) => {
                                const expanded =
                                  pendingPeerCmd?.deviceId === d.id && pendingPeerCmd.label === s.label
                                return (
                                  <button
                                    key={s.label}
                                    type="button"
                                    onClick={(e) => {
                                      pendingPeerTriggerRef.current = e.currentTarget
                                      pendingPeerOpenRef.current = true
                                      setPendingPeerCmd({
                                        deviceId: d.id,
                                        label: s.label,
                                        action: s.action,
                                        args: s.args,
                                      })
                                    }}
                                    disabled={!live}
                                    aria-label={`${s.label} on ${d.name}`}
                                    aria-expanded={expanded}
                                    aria-controls={`peer-confirm-${d.id}`}
                                    className="ds-btn ds-btn-secondary ds-btn-sm"
                                  >
                                    {s.label}
                                  </button>
                                )
                              }
                            )}
                            <button
                              type="button"
                              onClick={() => setWatchingId(watchingId === d.id ? null : d.id)}
                              disabled={!live}
                              aria-label={`${watchingId === d.id ? 'Stop watching' : 'Watch screen'} on ${d.name}`}
                              aria-pressed={watchingId === d.id}
                              className={`ds-btn ds-btn-sm ${
                                !live
                                  ? 'ds-btn-secondary'
                                  : watchingId === d.id
                                  ? 'ds-btn-danger'
                                  : 'ds-btn-accent'
                              }`}
                            >
                              {watchingId === d.id ? 'Stop watching' : 'Watch screen'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setBrowsingId(browsingId === d.id ? null : d.id)}
                              disabled={!live}
                              aria-label={`${browsingId === d.id ? 'Hide files on' : 'Browse files on'} ${d.name}`}
                              aria-expanded={browsingId === d.id}
                              className={`ds-btn ds-btn-sm ${
                                !live
                                  ? 'ds-btn-secondary'
                                  : browsingId === d.id
                                  ? 'ds-btn-accent'
                                  : 'ds-btn-secondary'
                              }`}
                            >
                              {browsingId === d.id ? 'Hide files' : 'Files'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setControlling({ id: d.id, name: d.name })}
                              disabled={!live}
                              aria-label={`Take control of ${d.name}`}
                              className="ds-btn ds-btn-primary ds-btn-sm"
                            >
                              Take control
                            </button>
                          </div>
                          {pendingPeerCmd?.deviceId === d.id && (
                            <div
                              id={`peer-confirm-${d.id}`}
                              role="group"
                              aria-label={`Confirm ${pendingPeerCmd.label} on ${d.name}`}
                              className="ds-callout-accent mt-3 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                            >
                              <span className="text-primary">
                                Run <strong>{pendingPeerCmd.label}</strong> on <strong>{d.name}</strong>?
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  ref={pendingPeerCancelRef}
                                  onClick={cancelPeerCmd}
                                  className="ds-btn ds-btn-secondary ds-btn-sm"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const cmd = pendingPeerCmd
                                    pendingPeerOpenRef.current = false
                                    setPendingPeerCmd(null)
                                    pendingPeerTriggerRef.current?.focus()
                                    void sendToPeer(d, cmd.label, cmd.action, cmd.args)
                                  }}
                                  className="ds-btn ds-btn-primary ds-btn-sm"
                                >
                                  Confirm
                                </button>
                              </div>
                            </div>
                          )}
                          <StatusMessage message={peerMsg[d.id] ?? ''} testId="peer-command-status" className="font-mono" />
                          {browsingId === d.id && <RemoteFiles deviceId={d.id} deviceName={d.name} />}
                          {watchingId === d.id && (
                            <div className="mt-3">
                              {deviceLinked && watchFrame?.deviceId === d.id ? (
                                <img
                                  src={watchFrame.frame}
                                  alt={`${d.name} screen`}
                                  className="w-full rounded-ds-md border border-line"
                                />
                              ) : (
                                <div role="status" className="ds-well flex aspect-video w-full items-center justify-center border-dashed text-xs text-muted">
                                  Waiting for {d.name}&apos;s screen — tap &ldquo;Share screen&rdquo; first if
                                  it isn&apos;t streaming yet.
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* The PIN another device must enter to drive THIS machine. */}
            <div className="ds-card mt-3 p-4">
              <div className="text-[0.9375rem] font-semibold text-primary">Remote PIN for this PC</div>
              <p className="mt-1 text-xs leading-relaxed text-secondary">
                Both machines are already signed into your account — this PIN is the second
                lock, so a stolen laptop still can&apos;t drive this PC.{' '}
                {remotePinSet ? 'A PIN is set.' : 'No PIN set yet, so remote control is refused.'}
              </p>
              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && pinInput.length >= 4 && void saveRemotePin()}
                  placeholder={remotePinSet ? 'New PIN' : 'Set a PIN (4-12)'}
                  aria-label="Remote PIN for this PC"
                  className="ds-input w-44 font-mono tracking-widest"
                />
                <button
                  onClick={() => void saveRemotePin()}
                  disabled={pinInput.length < 4}
                  className="ds-btn ds-btn-primary ds-btn-sm"
                >
                  {remotePinSet ? 'Change PIN' : 'Set PIN'}
                </button>
                {remotePinSet && (
                  <button
                    onClick={() => void clearRemotePin()}
                    className="ds-btn ds-btn-danger ds-btn-sm"
                  >
                    Turn off remote control
                  </button>
                )}
              </div>
              <StatusMessage message={pinMsg} testId="remote-pin-status" className="font-mono" />
            </div>

            {/* Which physical monitor gets shared/controlled, on a multi-monitor PC. */}
            {screens.length > 1 && (
              <div className="ds-card mt-3 p-4">
                <div className="text-[0.9375rem] font-semibold text-primary">Monitor to share</div>
                <p className="mt-1 text-xs leading-relaxed text-secondary">
                  This PC has {screens.length} monitors. Pick which one shows up — and can be
                  clicked on — when another device drives this machine.
                </p>
                <div className="mt-3.5 flex flex-wrap gap-2">
                  {screens.map((s, i) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => void chooseScreen(s.displayId)}
                      disabled={!s.displayId}
                      aria-pressed={s.selected}
                      className={`ds-btn ds-btn-sm ${
                        s.selected ? 'ds-btn-primary' : 'ds-btn-secondary'
                      }`}
                    >
                      {s.name || `Monitor ${i + 1}`}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs text-muted">Takes effect the next time a remote session starts.</p>
              </div>
            )}

            {/* TURN relay, for networks where a direct link can't form. */}
            <div className="ds-card mt-3 p-4">
              <div className="text-[0.9375rem] font-semibold text-primary">TURN relay (optional)</div>
              <p className="mt-1 text-xs leading-relaxed text-secondary">
                Remote control connects the two machines directly, which works on most home
                networks. Some networks won&apos;t allow it and it falls back to slow video —
                if that keeps happening, paste TURN credentials here to route around it.
              </p>
              <div className="mt-3.5 grid gap-2 sm:grid-cols-3">
                <input
                  value={turnUrls}
                  onChange={(e) => setTurnUrls(e.target.value)}
                  placeholder="turn:host:3478"
                  aria-label="TURN server URLs"
                  className="ds-input font-mono text-xs"
                />
                <input
                  value={turnUser}
                  onChange={(e) => setTurnUser(e.target.value)}
                  placeholder="username"
                  aria-label="TURN username"
                  className="ds-input text-xs"
                />
                <input
                  type="password"
                  value={turnPass}
                  onChange={(e) => setTurnPass(e.target.value)}
                  placeholder="credential"
                  aria-label="TURN credential"
                  className="ds-input text-xs"
                />
              </div>
              <div className="mt-2.5 flex gap-2">
                <button
                  onClick={saveTurn}
                  className="ds-btn ds-btn-primary ds-btn-sm"
                >
                  Save relay
                </button>
                {turnUrls && (
                  <button
                    onClick={clearTurn}
                    className="ds-btn ds-btn-secondary ds-btn-sm"
                  >
                    Clear
                  </button>
                )}
              </div>
              <StatusMessage message={turnMsg} testId="turn-status" className="font-mono" />
            </div>
          </motion.section>
        )}

        <motion.section variants={sectionVariant} initial="hidden" animate="visible" className="ds-card p-5">
          <div className="ds-eyebrow mb-1">Connection</div>
          <h4 className="section-title">Account</h4>
          <p className="section-sub mb-3.5 mt-1">
            Link this device to your Sentinel account so it follows your dashboard settings.
          </p>
          {deviceLinked ? (
            <div className="ds-callout-success flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="flex items-center gap-2.5 text-sm font-medium text-status-success-ink">
                <span className="inline-block h-2 w-2 rounded-full bg-status-success" />
                Linked to your account
              </div>
              <button
                onClick={unlink}
                className="ds-btn ds-btn-secondary ds-btn-sm"
              >
                Unlink
              </button>
            </div>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-[1fr_auto]">
              <input
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste pairing token from dashboard"
                aria-label="Pairing token"
                className="ds-input font-mono"
              />
              <button
                onClick={linkDevice}
                disabled={!tokenInput.trim()}
                className="ds-btn ds-btn-primary"
              >
                Link to account
              </button>
            </div>
          )}
          <StatusMessage
            message={linkMsg?.text ?? ''}
            tone={linkMsg?.ok ? 'success' : 'danger'}
            testId="link-device-status"
          />

          <div className="mt-5 border-t border-line-subtle pt-4">
            <div className="ds-label">Sentinel server</div>
            <p className="section-sub mb-3 mt-1">
              Where this device talks to. Leave blank to use the default ({apiBase()}).
            </p>
            <div className="grid gap-2.5 sm:grid-cols-[1fr_auto]">
              <input
                value={serverInput}
                onChange={(e) => setServerInput(e.target.value)}
                placeholder="https://your-sentinel.vercel.app"
                aria-label="Sentinel server URL"
                className="ds-input font-mono"
              />
              <button
                onClick={() => void saveServer()}
                className="ds-btn ds-btn-secondary"
              >
                Save server
              </button>
            </div>
            <StatusMessage
              message={serverMsg?.text ?? ''}
              tone={serverMsg?.ok ? 'success' : 'danger'}
              testId="server-url-status"
            />
          </div>
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <UpdateSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <BackupSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible">
          <SettingsTransferSection />
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible" className="ds-card p-5">
          <div className="ds-eyebrow mb-1">Onboarding</div>
          <h4 className="section-title">Walk through setup again</h4>
          <p className="section-sub mb-3.5 mt-1">
            Re-runs the first-run walkthrough: microphone, voice and language, optional features,
            quiet hours and focus mode. Your existing choices are kept, and Sentinel pauses
            listening, proactive nudges, clipboard sync and screen watching until you finish or
            skip each step again.
          </p>
          <button
            onClick={handleRedoOnboarding}
            data-testid="redo-onboarding"
            className="ds-btn ds-btn-secondary"
          >
            Redo onboarding
          </button>
        </motion.section>

        <motion.section variants={sectionVariant} initial="hidden" animate="visible" className="ds-card border-status-danger/30 p-5">
          <div className="ds-label mb-1 text-status-danger-ink">Factory Reset</div>
          <h4 className="section-title">Device</h4>
          <p className="section-sub mb-3.5 mt-1">Re-provision this device from scratch.</p>
          <button
            onClick={handleReset}
            className="ds-btn ds-btn-danger"
          >
            Reset device &amp; re-run setup
          </button>
        </motion.section>
      </div>
    </motion.div>
  )

  return (
    <>
      <AnimatePresence>{open && panel}</AnimatePresence>
      {/* Driving another machine takes over the whole window. */}
      {controlling && (
        <RemoteControlWindow
          deviceId={controlling.id}
          deviceName={controlling.name}
          onClose={() => setControlling(null)}
        />
      )}
    </>
  )
}
