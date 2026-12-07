import { isEditorAction } from '../../../shared/codeBridgeActions'
import { create } from 'zustand'
import { audioCapture, AudioCapture } from '../services/audioCapture'
import { listeningStatus, resolveMic, stripAliasPrefix, type MicInventory } from '../services/micChoice'
import { UtteranceRecorder } from '../services/utteranceRecorder'
import { loadSpeechRecognition, transcribeRaw } from '../services/speechRecognition'
import { askSenti, type ChatTurn } from '../services/assistantService'
import { getSystemSnapshot, describeSystem } from '../services/systemInfo'
import { say, deviceLang } from '../services/greetingService'
import { runAction } from '../services/actions'
import { parseWake, parseDismiss } from '../services/wakeParse'
import { reportActivity } from '../services/statusReporter'
import { useSettingsStore } from './settingsStore'
import { useUiStore } from './uiStore'
import { useScreenContextStore } from './screenContextStore'
import { stopScreenContext } from '../services/screenContext'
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
/** Owns the busy gate from transcription through playback, independent of mic replacement. */
type VoiceTurn = { reportingWork: boolean }
let activeTurn: VoiceTurn | null = null

/**
 * Microphone hot-plug. Without this, unplugging the mic Sentinel was using left
 * capture silent forever, and plugging the chosen mic back in did nothing until
 * a restart — both indistinguishable from "it just stopped hearing me".
 */
let micWatchInstalled = false
/** stop() invalidates the session, including every async continuation that owns it. */
type MicSession = {
  waitingForMic: boolean
  pickerRevision: number
  recovering: boolean
  activeId?: string | null
  exactRecovery?: boolean
  cancelInventory?: () => void
  healthySeconds: number
  lastFrameAt?: number
  live?: Pick<WakeStore, 'status' | 'micNotice'>
  routeLabel?: string | null // last observed default/communications route
  /** Exact recovery opens since the last PCM on each input. Only detach/reselect clears a failed input. */
  tried: Set<string>
  stalledInventory?: string
}
let session: MicSession | null = null
let opening: { owner: MicSession; done: Promise<void> } | null = null
let captureRevision = 0
let captureReady = false
/** Private playback can outlive its turn. Only the last playback may unmute capture. */
let privatePlaybacks = 0
/** The chosen mic came back mid-conversation; recheck once the conversation ends. */
let micSwitchPending = false
let deviceChangeTimer: number | null = null
let deviceChangeRevision = 0

/** True while a conversation is open (every utterance is for Senti). */
let inConversation = false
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
  micNotice: { kind: 'fallback'; label: string } | { kind: 'paused' } | null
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

  start: () => Promise<void>
  stop: () => void
  /** Re-open the microphone after the user picks a different one. */
  switchMic: () => Promise<void>
  /** Only an explicit talk hotkey may reopen a dismissed window. */
  engage: (source?: 'hotkey') => void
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
  const t = textRaw.toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim()
  const enders = [
    'stop', 'stop listening', 'thats all', 'that is all', 'nevermind', 'never mind',
    'go to sleep', 'goodbye', 'bye', 'bye senti', 'thanks thats all', 'were done',
    'we are done', 'that will be all', 'dismiss', 'shut up', 'be quiet', 'quiet',
  ]
  return enders.includes(t)
}

/** Keep the conversation open; slide the idle timeout forward. */
function keepConversationAlive(): void {
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => endConversation(false), CONVERSATION_IDLE_MS)
}

/** An input can pause mid-turn without invalidating the utterance already captured. */
function canListen(): boolean {
  return captureReady && useWakeStore.getState().micNotice?.kind !== 'paused'
}

function sourceMuted(): boolean {
  // The pause notice is debounced; a physical mute must protect the source immediately.
  return audioCapture.isSourceMuted?.() ?? false
}

function restingState(detail = ''): Pick<WakeStore, 'state' | 'detail'> {
  return canListen() ? { state: 'listening', detail } : { state: 'off', detail: '' }
}

// Let a valid answer finish even if the input is no longer available for a follow-up.
function pausedPresentation(): Partial<Pick<WakeStore, 'state' | 'detail'>> {
  const { state } = useWakeStore.getState()
  return state === 'working' || state === 'speaking' ? {} : { state: 'off', detail: '' }
}

function resumeRecorder(): void {
  // Hidden is intentional: a dismissed window still listens for its wake phrase.
  if (privatePlaybacks === 0 && canListen()) recorder?.start(audioCapture)
}

function heardState(): Pick<WakeStore, 'state' | 'detail'> {
  return canListen() ? { state: 'heard', detail: 'Listening…' } : { state: 'off', detail: '' }
}

function beginConversation(): void {
  const first = !inConversation
  inConversation = true
  if (first) {
    history = []
    playWakeChime()
  }
  useWakeStore.setState({ talking: true, ...heardState() })
  setHud(true)
  keepConversationAlive()
}

function clearConversation(): void {
  const abandoned = activeTurn
  activeTurn = null
  if (abandoned?.reportingWork) reportActivity('Idle', false)
  inConversation = false
  history = []
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = null
}

function endConversation(spokenOff: boolean): void {
  clearConversation()
  useWakeStore.setState({ talking: false, ...restingState() })
  setHud(false)
  if (spokenOff) void say({ text: 'Okay.', audio: null }, deviceLang())
  if (micSwitchPending) onDeviceChange()
}

function current(owner: MicSession): boolean {
  return session === owner && useSettingsStore.getState().permissions.alwaysListening
}

/** Join duplicate requests. A stop/start waits for the stale open to release its stream first. */
function openMic(owner: MicSession): Promise<void> {
  if (!current(owner)) return Promise.resolve()
  if (opening) {
    return opening.owner === owner ? opening.done : opening.done.then(() => openMic(owner))
  }
  ++captureRevision
  const done = Promise.resolve().then(() => openForSession(owner)).finally(() => { opening = null })
  opening = { owner, done }
  return done
}

function forgetDetached(owner: MicSession, inventory: MicInventory): void {
  for (const id of owner.tried) {
    if (id ? !inventory.inputs.some(m => m.id === id) : !inventory.windowsDefault) owner.tried.delete(id)
  }
}

function preferredPhysical(owner: MicSession, inventory: MicInventory): string | undefined {
  const choice = resolveMic(AudioCapture.savedMic(), inventory)
  if (choice.kind === 'missing') return undefined
  if (choice.kind !== 'default' && choice.id !== 'communications') return choice.id
  const label = choice.kind === 'default' ? inventory.windowsDefault || owner.routeLabel : owner.routeLabel
  const matches = inventory.inputs.filter(m => m.label === label)
  return matches.length === 1 ? matches[0].id : undefined
}

function permissionDenied(err: unknown): boolean {
  return ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes((err as DOMException | null)?.name ?? '')
}

/** enumerateDevices, like getUserMedia, can hang during driver loss. Don't let it own the next session. */
async function recoveryInventory(owner: MicSession): Promise<MicInventory> {
  const cancelled = new Promise<never>((_resolve, reject) => {
    owner.cancelInventory = () => reject(new Error('Microphone inventory unavailable'))
  })
  const timer = setTimeout(() => owner.cancelInventory?.(), 5_000)
  try {
    return await Promise.race([AudioCapture.inventory(), cancelled])
  } finally {
    clearTimeout(timer)
    owner.cancelInventory = undefined
  }
}

/** Try a listed preferred mic once, then distinct physical inputs, never an alias of a failed mic. */
async function openRecoveryInput(owner: MicSession, revision: number) {
  const inventory = await recoveryInventory(owner)
  const wanted = () => current(owner) && revision === owner.pickerRevision
  if (!wanted()) return
  forgetDetached(owner, inventory)
  owner.stalledInventory = inventoryKey(inventory)
  const preferred = preferredPhysical(owner, inventory)
  const byId = (id?: string | null) => inventory.inputs.find(m => m.id === id)
  const byLabel = (label?: string | null) => inventory.inputs.find(m => m.label === label)
  const candidates = [byId(preferred), byId(owner.activeId), byLabel(inventory.windowsDefault), ...inventory.inputs]
  // Some drivers expose only the Windows alias. Still bound that route to one recovery attempt.
  if (!inventory.inputs.length && inventory.windowsDefault) candidates.push({ id: '', label: inventory.windowsDefault })
  for (const mic of candidates) {
    if (!mic || owner.tried.has(mic.id)) continue
    owner.tried.add(mic.id)
    try {
      await audioCapture.start({ deviceId: mic.id })
    } catch (err) {
      if (!wanted()) return
      if (permissionDenied(err)) {
        owner.tried.delete(mic.id) // permission isn't a hardware failure; don't route around it
        throw err
      }
      continue
    }
    const saved = AudioCapture.savedMic()
    const followingRoute = !saved.id || saved.id === 'default' || saved.id === 'communications'
    const onPreferred = mic.id === preferred || (followingRoute && !mic.id)
    const fallbackFrom = onPreferred ? null : saved.label || owner.routeLabel || 'your preferred microphone'
    return { ...mic, fallbackFrom }
  }
  throw new Error('No remaining microphone inputs')
}

async function openForSession(owner: MicSession): Promise<void> {
  if (!current(owner)) return
  const initial = !recorder
  micSwitchPending = false
  owner.waitingForMic = false
  captureReady = false
  if (initial) useWakeStore.setState({ status: 'Starting up…' })
  else {
    recorder?.stop() // discard pre-roll from the previous stream
    audioCapture.stop()
    useWakeStore.setState({ status: 'Reconnecting microphone…', micLevel: 0, micThreshold: 0, speaking: false })
  }

  // Retry a cold start once (the mic can still be busy right after unlock).
  for (let attempt = 0; current(owner); attempt++) {
    let loadingModel = initial
    let revision = owner.pickerRevision
    let recovered: Awaited<ReturnType<typeof openRecoveryInput>>
    try {
      if (initial) await loadSpeechRecognition()
      if (!current(owner)) return
      loadingModel = false
      revision = owner.pickerRevision
      if (owner.recovering) recovered = await openRecoveryInput(owner, revision)
      else await audioCapture.start()
      if (!current(owner)) {
        audioCapture.stop()
        return
      }
      if (revision !== owner.pickerRevision) {
        // The picker changed while getUserMedia was pending. Use its latest choice.
        audioCapture.stop()
        continue
      }
    } catch (err) {
      if (!current(owner)) return
      if (!loadingModel) {
        audioCapture.stop()
        if (revision !== owner.pickerRevision) continue
      }
      if (initial && !owner.recovering && attempt === 0 && !permissionDenied(err)) {
        await new Promise(r => setTimeout(r, 1200))
        continue
      }
      owner.waitingForMic = !loadingModel
      pauseListening(loadingModel
        ? 'The speech model could not load, so Senti cannot understand you.'
        : 'Listening paused. Check microphone permissions, reselect an input in Settings or reconnect a microphone.', !loadingModel)
      return
    }

    owner.recovering = false
    owner.stalledInventory = undefined
    owner.healthySeconds = 0
    owner.lastFrameAt = undefined
    owner.exactRecovery = !!recovered
    owner.activeId = recovered?.id ?? audioCapture.getActiveDeviceId?.()
    const capture = audioCapture.getStatus()
    if (!recovered) owner.routeLabel = stripAliasPrefix(capture.deviceLabel || '')
    const fallbackFrom = recovered ? recovered.fallbackFrom : capture.fallbackFrom
    const label = capture.deviceLabel || recovered?.label || 'the Windows default'
    const status = fallbackFrom
      ? `Listening on ${label} (${recovered ? 'temporary fallback' : 'Windows default'}) — “${fallbackFrom}” is unavailable.`
      : listeningStatus(null)
    captureReady = true
    if (initial) installRecorder()
    // A capture transition does not own HUD visibility, conversation history, or screen watching.
    owner.live = { status, micNotice: fallbackFrom ? { kind: 'fallback', label } : null }
    useWakeStore.setState({ enabled: true, ...owner.live,
      ...(useWakeStore.getState().state === 'off' ? { state: 'listening' } as const : {}) })
    resumeRecorder()
    return
  }
}

function inventoryKey({ inputs, windowsDefault }: MicInventory): string {
  return JSON.stringify([windowsDefault, inputs.map(m => m.id).sort()])
}

async function checkDevices(owner: MicSession, event: number): Promise<void> {
  // An event may describe the old stream, or a reconnect during a failed open.
  // Inspect the result of that open rather than racing another one against it.
  if (opening) await opening.done
  if (!current(owner) || (!captureReady && !owner.waitingForMic)) return
  const revision = captureRevision
  const stale = () => !current(owner) || event !== deviceChangeRevision || revision !== captureRevision
  const inventory = await AudioCapture.inventory()
  if (stale() || inventory.unavailable) return
  forgetDetached(owner, inventory)
  if (owner.waitingForMic) {
    if (!inventory.inputs.length && !inventory.windowsDefault) {
      owner.stalledInventory = undefined // actual unplug: accept even the same device on reconnect
      return
    }
    if (owner.stalledInventory === inventoryKey(inventory)) return
    await openMic(owner)
    return
  }
  const active = owner.activeId
  // Chromium may report only an alias ID, but name the physical input in the track label.
  const physical = active && active !== 'default' && active !== 'communications'
  const label = audioCapture.getStatus().deviceLabel || ''
  const aliasLabel = stripAliasPrefix(label)
  const removed = physical ? !inventory.inputs.some(m => m.id === active)
    : aliasLabel !== label && !inventory.inputs.some(m => m.label === aliasLabel)
  if ((!inventory.inputs.length && !inventory.windowsDefault) || removed) {
    owner.recovering = true
    await openMic(owner)
    return
  }
  if (!owner.exactRecovery && owner.live?.micNotice?.kind !== 'fallback') return
  const preferred = preferredPhysical(owner, inventory)
  if (preferred === active && preferred !== undefined && owner.live?.micNotice?.kind === 'fallback') {
    // Windows now routes to the mic we're already capturing. No reopen is needed.
    owner.live = { status: listeningStatus(null), micNotice: null }
    if (useWakeStore.getState().micNotice?.kind !== 'paused') useWakeStore.setState(owner.live)
  }
  micSwitchPending = preferred !== undefined && preferred !== active && !owner.tried.has(preferred)
  if (!micSwitchPending || inConversation || activeTurn || !canListen()) return
  // Brief mutes don't produce a sustained-mute notification; recheck them like speech in progress.
  if (sourceMuted() || recorder?.getState() === 'recording') onDeviceChange()
  else {
    owner.recovering = true
    await openMic(owner)
  }
}

/** Debounced: Windows fires several devicechange events per plug/unplug. */
function onDeviceChange(): void {
  const owner = session
  if (!owner) return
  if (deviceChangeTimer !== null) clearTimeout(deviceChangeTimer)
  const event = ++deviceChangeRevision
  deviceChangeTimer = window.setTimeout(() => {
    deviceChangeTimer = null
    void checkDevices(owner, event)
  }, 800)
}

function installMicWatch(): void {
  if (micWatchInstalled) return
  micWatchInstalled = true
  audioCapture.onDeviceLost(() => {
    const owner = session
    if (!owner || !current(owner) || !captureReady || opening) return
    owner.recovering = true
    void openMic(owner)
  })
  audioCapture.onSourceMuted?.((muted: boolean) => {
    const owner = session
    if (!owner?.live || !current(owner) || !captureReady || !audioCapture.isRecording()) return
    if (muted) {
      recorder?.stop()
      useWakeStore.setState({ ...pausedPresentation(),
        status: 'Microphone muted or interrupted. Unmute it or choose another microphone in Settings.',
        micNotice: { kind: 'paused' },
      })
    } else {
      useWakeStore.setState({ ...owner.live,
        ...(useWakeStore.getState().state === 'off' ? { state: 'listening' } as const : {}) })
      resumeRecorder()
      if (micSwitchPending) onDeviceChange()
    }
  })
  useSettingsStore.subscribe(({ permissions }) => {
    if (session && !permissions.alwaysListening) useWakeStore.getState().stop()
  })
  try {
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
  } catch {
    // no mediaDevices (tests / browser without media) — nothing to watch
  }
}

/** Hide Senti completely — window disappears, mic stays open, listening continues. */
function dismissSenti(): void {
  clearConversation()
  recorder?.stop() // A fresh wake must not include audio captured before dismissal.
  resumeRecorder()
  useWakeStore.setState({ hidden: true, talking: false, ...restingState() })
  setHud(false)
  void window.senti?.hideWindow?.()
  void say({ text: 'Okay.', audio: null }, deviceLang())
  // Stop watching the screen while hidden — the user dismissed Sentinel, which
  // means they want it out of the way for now.
  stopScreenContext()
  if (micSwitchPending) onDeviceChange()
}

/** Bring Sentinel back — shows the window and opens a conversation. */
function restoreSenti(): void {
  useWakeStore.setState({ hidden: false, ...heardState() })
  setHud(true)
  void window.senti?.restoreWindow?.()
}

function installRecorder(): void {
  // Mirror the level only while the Control Center is open.
  unsubscribeLevel = audioCapture.subscribe((frame, level) => {
    const owner = session
    if (!captureReady || !owner) return
    // A driver can emit one setup buffer and then stall. Replenish only this
    // input's retry after it has actually delivered a full second of PCM.
    if (owner.activeId != null && owner.tried.has(owner.activeId)) {
      if (owner.lastFrameAt !== undefined && frame.timestamp - owner.lastFrameAt > 500) owner.healthySeconds = 0
      owner.lastFrameAt = frame.timestamp
      owner.healthySeconds += frame.duration
      if (owner.healthySeconds >= 1) owner.tried.delete(owner.activeId)
    }
    if (!useUiStore.getState().settingsOpen) return
    const now = Date.now()
    if (now - lastLevelAt < 90) return
    lastLevelAt = now
    const threshold = recorder?.getThreshold() ?? 0.02
    useWakeStore.setState({
      micLevel: Math.min(1, level.rms * 6),
      micThreshold: Math.min(1, threshold * 6),
      speaking: level.rms >= threshold,
    })
  })
  recorder = new UtteranceRecorder({
    maxUtteranceSec: MAX_UTTERANCE_SEC,
    silenceHangoverFrames: SILENCE_FRAMES,
  })
  const source = recorder
  source.onUtterance((u) => {
    if (source === recorder) void onUtterance(u)
  })
}

/** A hardware pause leaves the recorder idle and preserves the conversation's ordinary idle timer. */
function pauseListening(status: string, micFailure: boolean): void {
  captureReady = false
  micSwitchPending = false
  useWakeStore.setState({ enabled: false, status, micNotice: micFailure ? { kind: 'paused' } : null,
    ...pausedPresentation(), micLevel: 0, micThreshold: 0, speaking: false })
}

/** Only an explicit stop cancels reconnect intent and closes the conversation. */
function releaseListening(): void {
  captureReady = false
  micSwitchPending = false
  unsubscribeLevel?.()
  unsubscribeLevel = null
  clearConversation()
  recorder?.stop()
  recorder = null
  audioCapture.stop()
  setHud(false)
  useWakeStore.setState({ state: 'off', detail: '', enabled: false, talking: false,
    status: 'Not listening.', micNotice: null, micLevel: 0, micThreshold: 0, speaking: false })
}

export const useWakeStore = create<WakeStore>((_set, get) => ({
  state: 'off',
  detail: '',
  editorResult: '',
  enabled: false,
  talking: false,
  lastHeard: '',
  status: 'Not listening.',
  micNotice: null,
  micLevel: 0,
  micThreshold: 0,
  speaking: false,
  hidden: false,

  start: async () => {
    if (!useSettingsStore.getState().permissions.alwaysListening || captureReady || session?.waitingForMic) return
    installMicWatch()
    session ??= { waitingForMic: false, recovering: false, pickerRevision: 0, tried: new Set(), healthySeconds: 0 }
    await openMic(session)
  },

  stop: () => {
    session?.cancelInventory?.()
    session = null
    if (deviceChangeTimer !== null) clearTimeout(deviceChangeTimer)
    deviceChangeTimer = null
    releaseListening()
  },

  engage: (source) => {
    if (!canListen() || sourceMuted() || (inConversation && activeTurn)) return
    if (get().hidden) {
      if (source !== 'hotkey') return
      restoreSenti()
    }
    if (!inConversation) {
      // Neither pending Whisper results nor buffered room audio belong to this conversation.
      activeTurn = null
      recorder?.stop()
      resumeRecorder()
    }
    beginConversation()
  },

  switchMic: async () => {
    if (!session) return // A picker change cannot restart an explicitly stopped listener.
    ++session.pickerRevision
    session.cancelInventory?.()
    session.recovering = false
    session.tried.clear()
    session.stalledInventory = undefined
    await openMic(session)
  },

  dismiss: () => {
    dismissSenti()
  },

  restore: () => {
    restoreSenti()
  },
}))

async function onUtterance(utterance: Utterance): Promise<void> {
  if (activeTurn || !canListen() || utterance.duration < 0.4) return

  const turn: VoiceTurn = { reportingWork: false }
  activeTurn = turn
  try {
    const heard = (await transcribeRaw(utterance)).trim()
    if (activeTurn !== turn || !heard) return
    useWakeStore.setState({ lastHeard: heard })

    if (inConversation) {
      if (isEndPhrase(heard)) {
        endConversation(true)
        return
      }
      keepConversationAlive()
      await handleTurn(turn, heard)
      return
    }

    const storeNow = useWakeStore.getState()
    if (storeNow.hidden) {
      const { woke, command } = parseWake(heard)
      if (!woke) return
      restoreSenti()
      beginConversation()
      if (command) await handleTurn(turn, command)
      else await ackEngaged(turn)
      return
    }

    const dismissResult = parseDismiss(heard)
    if (dismissResult.dismissed) {
      dismissSenti()
      return
    }

    const { woke, command } = parseWake(heard)
    if (!woke) return

    beginConversation()
    if (command) await handleTurn(turn, command)
    else await ackEngaged(turn)
  } catch {
    // An IPC/network failure is not a successful action. Don't leave the
    // conversation stuck working, holding the machine awake indefinitely.
    if (activeTurn !== turn) return
    turn.reportingWork = false
    reportActivity('Voice request interrupted', false)
    if (inConversation) useWakeStore.setState(restingState('Request interrupted.'))
  } finally {
    if (activeTurn === turn) {
      activeTurn = null
      if (inConversation) keepConversationAlive()
      else if (micSwitchPending) onDeviceChange()
    }
  }
}

/** A fast, local "I'm here" when you open with just the name — no round-trip. */
async function ackEngaged(turn: VoiceTurn): Promise<void> {
  const acks = ['Yeah?', "I'm listening.", 'Go ahead.', "What's up?"]
  const text = acks[Math.floor(Math.random() * acks.length)]
  useWakeStore.setState({ state: 'speaking', detail: text })
  await say({ text, audio: null }, deviceLang())
  if (activeTurn === turn) useWakeStore.setState(restingState('Listening…'))
}

/** One turn of the conversation: you said something, Senti answers (or acts). */
async function handleTurn(turn: VoiceTurn, text: string): Promise<void> {
  // Editor approval and configured tests may legitimately take longer than
  // the idle timeout. That timer is for silence BETWEEN turns, not active work.
  if (idleTimer !== null) clearTimeout(idleTimer)
  idleTimer = null
  setHud(true)
  useWakeStore.setState({ state: 'working', detail: text })
  turn.reportingWork = true
  reportActivity('Responding to a voice request', true)

  const lang = deviceLang()
  const snap = await getSystemSnapshot()
  if (activeTurn !== turn) return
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
    snap ? describeSystem(snap) : null,
    ctxForLlm,
    () => activeTurn === turn
  )
  if (activeTurn !== turn) return
  let spoken = reply.text
  let audio = reply.audio
  const privateResult = !!reply.action && isEditorAction(reply.action.name)
  if (reply.action) {
    useWakeStore.setState({ detail: 'Working…' })
    const outcome = await runAction(reply.action, 'voice')
    if (activeTurn !== turn) return
    if (outcome !== null) {
      spoken = outcome
      audio = null // the model's recording describes a prediction, not this outcome
    }
  }

  if (privateResult && useSettingsStore.getState().permissions.codeBridge) {
    useWakeStore.setState({ editorResult: spoken })
  }
  if (!privateResult && text.length <= 4000 && spoken.length <= 4000) {
    history.push(userTurn, { role: 'assistant', content: spoken })
    history = history.slice(-HISTORY_TURNS)
  }
  turn.reportingWork = false
  reportActivity(privateResult ? 'Local VS Code request finished' : spoken.slice(0, 120), false)

  // Don't let the wake recorder hear the editor reply through the speakers and
  // transcribe it as the user's next turn. stop() also discards its pre-roll.
  if (privateResult) {
    ++privatePlaybacks
    recorder?.stop()
  }
  useWakeStore.setState({ state: 'speaking', detail: spoken })
  try {
    await Promise.all([
      say({ text: spoken, audio, localOnly: privateResult }, lang),
      // Keep the HUD readable even on a machine with no speech service.
      privateResult ? new Promise(r => setTimeout(r, 2200)) : undefined,
    ])
  } finally {
    if (privateResult) {
      --privatePlaybacks
      resumeRecorder()
    }
  }

  if (activeTurn === turn) useWakeStore.setState(restingState('Listening…'))
}
