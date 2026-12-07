/**
 * AudioCapture - Reusable microphone capture service.
 *
 * Provides raw PCM audio frames and RMS levels for downstream
 * authentication engines (Voice, Clap, Wake Word).
 *
 * Uses only Web Audio API:
 *   MediaDevices.getUserMedia -> AudioContext -> ScriptProcessorNode
 *
 * Frames are CONTIGUOUS: every microphone sample is delivered exactly
 * once, in order. Subscribers can concatenate frame samples to rebuild
 * a gapless recording (required for voice enrollment/verification).
 *
 * ScriptProcessorNode is deprecated in favor of AudioWorklet, but it is
 * fully supported in Chromium, needs no separate module file, and works
 * under both dev-server and file:// production loads. Migrating to
 * AudioWorklet is a contained future change inside this service only.
 *
 * No authentication logic. No backend. No Electron IPC. No AI.
 */

import type {
  AudioCaptureState,
  AudioLevel,
  AudioFrame,
  AudioCaptureConfig,
  AudioFrameCallback,
  AudioStatusCallback,
  MicrophoneStatus,
} from '../types/audio'
import { buildInventory, resolveMic, type MicInput, type MicInventory, type StoredMic } from './micChoice'

const MIC_ID_KEY = 'senti:micDeviceId'
const MIC_LABEL_KEY = 'senti:micLabel'
const MIC_CONFIRMED_KEY = 'senti:micConfirmed'
const MIC_PROMPTED_KEY = 'senti:micPrompted'

function readKey(key: string): string {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function writeKey(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    // storage unavailable — we'll just use the default
  }
}

/** Open one specific input ('' = whatever Windows calls the default). */
function openMic(deviceId: string): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: deviceId ? { deviceId: { exact: deviceId } } : true,
  })
}

const NO_FRAMES_MS = 5_000
const SUSTAINED_MUTE_MS = 5_000
// getUserMedia (and even AudioContext.resume) may remain pending indefinitely.
// Bound the entire attempt, including inventory and any saved-device fallback.
const OPEN_TIMEOUT_MS = 15_000
// Recovery and the picker also enumerate without an enclosing stream-open timeout.
const INVENTORY_TIMEOUT_MS = 3_000

function permissionDenied(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name
  return name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError'
}

const DEFAULT_CONFIG: Required<AudioCaptureConfig> = {
  sampleRate: 44100,
  fftSize: 2048,        // processor buffer size: 2048 samples ≈ 46ms per frame at 44.1kHz
  frameDuration: 0.05,  // nominal frame duration (informational)
  maxBufferFrames: 40,  // 2 seconds at ~50ms
}

export class AudioCapture {
  private config: Required<AudioCaptureConfig>
  private state: AudioCaptureState = 'idle'
  private error: string | null = null
  private deviceLabel: string | null = null
  /** Label of the chosen mic we couldn't open, while on the Windows default instead. */
  private fallbackFrom: string | null = null

  private session: AbortController | null = null
  private frameTimer: ReturnType<typeof setTimeout> | null = null
  private stream: MediaStream | null = null
  private systemStream: MediaStream | null = null
  private audioContext: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null

  private frameCallbacks: Set<AudioFrameCallback> = new Set()
  private statusCallbacks: Set<AudioStatusCallback> = new Set()
  private deviceLostCallbacks: Set<() => void> = new Set()
  private sourceMutedCallbacks = new Set<(muted: boolean) => void>()

  constructor(config?: AudioCaptureConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config }
  }

  /** The microphone the user picked, or '' to follow the Windows default. */
  static preferredDeviceId(): string {
    return readKey(MIC_ID_KEY)
  }

  /**
   * The saved choice. `confirmed` is false until the user has actually been
   * asked — '' with confirmed=false means "never asked", '' with
   * confirmed=true means "deliberately follow Windows".
   */
  static savedMic(): StoredMic & { confirmed: boolean } {
    return {
      id: readKey(MIC_ID_KEY),
      label: readKey(MIC_LABEL_KEY),
      confirmed: readKey(MIC_CONFIRMED_KEY) === '1',
    }
  }

  /**
   * Record the user's explicit choice. The label is kept so we can name the
   * device when it's unplugged, and re-find it if Chromium re-issues its id.
   */
  static chooseMic(id: string, label: string): void {
    writeKey(MIC_ID_KEY, id)
    writeKey(MIC_LABEL_KEY, id ? label : '')
    writeKey(MIC_CONFIRMED_KEY, '1')
  }

  /** Whether an upgraded install has already been asked once. */
  static micPrompted(): boolean {
    return readKey(MIC_PROMPTED_KEY) === '1'
  }

  static markMicPrompted(): void {
    writeKey(MIC_PROMPTED_KEY, '1')
  }

  /** What's plugged in, for the picker. Labels need permission to have been given. */
  static async inventory(): Promise<MicInventory> {
    let timer!: ReturnType<typeof setTimeout>
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out listing microphones')), INVENTORY_TIMEOUT_MS)
    })
    let devices: MediaDeviceInfo[]
    try {
      devices = await Promise.race([navigator.mediaDevices.enumerateDevices(), deadline])
    } catch {
      return { inputs: [], windowsDefault: null, unavailable: true }
    } finally {
      clearTimeout(timer)
    }
    return buildInventory(devices)
  }

  /** Real input devices only (no Chromium "default"/"communications" aliases). */
  static async listInputs(): Promise<MicInput[]> {
    return (await AudioCapture.inventory()).inputs
  }

  // --- Public API ---------------------------------------------------

  /** Request microphone permission without starting capture */
  async requestPermission(): Promise<boolean> {
    if (this.isRecording()) return true
    try {
      await this.runOpening(async (signal) => { await this.acquireMic('', signal) }, 'idle')
      return true
    } catch {
      return false
    }
  }

  /**
   * Start capturing audio from the microphone.
   *
   * By default opens the user's saved choice, falling back to the Windows
   * default only if that device can't be opened (never on permission denial),
   * and recording that it did (see `getStatus().fallbackFrom`), so the UI can say so instead of
   * listening to the wrong mic in silence.
   *
   * `{ deviceId }` opens exactly that device with no fallback ('' = Windows
   * default). The mic test in the picker uses this: a test that quietly ran
   * on a different microphone would prove nothing.
   */
  async start(opts?: { deviceId?: string }): Promise<void> {
    if (this.state === 'active') return

    await this.runOpening(async (signal) => {
      const stream = opts?.deviceId !== undefined
        ? await this.acquireMic(opts.deviceId, signal)
        : await this.openSavedMic(signal)
      signal.throwIfAborted()
      const track = stream.getAudioTracks()[0]
      if (!track) throw new Error('No microphone track available')
      this.deviceLabel = track.label || null

      const lost = () => {
        if (signal.aborted || this.state !== 'active') return
        this.releaseResources() // invalidates BOTH loss signals before notifying anyone
        this.handleError(new Error('Microphone stopped delivering audio'))
        this.deviceLostCallbacks.forEach((cb) => {
          try { cb() } catch { /* a broken subscriber must not block the others */ }
        })
      }
      let lastFrameAt: number
      let mutedSince: number | null = null
      let reportedMuted = false
      const checkTrack = () => {
        if (signal.aborted) return
        if (track.readyState === 'ended') return lost()
        const now = performance.now()
        let delay = NO_FRAMES_MS
        let sustainedMute = false
        if (track.muted) {
          mutedSince ??= now
          const remaining = SUSTAINED_MUTE_MS - (now - mutedSince)
          sustainedMute = remaining <= 0
          if (!sustainedMute) delay = remaining
        } else {
          // Give a returning source time to deliver its first frame. A disabled
          // track isn't a frame stall either, but it isn't a source mute.
          if (mutedSince !== null || track.enabled === false) lastFrameAt = now
          mutedSince = null
          delay -= now - lastFrameAt
          if (delay <= 0) return lost()
        }
        if (this.frameTimer !== null) clearTimeout(this.frameTimer)
        this.frameTimer = setTimeout(checkTrack, Math.ceil(delay))
        if (sustainedMute !== reportedMuted) {
          reportedMuted = sustainedMute
          this.sourceMutedCallbacks.forEach((cb) => {
            if (!signal.aborted) try { cb(sustainedMute) } catch { /* isolate subscribers */ }
          })
        }
      }

      this.audioContext = new AudioContext({ sampleRate: this.config.sampleRate })
      this.source = this.audioContext.createMediaStreamSource(stream)
      this.processor = this.audioContext.createScriptProcessor(this.config.fftSize, 1, 1)
      this.processor.onaudioprocess = (event) => {
        if (signal.aborted || this.state !== 'active' || event.inputBuffer.length === 0) return
        // Even an entirely silent buffer is proof of frame delivery.
        lastFrameAt = performance.now()
        if (Boolean(track.muted) !== (mutedSince !== null)) checkTrack()
        this.handleAudioProcess(event, lastFrameAt)
      }
      this.source.connect(this.processor)
      this.processor.connect(this.audioContext.destination)
      if (this.audioContext.state === 'suspended') await this.audioContext.resume()
      signal.throwIfAborted()
      if (track.readyState === 'ended') throw new Error('Microphone disconnected while opening')
      track.onended = lost
      track.onmute = track.onunmute = checkTrack
      lastFrameAt = performance.now()
      checkTrack()
    }, 'active')
  }

  /** Capture system audio (speaker output) via getDisplayMedia loopback.
   *  Returns the MediaStream so the caller can mix it with mic audio. */
  async captureSystemAudio(): Promise<MediaStream | null> {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: false,
        audio: true,
      })
      return stream
    } catch {
      return null
    }
  }

  /** Stop capturing audio and release resources */
  stop(): void {
    this.releaseResources()
    this.setState('idle')
  }

  private releaseResources(): void {
    this.session?.abort()
    this.session = null
    if (this.frameTimer !== null) clearTimeout(this.frameTimer)
    this.frameTimer = null
    if (this.systemStream) {
      this.systemStream.getTracks().forEach((t) => t.stop())
      this.systemStream = null
    }

    if (this.processor) {
      this.processor.onaudioprocess = null
      this.processor.disconnect()
      this.processor = null
    }

    if (this.stream) {
      this.stream.getTracks().forEach((t) => {
        t.onended = t.onmute = t.onunmute = null
        t.stop()
      })
      this.stream = null
    }

    if (this.source) {
      this.source.disconnect()
      this.source = null
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {})
      this.audioContext = null
    }

    this.deviceLabel = null
    this.fallbackFrom = null
    this.error = null
    this.lastLevel = { rms: 0, peak: 0, clipped: false }
  }

  /** The input Chromium actually opened, not necessarily the saved choice. */
  getActiveDeviceId(): string | null {
    if (!this.isRecording()) return null
    return this.stream?.getAudioTracks()[0]?.getSettings?.().deviceId || null
  }

  /** Check the microphone track directly, without waiting for a sustained mute. */
  isSourceMuted(): boolean {
    const track = this.stream?.getAudioTracks()[0]
    return track?.muted === true || track?.enabled === false
  }

  /** Check if microphone is currently recording */
  isRecording(): boolean {
    return this.state === 'active'
  }

  /** Get current RMS audio level (cached from last frame) */
  getCurrentLevel(): AudioLevel {
    return this.lastLevel
  }

  /** Get current microphone status */
  getStatus(): MicrophoneStatus {
    return {
      state: this.state,
      error: this.error,
      deviceLabel: this.deviceLabel,
      sampleRate: this.audioContext?.sampleRate ?? null,
      fallbackFrom: this.fallbackFrom,
    }
  }

  /** Called once when a live microphone ends or stops delivering frames. */
  onDeviceLost(callback: () => void): () => void {
    this.deviceLostCallbacks.add(callback)
    return () => {
      this.deviceLostCallbacks.delete(callback)
    }
  }

  /** Report a sustained source mute, then report recovery on unmute. */
  onSourceMuted(callback: (muted: boolean) => void): () => void {
    this.sourceMutedCallbacks.add(callback)
    return () => { this.sourceMutedCallbacks.delete(callback) }
  }

  /** Subscribe to contiguous audio frames (one every ~46ms) */
  subscribe(callback: AudioFrameCallback): () => void {
    this.frameCallbacks.add(callback)
    return () => {
      this.frameCallbacks.delete(callback)
    }
  }

  /** Subscribe to status changes */
  onStatusChange(callback: AudioStatusCallback): () => void {
    this.statusCallbacks.add(callback)
    return () => {
      this.statusCallbacks.delete(callback)
    }
  }

  /** Release all resources and clean up */
  dispose(): void {
    this.stop()
    this.frameCallbacks.clear()
    this.statusCallbacks.clear()
    this.deviceLostCallbacks.clear()
    this.sourceMutedCallbacks.clear()
  }

  // --- Private ------------------------------------------------------

  /** A newer request or stop() immediately settles a pending caller. The browser
   * operations themselves aren't abortable, so continuations also check ownership. */
  private async runOpening(setup: (signal: AbortSignal) => Promise<void>, success: 'active' | 'idle'): Promise<void> {
    this.releaseResources()
    const session = new AbortController()
    this.session = session
    const { signal } = session
    const timeout = setTimeout(() => session.abort(new Error('Timed out opening microphone')), OPEN_TIMEOUT_MS)
    let onAbort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        clearTimeout(timeout)
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      this.setState('requesting')
      await Promise.race([setup(signal), cancelled])
      signal.throwIfAborted()
      if (success === 'idle') this.releaseResources() // permission probe
      this.setState(success)
    } catch (err) {
      if (this.session === session) {
        this.releaseResources()
        this.handleError(err)
      }
      throw err
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** Take ownership as soon as getUserMedia resolves, even for a provisional
   * fallback. Late streams from timed-out or superseded requests are stopped. */
  private async acquireMic(id: string, signal: AbortSignal): Promise<MediaStream> {
    signal.throwIfAborted()
    const stream = await openMic(id)
    if (signal.aborted) {
      stream.getTracks().forEach((t) => t.stop())
      signal.throwIfAborted()
    }
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = stream
    return stream
  }

  /** Open the preferred device exactly, substituting only the Windows default. */
  private async openSavedMic(signal: AbortSignal): Promise<MediaStream> {
    const stored = AudioCapture.savedMic()
    if (!stored.id || stored.id === 'default') return this.acquireMic('', signal)

    const rememberRelabeled = (id: string) => {
      if (AudioCapture.preferredDeviceId() === stored.id) writeKey(MIC_ID_KEY, id)
    }
    const res = resolveMic(stored, await AudioCapture.inventory())
    // 'missing' is still tried once: before permission is granted the list can be blind.
    const id = res.kind === 'relabeled' ? res.id : stored.id
    try {
      const stream = await this.acquireMic(id, signal)
      signal.throwIfAborted()
      if (res.kind === 'relabeled') rememberRelabeled(id)
      return stream
    } catch (err) {
      signal.throwIfAborted()
      if (permissionDenied(err)) throw err
    }

    const fallback = await this.acquireMic('', signal)
    signal.throwIfAborted()
    // Now that permission exists we may recognize a new device id by label.
    const back = resolveMic(stored, await AudioCapture.inventory())
    signal.throwIfAborted()
    if (back.kind === 'relabeled' && back.id !== id) {
      try {
        const exact = await this.acquireMic(back.id, signal)
        signal.throwIfAborted()
        rememberRelabeled(back.id)
        return exact
      } catch (err) {
        signal.throwIfAborted()
        if (permissionDenied(err)) throw err
      }
    }
    this.fallbackFrom = stored.label || 'your chosen microphone'
    return fallback
  }

  private lastLevel: AudioLevel = { rms: 0, peak: 0, clipped: false }

  private setState(newState: AudioCaptureState): void {
    this.state = newState
    this.notifyStatus()
  }

  private handleError(err: unknown): void {
    const message =
      permissionDenied(err)
        ? 'Microphone permission denied'
        : err instanceof Error
        ? err.message
        : 'Unknown microphone error'
    this.error = message
    this.setState('error')
  }

  private notifyStatus(): void {
    const status = this.getStatus()
    this.statusCallbacks.forEach((cb) => {
      try { cb(status) } catch { /* a broken subscriber must not block the others */ }
    })
  }

  private computeLevel(data: Float32Array): AudioLevel {
    let sumSquares = 0
    let peak = 0
    for (let i = 0; i < data.length; i++) {
      const s = Math.abs(data[i])
      sumSquares += s * s
      if (s > peak) peak = s
    }
    const rms = Math.sqrt(sumSquares / data.length)
    return { rms, peak, clipped: peak >= 1.0 }
  }

  private handleAudioProcess(event: AudioProcessingEvent, timestamp: number): void {
    if (this.state !== 'active') return

    const input = event.inputBuffer.getChannelData(0)
    // Copy: the underlying buffer is reused by the audio engine
    const samples = new Float32Array(input)
    const sampleRate = this.audioContext?.sampleRate ?? this.config.sampleRate

    const frame: AudioFrame = {
      samples,
      sampleRate,
      channels: 1,
      timestamp,
      duration: samples.length / sampleRate,
    }

    this.lastLevel = this.computeLevel(samples)

    this.frameCallbacks.forEach((cb) => {
      try {
        cb(frame, this.lastLevel)
      } catch {
        // Silently ignore subscriber errors
      }
    })
  }
}

/**
 * App-wide shared microphone instance. Production code (voice unlock,
 * enrollment, future clap engine) must use this single instance and
 * subscribe to it — never create additional captures. Debug panels may
 * create their own isolated instances.
 */
export const audioCapture = new AudioCapture()
