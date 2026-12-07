import { api } from './api'
import { getPerformanceProfile } from './performanceProfile'
import type { ApiResponse } from '../vite-env'

const SCREEN_PATH = '/api/device/screen'
const FRAME_INTERVAL_MS = 1000
const FAST_FRAME_MS = 200
const MAX_CONSECUTIVE_FAILURES = 8

/**
 * The server's ceiling on one frame's data URI (dashboard/app/api/device/screen).
 * Only a starting point: a 413 reply states the real limit and we adopt it.
 */
const DEFAULT_MAX_FRAME_CHARS = 500_000
/**
 * Encodes to fall back through, sharpest first, when a frame is too big to
 * upload. A landscape screen fits the first one (a dense code editor is ~340k
 * chars at 16:9); a portrait monitor is three times the pixels and lands on the
 * third (~440k). The last is small enough for anything (~170k worst realistic).
 */
const FRAME_ENCODES = [
  { width: 1280, quality: 0.5 },
  { width: 1280, quality: 0.35 },
  { width: 960, quality: 0.35 },
  { width: 640, quality: 0.3 },
] as const
type FrameEncode = (typeof FRAME_ENCODES)[number]
/** While reduced, try the sharper encode again after this many accepted frames. */
const SHARPEN_AFTER_FRAMES = 30

/**
 * Why the picture your other devices see is degraded or missing. Uploads run on
 * a background timer, so without this a rejected frame is invisible to you.
 *  - `reduced`: still streaming, just less sharp, to fit the server's size limit.
 *  - `blocked`: capture is on but no frame is getting through right now.
 *  - `stopped`: sharing gave up; stays until dismissed or the next share starts.
 */
export type ScreenUploadIssue = { kind: 'reduced' | 'blocked' | 'stopped'; message: string }

const REDUCED = 'Sharing at reduced quality: this screen is too detailed to send at full sharpness.'
const BLOCKED = 'This screen is too detailed to send right now, so your other devices are seeing an older picture.'
function stoppedBecause(status: number | null): string {
  if (status === 413) return 'Screen sharing stopped: this screen is too detailed to send, even at the lowest quality.'
  if (status === 401 || status === 403) return "Screen sharing stopped: this PC isn't linked to your account any more."
  if (!status) return "Screen sharing stopped: couldn't reach the Sentinel server."
  return `Screen sharing stopped: the server refused the picture (error ${status}).`
}

export type QualityPreset = 'smooth' | 'balanced' | 'sharp'
export const QUALITY: Record<QualityPreset, { width: number; height: number; fps: number; bitrate: number; label: string }> = {
  smooth: { width: 1280, height: 720, fps: 60, bitrate: 8_000_000, label: '720p60 — smoothest' },
  balanced: { width: 1920, height: 1080, fps: 30, bitrate: 8_000_000, label: '1080p30 — balanced' },
  sharp: { width: 1920, height: 1080, fps: 60, bitrate: 12_000_000, label: '1080p60 — sharpest' },
}
let quality: QualityPreset = 'balanced'
export function getQuality(): QualityPreset { return quality }

type VideoMode = { preset: QualityPreset; fps: number }
function desiredMode(canRetune = true): VideoMode {
  const background = canRetune && lowResource && context && !owners.manual && !owners.remote
  return { preset: quality, fps: background ? 1 : QUALITY[quality].fps }
}
function constraints({ preset, fps }: VideoMode): MediaTrackConstraints {
  const q = QUALITY[preset]
  return { width: { ideal: q.width, max: q.width }, height: { ideal: q.height, max: q.height }, frameRate: { ideal: fps, max: fps } }
}
export async function setQuality(next: QualityPreset): Promise<void> {
  quality = next
  if (capture) await syncMode(capture)
}

// One physical capture. The explicit share, verified control session and vision
// sampler have different lifetimes. In particular, asking for a vision still
// must not start a 5fps JPEG upload alongside the real-time stream.
type Capture = {
  stream: MediaStream; video: HTMLVideoElement; canvas: HTMLCanvasElement
  requested: VideoMode; updating: Promise<void>
}
let capture: Capture | null = null
let opening: Promise<Capture | null> | null = null
let generation = 0
type Owner = 'manual' | 'remote'
type Claim = { active: boolean; acquisition?: Promise<Capture | null> }
const owners: Partial<Record<Owner, Claim>> = {}
const isSharing = () => !!(owners.manual?.active || owners.remote?.active)
let context = false
let lowResource = false
let profileReady: Promise<void> | undefined
let fast = false
let paused = false
let timer: number | null = null
let inFlight = false
let failures = 0
let encode = 0 // index into FRAME_ENCODES
let frameLimit = DEFAULT_MAX_FRAME_CHARS
let acceptedWhileReduced = 0
let issue: ScreenUploadIssue | null = null
const listeners = new Set<(on: boolean) => void>()
const captureListeners = new Set<(on: boolean) => void>()
const issueListeners = new Set<(issue: ScreenUploadIssue | null) => void>()

/** Follow upload trouble (see ScreenUploadIssue); `null` means frames are landing normally. */
export function onScreenUploadIssue(cb: (issue: ScreenUploadIssue | null) => void): () => void {
  issueListeners.add(cb)
  cb(issue)
  return () => issueListeners.delete(cb)
}
/** Acknowledge a "sharing stopped" notice. */
export function dismissScreenUploadIssue(): void {
  setIssue(null)
}
function setIssue(next: ScreenUploadIssue | null): void {
  if (issue?.kind === next?.kind && issue?.message === next?.message) return
  issue = next
  for (const cb of issueListeners) cb(issue)
}

/** A share usable by a remote viewer (not just an assistant vision sample). */
export function onScreenShareChange(cb: (on: boolean) => void): () => void {
  listeners.add(cb)
  cb(isSharing())
  return () => listeners.delete(cb)
}
/** The local stop indicator must remain visible for *any* capture. */
export function onScreenCaptureChange(cb: (on: boolean) => void): () => void {
  captureListeners.add(cb)
  cb(!!capture)
  return () => captureListeners.delete(cb)
}
function emit(): void {
  for (const cb of listeners) cb(isSharing())
  for (const cb of captureListeners) cb(!!capture)
}

function stillCapped(track: MediaStreamTrack): boolean {
  // A negotiated 15 fps on a 30 fps request is fine. Only check whether
  // we're still at the background rate, not whether the preset was met.
  const fps = track.getSettings?.()?.frameRate
  const rate = track.getConstraints?.()?.frameRate
  if (fps !== undefined && fps <= 1) return true
  return typeof rate === 'number' ? rate <= 1 : (rate?.max ?? Infinity) <= 1 || (rate?.exact ?? Infinity) <= 1
}

// Serialize changes on this capture only. A late downgrade must not land after
// an interactive owner has restored its preset, nor touch a replacement track.
function syncMode(c: Capture): Promise<void> {
  return c.updating = c.updating.then(async () => {
    if (c !== capture) return
    const [track] = c.stream.getVideoTracks() // getDisplayMedia has one video track
    if (!track?.applyConstraints) return
    const mode = desiredMode()
    if (c.requested.preset === mode.preset && c.requested.fps === mode.fps) return
    const liftingCap = c.requested.fps === 1 && mode.fps !== 1
    try {
      await track.applyConstraints(constraints(mode))
      if (!liftingCap || !stillCapped(track)) {
        c.requested = mode
        return
      }
    } catch { /* some sources reject the full preset */ }
    if (!liftingCap || c !== capture) return
    try {
      await track.applyConstraints()
      if (!stillCapped(track)) c.requested = mode
    } catch { /* leave the still mode in place so the next claim can retry */ }
  })
}

async function open(gen: number): Promise<Capture | null> {
  // Without live constraints we couldn't promote a 1 fps track for RTC.
  const canRetune = typeof MediaStreamTrack !== 'undefined' && typeof MediaStreamTrack.prototype.applyConstraints === 'function'
  let requested = desiredMode(canRetune)
  const getDisplay = (audio: boolean) => navigator.mediaDevices.getDisplayMedia({ video: constraints(requested), audio })
  let stream: MediaStream
  try {
    stream = await getDisplay(true)
  } catch {
    if (gen !== generation) return null
    requested = desiredMode(canRetune)
    try { stream = await getDisplay(false) } catch { return null }
  }
  if (gen !== generation || !stream.getVideoTracks().length) {
    stream.getTracks().forEach(t => t.stop())
    return null
  }
  const track = stream.getVideoTracks()[0]
  track.contentHint = 'motion'
  const el = document.createElement('video')
  el.muted = true
  el.srcObject = stream
  void el.play().catch(() => {})
  capture = { video: el, stream, canvas: document.createElement('canvas'), requested, updating: Promise.resolve() }
  track.addEventListener('ended', () => {
    // Respect OS/user stop. Never reopen a lost display behind their back.
    if (gen === generation) void stopScreenShare()
  }, { once: true })
  void window.senti?.keepAwake?.(true, 'screenShare')
  emit()
  return capture
}
async function acquire(): Promise<Capture | null> {
  if (!capture && !opening) {
    const gen = generation
    opening = open(gen).finally(() => { if (generation === gen) opening = null })
  }
  const c = capture ?? await opening
  if (!c || c !== capture) return null
  await syncMode(c) // owners or quality may have changed while the picker was open
  return c === capture ? c : null
}

/** Downscale only a still that is actually needed; WebRTC uses the track itself. */
function jpeg(c: Capture, as: FrameEncode = FRAME_ENCODES[0]): string | null {
  const { video, canvas } = c
  if (!video.videoWidth || !video.videoHeight) return null
  const w = Math.min(as.width, video.videoWidth)
  const h = Math.round(video.videoHeight * w / video.videoWidth)
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(video, 0, 0, w, h)
  return canvas.toDataURL('image/jpeg', as.quality)
}
/**
 * The frame to upload: the sharpest encode that fits the server's limit. A
 * frame known to be too big is shrunk here rather than sent to be refused.
 * The result can still be over the limit when even the smallest encode is.
 */
function frameToSend(c: Capture): string | null {
  if (encode > 0 && acceptedWhileReduced >= SHARPEN_AFTER_FRAMES) {
    // The busy window may be gone by now. One extra encode to find out.
    acceptedWhileReduced = 0
    const sharper = jpeg(c, FRAME_ENCODES[encode - 1])
    if (sharper && sharper.length <= frameLimit) {
      encode--
      return sharper
    }
  }
  let data = jpeg(c, FRAME_ENCODES[encode])
  while (data && data.length > frameLimit && encode < FRAME_ENCODES.length - 1) {
    encode++
    acceptedWhileReduced = 0
    data = jpeg(c, FRAME_ENCODES[encode])
  }
  return data
}
async function upload(): Promise<void> {
  const c = capture
  if (!c || paused || inFlight || !isSharing()) return
  const data = frameToSend(c)
  if (!data) return
  const fits = data.length <= frameLimit
  let res: ApiResponse | null = null
  if (fits) {
    inFlight = true
    try { res = await api(SCREEN_PATH, { method: 'POST', body: { data, sharing: true } }) }
    catch { /* counted as a failure below */ }
    finally { inFlight = false }
    if (c !== capture || paused) return
  }
  if (res?.ok) {
    failures = 0
    if (encode > 0) acceptedWhileReduced++
    setIssue(encode > 0 ? { kind: 'reduced', message: REDUCED } : null)
    return
  }
  if (res?.status === 413) {
    // Trust the limit the server states; a proxy's bare 413 at least rules out this size.
    const stated = (res.data as { maxFrameChars?: unknown } | null)?.maxFrameChars
    frameLimit = Math.min(frameLimit, data.length - 1, typeof stated === 'number' && stated > 0 ? stated : Infinity)
    acceptedWhileReduced = 0
    // A smaller encode is left to try on the next tick. That is progress, not a failed upload.
    if (encode < FRAME_ENCODES.length - 1) {
      encode++
      return
    }
  }
  // Too big even at the smallest encode: we could tell before sending, or the server said so.
  const tooBig = !fits || res?.status === 413
  if (tooBig) setIssue({ kind: 'blocked', message: BLOCKED })
  failures++
  // A share nobody can see must not keep capturing the screen. Say why it ended.
  if (failures >= MAX_CONSECUTIVE_FAILURES && !owners.remote) {
    void stop({ kind: 'stopped', message: stoppedBecause(tooBig ? 413 : res?.status ?? null) })
  }
}
function scheduleUploads(): void {
  if (timer !== null) window.clearInterval(timer)
  timer = null
  if (!capture || paused || !isSharing()) return
  // Drop a sample rather than build an encode/network backlog on a slow link.
  timer = window.setInterval(() => void upload().catch(() => {}), fast ? FAST_FRAME_MS : FRAME_INTERVAL_MS)
}
export function pauseFrameUpload(value: boolean): void {
  if (paused === value) return
  paused = value
  scheduleUploads()
}
export function setFastFrames(value: boolean): void {
  if (fast === value) return
  fast = value
  scheduleUploads()
}
async function acquireShare(kind: Owner): Promise<MediaStream | null> {
  // Pending claims request interactive constraints but don't advertise a share
  // or start uploads until acquisition (including any promotion) succeeds.
  const claim: Claim = owners[kind] ??= { active: false }
  if (issue?.kind === 'stopped') setIssue(null)
  const c = await (claim.acquisition ??= acquire())
  if (claim !== owners[kind]) return null // released or stopped while waiting
  if (!c || c !== capture || c.requested.fps === 1) {
    delete owners[kind]
    if (capture && !context && !owners.manual && !owners.remote) void stopScreenShare()
    return null
  }
  claim.active = true
  emit()
  scheduleUploads()
  return claim === owners[kind] ? c.stream : null
}
export async function startScreenShare(): Promise<boolean> {
  return !!await acquireShare('manual')
}
/** Remote host only. Independent of a manual share that may already be running. */
export function getScreenStream(): Promise<MediaStream | null> {
  return acquireShare('remote')
}
export function releaseRemoteScreen(): void {
  if (!owners.manual && !context) {
    void stopScreenShare()
    return
  }
  const wasSharing = owners.remote?.active
  delete owners.remote
  fast = paused = false
  if (capture) void syncMode(capture)
  emit()
  scheduleUploads()
  if (wasSharing && !owners.manual?.active) void markCold()
}

export function setContextCapture(on: boolean): void {
  context = on
  if (on) {
    profileReady ??= getPerformanceProfile().then(profile => {
      lowResource = profile.lowResource
      if (capture && context && !owners.manual && !owners.remote) void syncMode(capture)
    })
  } else if (!owners.remote && !owners.manual) void stopScreenShare()
}
export async function contextStill(): Promise<string | null> {
  // Don't spend CPU on a second JPEG encoder or uplink on vision while driving.
  if (!context || owners.remote) return null
  const gen = generation
  await profileReady
  if (gen !== generation || !context || owners.remote) return null
  const c = await acquire()
  return c && c === capture && context && !owners.remote ? jpeg(c) : null
}
async function markCold(): Promise<void> {
  try { await api(SCREEN_PATH, { method: 'DELETE' }) } catch { /* expires server-side */ }
}
export function stopScreenShare(): Promise<void> {
  return stop(null)
}
/** `why` is set only when uploads gave up, so the reason outlives the capture. */
async function stop(why: ScreenUploadIssue | null): Promise<void> {
  const wasSharing = isSharing() || timer !== null
  generation++ // cancel a pending getDisplayMedia, including after stop/start
  opening = null
  delete owners.manual
  delete owners.remote
  context = fast = paused = false
  failures = 0
  // The next share may be another screen or server: start from the sharpest encode again.
  encode = 0
  frameLimit = DEFAULT_MAX_FRAME_CHARS
  acceptedWhileReduced = 0
  // An ordinary stop ends "reduced"/"blocked", but must not erase an unread "stopped" notice.
  setIssue(why ?? (issue?.kind === 'stopped' ? issue : null))
  scheduleUploads()
  if (capture) {
    const old = capture
    capture = null
    old.stream.getTracks().forEach(t => t.stop())
    old.video.srcObject = null
    void window.senti?.keepAwake?.(false, 'screenShare')
    emit()
  }
  if (wasSharing) await markCold()
}
