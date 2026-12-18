import { isEditorAction } from '../../../shared/codeBridgeActions'
import { create } from 'zustand'
import { audioCapture, AudioCapture } from '../services/audioCapture'
import { listeningStatus, resolveMic } from '../services/micChoice'
import { UtteranceRecorder } from '../services/utteranceRecorder'
import { loadSpeechRecognition, transcribeRaw } from '../services/speechRecognition'
import { askSenti, type ChatTurn } from '../services/assistantService'
import { systemContextForRequest } from '../services/systemInfo'
import { say, deviceLang } from '../services/greetingService'
import { runAction } from '../services/actions'
import { answerLocalCommand } from '../services/localCommands'
import { isMacroCancelPhrase } from '../services/macros'
import { useMacroStore } from './macroStore'
import { answerOfflineAction } from '../services/offlineActions'
import { connectivityMode, fullyOnline, stillOffline, unavailableLine } from '../services/connectivity'
import { clipboardContext, clipboardForRequest, clipboardReply } from '../services/clipboardContext'
import { editorContext, editorForRequest, editorReply } from '../services/editorContext'
import { documentContext, documentForRequest, documentReply, readDocumentForTurn } from '../services/documentContext'
import { isConversationEndPhrase, parseWake, parseDismiss } from '../services/wakeParse'
import { micCaptureAllowed } from '../services/permissionCatalog'
import { reportActivity } from '../services/statusReporter'
import { useCustomShortcutStore } from './customShortcutStore'
import { useSettingsStore } from './settingsStore'
import { useConversationLogStore } from './conversationLogStore'
import { useUiStore } from './uiStore'
import { useScreenContextStore } from './screenContextStore'
import { startScreenContext, stopScreenContext } from '../services/screenContext'
import type { Utterance } from '../types/audio'

/**
 * wakeStore — talking to Sentinel, hands-free.
 *
 * This is a CONVERSATION, not a command line. It has two phases:
 *
 *   dormant       — listening in the background, but staying out of your way.
 *                   It answers nothing until you engage it: say its name, say
 *                   hello, give it an order ("open Chrome"), or hit the talk
 *                   hotkey. That gate is the ONLY thing standing between you and
 *                   a machine that would otherwise answer the TV all day.
 *
 *   conversation  — once engaged, it is a real back-and-forth. EVERYTHING you
 *                   say goes to Senti and gets a spoken answer, with memory of
 *                   what came before — ask a question, count to ten, change the
 *                   subject, then tell it to do something. No wake word between
 *                   turns. It stays open for a while after each reply and drifts
 *                   back to dormant only after you've gone quiet, or when you
 *                   say "stop".
 *
 * PRIVACY: all of the listening is local. The mic feeds an on-device
 * voice-activity detector; only speech segments are transcribed by Whisper
 * running on this machine. Audio is never uploaded. Only the TEXT of what you
 * say — and only once a conversation is open — is sent to the assistant.
 */

export type WakeState =
  | 'off' // not listening at all
  | 'listening' // dormant, or between turns of a conversation
  | 'heard' // just engaged
  | 'working' // thinking / acting
  | 'speaking'

/**
 * Senti can be fully hidden (dismissed) while still listening. The window
 * disappears but the mic stays open — say a dismiss phrase and Senti vanishes;
 * say a wake phrase and it comes back. This is the "background buddy" mode.
 */
export type Visibility = 'visible' | 'hidden'

const MAX_UTTERANCE_SEC = 15
const SILENCE_FRAMES = 22
/** How long a conversation stays open after the last exchange. */
const CONVERSATION_IDLE_MS = 45_000
/** Turns of history sent for context — matches the backend's own cap. */
const HISTORY_TURNS = 12

let recorder: UtteranceRecorder | null = null
let unsubscribeLevel: (() => void) | null = null
let lastLevelAt = 0
interface ActiveUtterance {
  controller: AbortController
  reporting: boolean
}
let activeUtterance: ActiveUtterance | null = null

function cancelUtterance(): void {
  const active = activeUtterance
  if (!active) return
  activeUtterance = null
  active.controller.abort()
  if (active.reporting) reportActivity('Idle', false)
}

/**
 * A macro is the one thing a turn can be doing for a long time, so it is the
 * one case where Senti keeps an ear open mid-turn: an utterance said while a
 * macro runs is transcribed only to hear "stop" / "cancel". The macro's own
 * controller is aborted — not the turn — so the turn ends by saying which step
 * it stopped at. Anything else that was said is dropped, exactly as before.
 */
let cancelCheckInFlight = false
function cancelMacroIfAsked(utterance: Utterance): void {
  if (cancelCheckInFlight) return
  cancelCheckInFlight = true
  void transcribeRaw(utterance)
    .then(heard => {
      if (useMacroStore.getState().running && isMacroCancelPhrase(heard)) useMacroStore.getState().cancel()
    })
    .catch(() => { /* a transcription that failed cannot cancel anything */ })
    .finally(() => { cancelCheckInFlight = false })
}

/**
 * Microphone hot-plug. Without this, unplugging the mic Sentinel was using left
 * capture silent forever, and plugging the chosen mic back in did nothing until
 * a restart — both indistinguishable from "it just stopped hearing me".
 */
let micWatchInstalled = false
/** Listening stopped because every microphone disappeared; resume when one returns. */
let micLost = false
/** The chosen mic came back mid-conversation; switch once the conversation ends. */
let micSwitchPending = false
let reopening = false
let starting = false
let deviceChangeTimer: number | null = null

export const MIC_MUTED_KEY = 'senti:micMuted'

const readMicMuted = (): boolean => {
  try {
    return localStorage.getItem(MIC_MUTED_KEY) === '1'
  } catch {
    return false
  }
}

/** Module-level twin of the store's `muted`, so `start` can refuse without a store read. */
let micMuted = readMicMuted()

/** True while a conversation is open (every utterance is for Senti). */
let inConversation = false
/** Only unanswered automatic invitations are owned by the proactive caller. */
interface Invitation {
  signal: AbortSignal
  allowed?: () => boolean
  cancel: () => void
  adopted?: boolean
}
let invitation: Invitation | null = null
let idleTimer: number | null = null
/** The running back-and-forth, so replies have context. Cleared on exit. */
let history: ChatTurn[] = []

export interface WakeStore {
  state: WakeState
  /** What Senti is doing right now, shown in the HUD. */
  detail: string
  /** Last bounded editor reply, held only in memory so long results can be read after the HUD closes. */
  editorResult: string
  enabled: boolean
  /** True while a conversation is open — the orb shows it's actively yours. */
  talking: boolean
  /**
   * The last thing Senti transcribed, addressed to it or not. Shown in the
   * Control Center so "it can't hear me" is something you can actually see the
   * answer to — either nothing arrives (mic problem) or the words come out
   * wrong (the name was misheard). Held in memory only; never stored or sent.
   */
  lastHeard: string
  /**
   * Plain words for where listening actually is: starting up, running, or the
   * reason it isn't. Silence used to be the only symptom of a dead microphone,
   * a blocked permission or a speech model that wouldn't load — all three
   * looked identical from the outside, which made "it ignored me" impossible
   * to act on.
   */
  status: string
  /** Live microphone loudness, 0-1. Published only while the panel is open. */
  micLevel: number
  /** The loudness Senti counts as speech, on the same 0-1 scale as micLevel. */
  micThreshold: number
  /** Whether right now is being treated as speech — the meter turns green. */
  speaking: boolean
  /**
   * Whether the Senti window is fully hidden right now. While hidden the mic
   * stays open and Senti still listens — you just can't see it. A wake phrase
   * ("hey Senti", "buddy", your name) brings it back; a dismiss phrase ("shut
   * up", "go away", "close") hides it again.
   */
  hidden: boolean
  /**
   * The microphone is closed on purpose, from a quick command, until it is
   * unmuted. Sentinel keeps running; it simply hears nothing. Kept across
   * restarts, because a muted microphone should not come back on its own.
   */
  muted: boolean

  start: () => Promise<void>
  stop: () => void
  /** Close or reopen the microphone. Returns one line saying what happened. */
  setMicMuted: (muted: boolean) => Promise<string>
  /** Re-open the microphone after the user picks a different one. */
  switchMic: () => Promise<void>
  /** No signal for manual engagement; automatic invitations are revocable until answered. */
  engage: (signal?: AbortSignal, allowed?: () => boolean) => void
  /** Hide Senti completely — still listening, just invisible. */
  dismiss: () => void
  /** Bring Senti back — shows the window and opens a conversation. */
  restore: () => void
}

/**
 * A short rising two-tone chime the instant a conversation opens.
 *
 * You need an answer before Senti has finished thinking, or you're left
 * wondering whether it heard you at all. Synthesised with Web Audio so there's
 * no asset to load and no delay.
 */
function playWakeChime(): void {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new Ctx()
    const now = ctx.currentTime
    const gain = ctx.createGain()
    gain.connect(ctx.destination)
    gain.gain.setValueAtTime(0.0001, now)
    gain.gain.exponentialRampToValueAtTime(0.16, now + 0.03)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.5)

    for (const [freq, at] of [[660, 0], [990, 0.09]] as const) {
      const osc = ctx.createOscillator()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, now + at)
      osc.connect(gain)
      osc.start(now + at)
      osc.stop(now + at + 0.4)
    }
    window.setTimeout(() => void ctx.close().catch(() => {}), 900)
  } catch {
    // No audio device — the orb still shows.
  }
}

function setHud(visible: boolean) {
  try {
    if (visible) void window.senti?.hudShow?.()
    else void window.senti?.hudHide?.()
  } catch {
    // no bridge in a browser — fine
  }
}

/** "stop", "that's all", "never mind" — ways to end the conversation by voice. */
function isEndPhrase(textRaw: string): boolean {
  return isConversationEndPhrase(textRaw)
}

function activeCustomTriggers(): string[] {
  return useCustomShortcutStore.getState().shortcuts.map((s) => s.phrase)
}

/** Keep the conversation open; slide the idle timeout forward. */
function keepConversationAlive(): void {
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => endConversation(false), CONVERSATION_IDLE_MS)
}

function releaseInvitation(adopted = false): void {
  if (!invitation) return
  invitation.adopted = adopted
  invitation.signal.removeEventListener('abort', invitation.cancel)
  invitation = null
}

function beginConversation(signal?: AbortSignal, allowed?: () => boolean): void {
  // Never hand an already manual conversation back to an automatic caller.
  if (signal && ((inConversation && !invitation) || allowed?.() === false || signal.aborted)) return
  releaseInvitation(!signal)
  if (signal) {
    const pending: Invitation = {
      signal,
      allowed,
      cancel: () => { if (invitation === pending) endConversation(false) },
    }
    invitation = pending
    signal.addEventListener('abort', pending.cancel, { once: true })
  }
  const first = !inConversation
  inConversation = true
  if (first) {
    history = []
    useConversationLogStore.getState().beginConversation()
    playWakeChime()
  }
  useWakeStore.setState({ talking: true, state: 'heard', detail: 'Listening…' })
  if (!inConversation) return // a store subscriber may have cancelled the invitation
  // An automatic invitation inherits the already-visible, policy-checked HUD.
  if (!signal) setHud(true)
  keepConversationAlive()
}

function endConversation(spokenOff: boolean): void {
  // An unanswered automatic invitation can retract while Whisper is running.
  // Its transcript cannot answer that invitation, but an explicit wake can
  // still take the normal dormant path. An adopted/manual turn cannot survive
  // the end of its conversation, even if another conversation opens next.
  if (!invitation || spokenOff) cancelUtterance()
  releaseInvitation()
  inConversation = false
  history = []
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  useWakeStore.setState({ talking: false, state: 'listening', detail: '' })
  setHud(false)
  if (spokenOff) void say({ text: 'Okay.', audio: null }, deviceLang())
  if (micSwitchPending) void reopenMic()
}

/**
 * Re-open capture on the best microphone available right now (the chosen
 * one if it's connected, else the Windows default), WITHOUT disturbing the
 * rest of the listening state: visibility, conversation and the level meter
 * all carry on. Only the audio source changes.
 */
async function reopenMic(): Promise<void> {
  if (reopening || useWakeStore.getState().state === 'off') return
  reopening = true
  micSwitchPending = false
  try {
    recorder?.stop()
    audioCapture.stop()
    try {
      await audioCapture.start()
    } catch {
      // Nothing left to listen on. Stop properly — the orb must not keep
      // claiming it can hear you — and resume when a mic is plugged back in.
      useWakeStore.getState().stop()
      micLost = true
      useWakeStore.setState({
        status: 'Your microphone was disconnected. Plug one in and Senti will start listening again.',
      })
      return
    }
    recorder?.start(audioCapture)
    useWakeStore.setState({ status: listeningStatus(audioCapture.getStatus().fallbackFrom) })
  } finally {
    reopening = false
  }
}

/** Debounced: Windows fires several devicechange events per plug/unplug. */
function onDeviceChange(): void {
  if (deviceChangeTimer !== null) clearTimeout(deviceChangeTimer)
  deviceChangeTimer = window.setTimeout(() => {
    deviceChangeTimer = null
    void (async () => {
      const store = useWakeStore.getState()
      if (store.state === 'off') {
        if (micLost && useSettingsStore.getState().permissions.alwaysListening) {
          micLost = false
          await store.start()
        }
        return
      }
      // On the fallback because the chosen mic was missing — is it back?
      if (!audioCapture.getStatus().fallbackFrom) return
      const back = resolveMic(AudioCapture.savedMic(), await AudioCapture.inventory())
      if (back.kind !== 'chosen' && back.kind !== 'relabeled') return
      // Don't yank the mic out from under someone mid-sentence.
      if (inConversation || activeUtterance) micSwitchPending = true
      else await reopenMic()
    })()
  }, 800)
}

function installMicWatch(): void {
  if (micWatchInstalled) return
  micWatchInstalled = true
  audioCapture.onDeviceLost(() => void reopenMic())
  try {
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
  } catch {
    // no mediaDevices (tests / browser without media) — nothing to watch
  }
}

/** Hide Senti completely — window disappears, mic stays open, listening continues. */
function dismissSenti(): void {
  cancelUtterance()
  if (inConversation) endConversation(false)
  else setHud(false)
  const state = useWakeStore.getState().state === 'off' ? 'off' : 'listening'
  useWakeStore.setState({ hidden: true, state, detail: '' })
  void window.senti?.hideWindow?.()
  void say({ text: 'Okay.', audio: null }, deviceLang())
  // Stop watching the screen while hidden — the user dismissed Sentinel, which
  // means they want it out of the way for now.
  stopScreenContext()
}

/** Bring Sentinel back — shows the window and opens a conversation. */
function restoreSenti(signal?: AbortSignal): void {
  useWakeStore.setState({ hidden: false, state: 'heard', detail: 'Listening…' })
  if (signal?.aborted) return
  setHud(true)
  void window.senti?.restoreWindow?.()
  const { watchScreen, seeScreen } = useSettingsStore.getState().permissions
  if (!signal?.aborted && watchScreen && seeScreen) startScreenContext()
}

export const useWakeStore = create<WakeStore>((set, get) => ({
  state: 'off',
  detail: '',
  editorResult: '',
  enabled: false,
  talking: false,
  lastHeard: '',
  status: 'Not listening.',
  micLevel: 0,
  micThreshold: 0,
  speaking: false,
  hidden: false,
  muted: readMicMuted(),

  start: async () => {
    if (get().state !== 'off' || starting) return
    // Muted is muted: nothing restarts the microphone — not a plug-in event,
    // not a different microphone being chosen — until it is unmuted.
    if (micMuted) return
    // The microphone is only ever opened for an explicitly granted voice
    // permission — never on a fresh install that hasn't been through the
    // permission flow, and never after the user declined it.
    if (!micCaptureAllowed(useSettingsStore.getState())) return
    // Guards the seconds spent loading the model and opening the mic, during
    // which state is still 'off' — a second start() then would open a second,
    // leaked microphone stream.
    starting = true

    // Load the speech model + mic. Retry once — a cold start right after
    // unlock can lose the race for the mic, and we must not end up silently
    // not listening.
    //
    // The two are loaded separately so a failure can say WHICH one broke. They
    // used to share one catch, and "Senti is quiet" was the only symptom of
    // either.
    set({ status: 'Starting up…' })
    installMicWatch()
    micLost = false
    let started = false
    let why = ''
    let noMic = false
    for (let attempt = 0; attempt < 2 && !started; attempt++) {
      try {
        await loadSpeechRecognition()
      } catch {
        why = 'The speech model could not load, so Senti cannot understand you.'
        noMic = false
        await new Promise((r) => setTimeout(r, 1200))
        continue
      }
      try {
        await audioCapture.start()
        started = true
      } catch {
        why = 'No microphone. Check that one is plugged in and that Windows lets Senti use it.'
        noMic = true
        await new Promise((r) => setTimeout(r, 1200))
      }
    }
    if (!started) {
      // A missing mic fixes itself when one is plugged in — pick it up then.
      micLost = noMic
      starting = false
      set({ state: 'off', detail: '', status: why || 'Listening could not start.' })
      return
    }

    // Mirror the microphone level so the Control Center can show it moving.
    // Only while the panel is open: at ~20 frames a second this would
    // otherwise re-render the orb for no reason.
    unsubscribeLevel?.()
    unsubscribeLevel = audioCapture.subscribe((_frame, level) => {
      if (!useUiStore.getState().settingsOpen) return
      const now = Date.now()
      if (now - lastLevelAt < 90) return
      lastLevelAt = now
      // Publish the speech cutoff alongside the level. Seeing the bar without
      // the line it has to cross tells you the mic works but not whether Senti
      // considers you audible — which is the actual question.
      const threshold = recorder?.getThreshold() ?? 0.02
      useWakeStore.setState({
        micLevel: Math.min(1, level.rms * 6),
        micThreshold: Math.min(1, threshold * 6),
        speaking: level.rms >= threshold,
      })
    })

    recorder?.stop()
    recorder = new UtteranceRecorder({
      maxUtteranceSec: MAX_UTTERANCE_SEC,
      silenceHangoverFrames: SILENCE_FRAMES,
    })
    recorder.onUtterance((u) => void onUtterance(u))
    recorder.start(audioCapture)
    starting = false
    set({
      state: 'listening',
      detail: '',
      enabled: true,
      status: listeningStatus(audioCapture.getStatus().fallbackFrom),
      hidden: false,
    })
    const { watchScreen, seeScreen } = useSettingsStore.getState().permissions
    if (watchScreen && seeScreen) startScreenContext()
  },

  stop: () => {
    // A macro started by voice ends with its turn: cancelUtterance aborts the
    // turn's signal, which the macro runner is linked to.
    cancelUtterance()
    releaseInvitation()
    stopScreenContext()
    micLost = false
    micSwitchPending = false
    unsubscribeLevel?.()
    unsubscribeLevel = null
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    inConversation = false
    history = []
    recorder?.stop()
    recorder = null
    audioCapture.stop()
    setHud(false)
    set({ state: 'off', detail: '', enabled: false, talking: false, hidden: false, status: 'Not listening.', micLevel: 0 })
  },

  engage: (signal, allowed) => {
    if (get().state === 'off') return
    beginConversation(signal, allowed)
  },

  switchMic: async () => {
    if (get().state === 'off') {
      // Not listening (maybe because the old mic was missing) — try again on the new one.
      if (useSettingsStore.getState().permissions.alwaysListening && useSettingsStore.getState().setupCompleted) {
        await get().start()
      }
      return
    }
    await reopenMic()
  },

  dismiss: () => {
    dismissSenti()
  },

  setMicMuted: async (muted) => {
    if (muted === micMuted) {
      return muted ? 'The microphone is already muted.' : 'The microphone is not muted.'
    }
    micMuted = muted
    try {
      localStorage.setItem(MIC_MUTED_KEY, muted ? '1' : '0')
    } catch {
      // Muted for this session only.
    }
    if (muted) {
      // The ordinary stop: it closes the capture, ends any conversation and
      // reports the end of a turn to the dashboard, exactly as switching
      // "Listen for its name" off would.
      get().stop()
      set({ muted: true, status: 'Microphone muted. Sentinel is not listening until you unmute it.' })
      return 'Microphone muted. Sentinel is no longer listening.'
    }
    set({ muted: false })
    // Reopening is held to the same condition as every other start: the
    // permission must be on. Unmuting never switches a permission on.
    if (!micCaptureAllowed(useSettingsStore.getState())) {
      set({ status: 'Microphone unmuted, but listening is switched off in Settings.' })
      return 'Microphone unmuted. Listening is switched off in Settings.'
    }
    await get().start()
    return get().state === 'listening'
      ? 'Microphone unmuted. Listening again.'
      : get().status
  },

  restore: () => {
    restoreSenti()
  },
}))

async function onUtterance(utterance: Utterance): Promise<void> {
  if (activeUtterance) {
    if (useMacroStore.getState().running && utterance.duration >= 0.4) cancelMacroIfAsked(utterance)
    return
  }
  if (useWakeStore.getState().state === 'off' || utterance.duration < 0.4) return

  const active: ActiveUtterance = { controller: new AbortController(), reporting: false }
  activeUtterance = active
  const { signal } = active.controller
  const invitationAtCapture = invitation
  /** Set once the words are understood and being acted on — after that, a failure is owed an answer. */
  let answering = false
  try {
    const heard = (await transcribeRaw(utterance)).trim()
    if (!heard || signal.aborted) return
    useWakeStore.setState({ lastHeard: heard })
    if (signal.aborted) return

    // Quiet hours may have started while Whisper was working, before the timer
    // delivers an abort. Close only that invitation; an explicit wake still
    // gets the normal dormant wake-word path below.
    const pending = invitation
    if (pending && (pending.signal.aborted || pending.allowed?.() === false)) pending.cancel()
    if (signal.aborted) return

    if (inConversation) {
      // An in-flight transcript belongs to its original invitation, even if a
      // new conversation opened meanwhile. A hotkey can adopt that invitation;
      // an explicit spoken wake can always engage the new conversation itself.
      const customTriggers = activeCustomTriggers()
      const stale = invitation !== invitationAtCapture && (invitation !== null || !invitationAtCapture?.adopted)
      if (stale && !parseWake(heard, customTriggers).woke) return
      if (isEndPhrase(heard)) {
        endConversation(true)
        return
      }
      releaseInvitation(true) // the user owns this conversation from the first accepted turn
      keepConversationAlive()
      answering = true
      await handleTurn(heard, active)
      return
    }

    const customTriggers = activeCustomTriggers()
    const storeNow = useWakeStore.getState()
    if (storeNow.hidden) {
      const { woke, command } = parseWake(heard, customTriggers)
      if (!woke) return
      restoreSenti(signal)
      if (signal.aborted) return
      beginConversation()
      answering = !!command
      if (command) await handleTurn(command, active)
      else await ackEngaged(signal)
      return
    }

    const dismissResult = parseDismiss(heard)
    if (dismissResult.dismissed) {
      dismissSenti()
      return
    }

    const { woke, command } = parseWake(heard, customTriggers)
    if (!woke) return

    beginConversation()
    answering = !!command
    if (command) await handleTurn(command, active)
    else await ackEngaged(signal)
  } catch {
    if (signal.aborted) return
    // An IPC failure is not a successful action. Don't leave the conversation
    // stuck working, holding the machine awake indefinitely — and, once a
    // request was understood, don't leave the person guessing whether it went
    // through: say that it didn't.
    active.reporting = false
    reportActivity('Voice request interrupted', false)
    if (inConversation && answering) {
      const sorry = 'Something went wrong on my side. Try that again.'
      useWakeStore.setState({ state: 'speaking', detail: sorry })
      try {
        if (!signal.aborted) await say({ text: sorry, audio: null }, deviceLang())
      } catch { /* the HUD already says it */ }
      if (!signal.aborted && inConversation) useWakeStore.setState({ state: 'listening', detail: 'Listening…' })
    } else if (inConversation) {
      useWakeStore.setState({ state: 'listening', detail: 'Request interrupted.' })
    }
  } finally {
    if (activeUtterance === active) {
      activeUtterance = null
      if (inConversation) keepConversationAlive()
    }
  }
}

/** A fast, local "I'm here" when you open with just the name — no round-trip. */
async function ackEngaged(signal: AbortSignal): Promise<void> {
  if (signal.aborted || !inConversation) return
  const acks = ['Yeah?', "I'm listening.", 'Go ahead.', "What's up?"]
  const text = acks[Math.floor(Math.random() * acks.length)]
  useWakeStore.setState({ state: 'speaking', detail: text })
  if (signal.aborted) return
  await say({ text, audio: null }, deviceLang())
  if (!signal.aborted && inConversation) useWakeStore.setState({ state: 'listening', detail: 'Listening…' })
}

/**
 * Speak a finished reply and fold it into the conversation.
 *
 * Shared by the local fast-path and the model path so both behave identically
 * from the user's side: same history, same HUD, same spoken playback.
 */
async function deliverReply(
  active: ActiveUtterance,
  userText: string,
  spoken: string,
  audio: string | null,
  { editorResult = false, keep = true, localOnly = editorResult }: {
    editorResult?: boolean
    /** Failure notices and privacy-sensitive turns do not become chat history. */
    keep?: boolean
    localOnly?: boolean
  } = {}
): Promise<void> {
  const { signal } = active.controller
  if (signal.aborted || !inConversation) return
  const lang = deviceLang()

  if (editorResult && useSettingsStore.getState().permissions.codeBridge) {
    useWakeStore.setState({ editorResult: spoken })
    if (signal.aborted) return
  }
  if (keep && !editorResult && !localOnly && userText.length <= 4000 && spoken.length <= 4000) {
    history.push({ role: 'user', content: userText }, { role: 'assistant', content: spoken })
    history = history.slice(-HISTORY_TURNS)
    // The same line decides what the model remembers and what the local,
    // searchable history keeps: private turns go to neither.
    void useConversationLogStore.getState().record(userText, spoken)
  }
  // The dashboard heartbeat must not contain a transcript or private results.
  active.reporting = false
  reportActivity(editorResult ? 'Local VS Code request finished' : 'Voice request finished', false)
  if (signal.aborted) return

  // Prevent a private reply from being transcribed back into the conversation.
  // stop() also discards the recorder's pre-roll.
  const paused = localOnly ? recorder : null
  paused?.stop()
  useWakeStore.setState({ state: 'speaking', detail: spoken })
  try {
    if (signal.aborted) return
    await Promise.all([
      say({ text: spoken, audio: localOnly ? null : audio, localOnly }, lang),
      // Keep the HUD readable even on a machine with no speech service.
      editorResult ? new Promise(r => setTimeout(r, 2200)) : undefined,
    ])
  } finally {
    if (paused && recorder === paused) paused.start(audioCapture)
  }

  if (!signal.aborted && inConversation) useWakeStore.setState({ state: 'listening', detail: 'Listening…' })
}

/** One turn of the conversation: you said something, Senti answers (or acts). */
async function handleTurn(text: string, active: ActiveUtterance): Promise<void> {
  const { signal } = active.controller
  if (signal.aborted || !inConversation) return
  // Editor approval and configured tests may legitimately take longer than
  // the idle timeout. That timer is for silence BETWEEN turns, not active work.
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = null
  setHud(true)
  if (signal.aborted) return
  useWakeStore.setState({ state: 'working', detail: text })
  if (signal.aborted) return
  // Fast path first: time, date, battery, volume and open/close app are
  // answered from this machine with no round-trip — no snapshot, no memory
  // recall, no network. Anything the matcher doesn't claim (or the OS doesn't
  // recognise) falls through to the model untouched.
  const local = await answerLocalCommand(text, signal)
  if (signal.aborted) return
  if (local) {
    await deliverReply(active, text, local.text, local.audio, { localOnly: local.private })
    return
  }

  // Editor context ("explain this" with a code editor focused) is read HERE
  // on the same terms: only when this request points at the editor. When it
  // points at it but nothing can be read, that is answered from here.
  const editor = await editorForRequest(text, signal)
  if (signal.aborted) return
  const editorLine = editorReply(editor)
  if (editorLine !== null) {
    await deliverReply(active, text, editorLine, null, { keep: false })
    return
  }

  // Clipboard context is read HERE and nowhere else: not on a timer, not in
  // the background, and only when this request itself points at the clipboard.
  // When it points at it but cannot be used (an image, a file, an empty
  // clipboard), that is answered from here and never reaches the model.
  const clipboard = await clipboardForRequest(text, signal)
  if (signal.aborted) return
  const clipboardLine = clipboardReply(clipboard)
  if (clipboardLine !== null) {
    await deliverReply(active, text, clipboardLine, null, { keep: false })
    return
  }

  // A document the user named ("summarize report.pdf") is read HERE, once, and
  // only after they approved that specific file. When it cannot be read, the
  // reason is said plainly instead of the model guessing at a file it never saw.
  const document = await documentForRequest(text, signal)
  if (signal.aborted) return
  const documentLine = documentReply(document)
  if (documentLine !== null) {
    await deliverReply(active, text, documentLine, null, { keep: false })
    return
  }

  // Everything past this point needs the model. When it can't be reached, two
  // things still hold: an action on the local allowlist that can be recognised
  // from the words alone is carried out, and anything else is answered at once
  // with a plain "I'm offline" — never a wait on a connection that isn't there.
  if (!fullyOnline()) {
    const acted = await answerOfflineAction(text, signal)
    if (signal.aborted) return
    if (acted) {
      await deliverReply(active, text, acted.text, null, { localOnly: acted.private })
      return
    }
    if (connectivityMode() === 'offline') {
      const offline = await stillOffline()
      if (signal.aborted) return
      if (offline) {
        await deliverReply(active, text, unavailableLine(), null, { keep: false })
        return
      }
    }
  }

  active.reporting = true
  reportActivity('Responding to a voice request', true)
  if (signal.aborted) return

  const lang = deviceLang()
  const diagnostics = await systemContextForRequest(text, signal)
  if (signal.aborted) return
  if (diagnostics.denied) {
    await deliverReply(active, text, diagnostics.denied, null, { keep: false })
    return
  }
  const userTurn: ChatTurn = { role: 'user', content: text }

  // Attach recent screen context only when opt-in background watching is active.
  const { watchScreen, seeScreen } = useSettingsStore.getState().permissions
  const screenCtx = useScreenContextStore.getState().current
  const ctxFresh = !!screenCtx && Date.now() - screenCtx.ts < 5 * 60_000
  const ctxForLlm =
    watchScreen && seeScreen && screenCtx && ctxFresh
      ? { summary: screenCtx.summary, apps: screenCtx.apps, activity: screenCtx.activity, label: screenCtx.label }
      : undefined

  const reply = await askSenti(
    [...history, userTurn].slice(-HISTORY_TURNS),
    lang,
    diagnostics.system ?? null,
    ctxForLlm,
    true,
    undefined,
    clipboardContext(clipboard),
    editorContext(editor),
    signal,
    documentContext(document)
  )
  if (signal.aborted) return
  if (reply.failure) {
    // Found out the hard way that the model is unavailable. The same local
    // allowlist applies; failing that, say so — and keep the apology out of
    // the history the model sees once it is back.
    const acted = await answerOfflineAction(text, signal)
    await deliverReply(active, text, acted?.text ?? reply.text, null, { keep: !!acted, localOnly: acted?.private })
    return
  }
  let spoken = reply.text
  let audio = reply.audio
  const actionName = reply.action?.name
  // These results may contain personal data. A screen/clipboard context is for
  // the current answer, not a permanent attachment to later chats.
  const privateResult =
    actionName === 'look_at_screen' ||
    actionName === 'set_reminder' ||
    actionName === 'remember' ||
    actionName === 'recent_changes' ||
    actionName === 'daily_briefing' ||
    actionName === 'search_conversations' ||
    actionName === 'read_document'
  const editorResult = !!actionName && isEditorAction(actionName)
  const localOnly = editorResult || privateResult || !!(reply.localOnly || reply.private)
  if (reply.action) {
    useWakeStore.setState({ detail: 'Working…' })
    if (signal.aborted) return
    // A document the model asked for is read here, then answered from — the
    // file's text is context for a real answer, never something to read aloud
    // verbatim. Same consent gate as the fast path, because it is the same call.
    if (reply.action.name === 'read_document') {
      const args = reply.action.args ?? {}
      const target = typeof args.path === 'string' && args.path.trim()
        ? args.path
        : typeof args.query === 'string' ? args.query : ''
      const use = await readDocumentForTurn({
        request: text,
        via: 'voice',
        target: typeof args.root === 'string' && args.root.trim() ? { root: args.root, path: target } : target,
        chunk: typeof args.chunk === 'number' ? args.chunk : 1,
        signal,
      })
      if (signal.aborted) return
      const line = documentReply(use)
      if (line !== null) {
        await deliverReply(active, text, line, null, { keep: false })
        return
      }
      const grounded = await askSenti(
        [...history, userTurn].slice(-HISTORY_TURNS),
        lang, diagnostics.system ?? null, ctxForLlm, true, undefined, null, null, signal, documentContext(use)
      )
      if (signal.aborted) return
      await deliverReply(active, text, grounded.text, null, { keep: false, localOnly: true })
      return
    }
    const outcome = await runAction(reply.action, 'voice', signal)
    if (outcome !== null) {
      spoken = outcome
      audio = null // the model's recording describes a prediction, not this outcome
    }
  }

  await deliverReply(active, text, spoken, audio, { editorResult, localOnly })
}
