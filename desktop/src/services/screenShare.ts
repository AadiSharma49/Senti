import { api } from './api'
import type { ApiResponse } from '../vite-env'
import { useSettingsStore } from '../state/settingsStore'
import { remoteScreenAllowed, screenShareAllowed } from './permissionCatalog'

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

function constraints(preset: QualityPreset): MediaTrackConstraints {
  const q = QUALITY[preset]
  return { width: { ideal: q.width, max: q.width }, height: { ideal: q.height, max: q.height }, frameRate: { ideal: q.fps, max: q.fps } }
}
export async function setQuality(next: QualityPreset): Promise<void> {
  quality = next
  for (const track of capture?.stream.getVideoTracks() ?? []) {
    await track.applyConstraints(constraints(next)).catch(() => { /* keep negotiated settings */ })
  }
}

// One physical capture. The explicit share, verified control session and vision
// sampler have different lifetimes. In particular, asking for a vision still
// must not start a 5fps JPEG upload alongside the real-time stream.
type Capture = { stream: MediaStream; video: HTMLVideoElement; canvas: HTMLCanvasElement }
let capture: Capture | null = null
let opening: Promise<Capture | null> | null = null
let generation = 0
let manual = false
let remote = false
let context: (() => boolean) | null = null // permission for one uninterrupted watcher session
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
  cb(!!capture && (manual || remote))
  return () => listeners.delete(cb)
}
/** The local stop indicator must remain visible for *any* capture. */
export function onScreenCaptureChange(cb: (on: boolean) => void): () => void {
  captureListeners.add(cb)
  cb(!!capture)
  return () => captureListeners.delete(cb)
}
function emit(): void {
  for (const cb of listeners) cb(!!capture && (manual || remote))
  for (const cb of captureListeners) cb(!!capture)
}

async function open(gen: number): Promise<Capture | null> {
  const wanted = () => gen === generation && (manual || remote || context?.())
  const video = constraints(quality)
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: true })
  } catch {
    if (!wanted()) return null
    try { stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: false }) } catch { return null }
  }
  if (!wanted() || !stream.getVideoTracks().length) {
    stream.getTracks().forEach(t => t.stop())
    return null
  }
  const track = stream.getVideoTracks()[0]
  track.contentHint = 'motion'
  const el = document.createElement('video')
  el.muted = true
  el.srcObject = stream
  void el.play().catch(() => {})
  capture = { video: el, stream, canvas: document.createElement('canvas') }
  track.addEventListener('ended', () => {
    // Respect OS/user stop. Never reopen a lost display behind their back.
    if (gen === generation) void stopScreenShare()
  }, { once: true })
  void window.senti?.keepAwake?.(true, 'screenShare')
  emit()
  return capture
}
function acquire(): Promise<Capture | null> {
  if (capture) return Promise.resolve(capture)
  if (!opening) {
    const gen = generation
    opening = open(gen).finally(() => { if (generation === gen) opening = null })
  }
  return opening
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
  if (!c || paused || inFlight || !(manual || remote)) return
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
  if (failures >= MAX_CONSECUTIVE_FAILURES && !remote) {
    void stop({ kind: 'stopped', message: stoppedBecause(tooBig ? 413 : res?.status ?? null) })
  }
}
function scheduleUploads(): void {
  if (timer !== null) window.clearInterval(timer)
  timer = null
  if (!capture || paused || !(manual || remote)) return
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
export async function startScreenShare(): Promise<boolean> {
  // Never call getDisplayMedia without the explicit screen-share permission.
  if (!screenShareAllowed(useSettingsStore.getState().permissions)) return false
  manual = true
  if (issue?.kind === 'stopped') setIssue(null)
  const gen = generation
  const c = await acquire()
  if (gen !== generation) return false
  if (!c) manual = false
  emit()
  scheduleUploads()
  return !!c && manual
}
/** Remote host only. Independent of a manual share that may already be running. */
export async function getScreenStream(): Promise<MediaStream | null> {
  // A remote session may only take the screen while remote control is granted.
  if (!remoteScreenAllowed(useSettingsStore.getState().permissions)) return null
  remote = true
  if (issue?.kind === 'stopped') setIssue(null)
  const gen = generation
  const c = await acquire()
  if (gen !== generation) return null
  if (!c) remote = false
  emit()
  scheduleUploads()
  return remote ? c?.stream ?? null : null
}
export function releaseRemoteScreen(): void {
  if (!manual && !context) {
    void stopScreenShare()
    return
  }
  const wasSharing = remote
  remote = fast = paused = false
  emit()
  scheduleUploads()
  if (wasSharing && !manual) void markCold()
}

export function setContextCapture(allowed: (() => boolean) | null): void {
  if (context === allowed) return
  context = allowed
  if (!context && !remote && !manual) void stopScreenShare()
}
export async function contextStill(): Promise<string | null> {
  // Don't spend CPU on a second JPEG encoder or uplink on vision while driving.
  const allowed = context
  if (remote || !allowed?.()) return null
  const c = await acquire()
  return c && !remote && context === allowed && allowed() ? jpeg(c) : null
}
async function markCold(): Promise<void> {
  try { await api(SCREEN_PATH, { method: 'DELETE' }) } catch { /* expires server-side */ }
}
export function stopScreenShare(): Promise<void> {
  return stop(null)
}
/** `why` is set only when uploads gave up, so the reason outlives the capture. */
async function stop(why: ScreenUploadIssue | null): Promise<void> {
  const wasSharing = manual || remote || timer !== null
  generation++ // cancel a pending getDisplayMedia, including after stop/start
  opening = null
  context = null
  manual = remote = fast = paused = false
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
