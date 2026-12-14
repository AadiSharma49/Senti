import { api } from './api'
import type { ApiResponse } from '../vite-env'
import { useSettingsStore } from '../state/settingsStore'
import { remoteScreenAllowed, screenShareAllowed } from './permissionCatalog'

const SCREEN_PATH = '/api/device/screen'
const REMOTE_SCREEN_PATH = '/api/device/remote/screen'
const FRAME_INTERVAL_MS = 1000
const REMOTE_FRAME_MS = 200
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
let manual: symbol | null = null // distinguishes a revoked start from a later one on the same capture
let context: (() => boolean) | null = null // permission for one uninterrupted watcher session

// Separate timers, backpressure and cleanup: a relay never writes to, pauses,
// or keeps alive the account feed, even though both can use the same capture.
type Feed = {
  path: string
  timer?: number
  inFlight?: Promise<ApiResponse>
  closing?: Promise<boolean>
  failures: number
  encode: number
  frameLimit: number
  acceptedWhileReduced: number
}
const initialFrameState = () => ({ failures: 0, encode: 0, frameLimit: DEFAULT_MAX_FRAME_CHARS, acceptedWhileReduced: 0 })
const newFeed = (path: string): Feed => ({ path, ...initialFrameState() })
const manualFeed = newFeed(SCREEN_PATH)
let remote: { id: string; feed: Feed; paused: boolean } | null = null
let issue: ScreenUploadIssue | null = null
const listeners = new Set<(on: boolean) => void>()
const remoteListeners = new Set<(on: boolean) => void>()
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

/** Follow the explicit account-wide share, not remote control or vision. */
export function onScreenShareChange(cb: (on: boolean) => void): () => void {
  listeners.add(cb)
  cb(!!capture && wantsManualFrames())
  return () => listeners.delete(cb)
}
export function onRemoteScreenChange(cb: (on: boolean) => void): () => void {
  remoteListeners.add(cb)
  cb(!!capture && remote !== null)
  return () => remoteListeners.delete(cb)
}
/** The local stop indicator must remain visible for *any* capture. */
export function onScreenCaptureChange(cb: (on: boolean) => void): () => void {
  captureListeners.add(cb)
  cb(!!capture)
  return () => captureListeners.delete(cb)
}
function emit(): void {
  for (const cb of listeners) cb(!!capture && wantsManualFrames())
  for (const cb of remoteListeners) cb(!!capture && remote !== null)
  for (const cb of captureListeners) cb(!!capture)
}

function manualAllowed(): boolean {
  return screenShareAllowed(useSettingsStore.getState().permissions)
}
function wantsManualFrames(): boolean {
  return manual !== null && manualAllowed()
}

async function open(gen: number): Promise<Capture | null> {
  const wanted = () => gen === generation && (wantsManualFrames() || remote !== null || context?.())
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
function frameToSend(c: Capture, feed: Feed): string | null {
  if (feed.encode > 0 && feed.acceptedWhileReduced >= SHARPEN_AFTER_FRAMES) {
    // The busy window may be gone by now. One extra encode to find out.
    feed.acceptedWhileReduced = 0
    const sharper = jpeg(c, FRAME_ENCODES[feed.encode - 1])
    if (sharper && sharper.length <= feed.frameLimit) {
      feed.encode--
      return sharper
    }
  }
  let data = jpeg(c, FRAME_ENCODES[feed.encode])
  while (data && data.length > feed.frameLimit && feed.encode < FRAME_ENCODES.length - 1) {
    feed.encode++
    feed.acceptedWhileReduced = 0
    data = jpeg(c, FRAME_ENCODES[feed.encode])
  }
  return data
}
async function upload(feed: Feed, allowed: () => boolean): Promise<void> {
  const c = capture
  const manualUpload = feed === manualFeed
  const current = () => c === capture && !feed.closing && allowed()
  if (!c || feed.inFlight || !current()) return
  const data = frameToSend(c, feed)
  if (!data || !current()) return
  const fits = data.length <= feed.frameLimit
  let res: ApiResponse | null = null
  if (fits) {
    try {
      feed.inFlight = api(feed.path, { method: 'POST', body: manualUpload ? { data, scope: 'manual' } : { data } })
      res = await feed.inFlight
    } catch { /* counted as a failure below */ }
    finally { feed.inFlight = undefined }
    if (!current()) return
  }
  if (res?.ok) {
    feed.failures = 0
    if (feed.encode > 0) feed.acceptedWhileReduced++
    if (manualUpload) setIssue(feed.encode > 0 ? { kind: 'reduced', message: REDUCED } : null)
    return
  }
  if (res?.status === 413) {
    // Trust the limit the server states; a proxy's bare 413 at least rules out this size.
    const stated = (res.data as { maxFrameChars?: unknown } | null)?.maxFrameChars
    feed.frameLimit = Math.min(feed.frameLimit, data.length - 1, typeof stated === 'number' && stated > 0 ? stated : Infinity)
    feed.acceptedWhileReduced = 0
    if (feed.encode < FRAME_ENCODES.length - 1) {
      feed.encode++
      return
    }
  }
  // The session can still recover over WebRTC. Do not surface its relay health
  // or stop its capture through the account-share indicator.
  if (!manualUpload) return
  const tooBig = !fits || res?.status === 413
  if (tooBig) setIssue({ kind: 'blocked', message: BLOCKED })
  if (++feed.failures >= MAX_CONSECUTIVE_FAILURES) {
    void stopManual({ kind: 'stopped', message: stoppedBecause(tooBig ? 413 : res?.status ?? null) })
  }
}
function clearTimer(feed: Feed): void {
  if (feed.timer !== undefined) window.clearInterval(feed.timer)
  feed.timer = undefined
}
function scheduleUploads(feed: Feed, ms: number, allowed: () => boolean): void {
  clearTimer(feed)
  if (!capture || !allowed()) return
  // Drop a sample rather than build an encode/network backlog on a slow link.
  feed.timer = window.setInterval(() => void upload(feed, allowed).catch(() => {}), ms)
}
function scheduleRemote(): void {
  const claim = remote
  if (claim) scheduleUploads(claim.feed, REMOTE_FRAME_MS, () => remote === claim && !claim.paused && remoteAllowed())
}
export function pauseRemoteFrameUpload(value: boolean): void {
  if (!remote || remote.paused === value) return
  remote.paused = value
  scheduleRemote()
}
export async function startScreenShare(signal?: AbortSignal): Promise<boolean> {
  // Never call getDisplayMedia without the explicit screen-share permission.
  if (!manualAllowed() || signal?.aborted) return false
  if (manual && capture) return true
  const claim = manual ??= Symbol()
  const cancel = () => { if (manual === claim) void stopManual(null) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (issue?.kind === 'stopped') setIssue(null)
    if (manual !== claim || !manualAllowed() || signal?.aborted) return false
    const c = await acquire()
    if (manual !== claim || !manualAllowed() || signal?.aborted) return false
    if (!c) manual = null
    emit()
    scheduleUploads(manualFeed, FRAME_INTERVAL_MS, wantsManualFrames)
    return manual === claim
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}
function remoteAllowed(): boolean {
  return remoteScreenAllowed(useSettingsStore.getState().permissions)
}
/** Remote host only, after the server has identified a verified session. */
export async function getScreenStream(id: string): Promise<MediaStream | null> {
  if (!id || !remoteAllowed()) return null
  if (remote && remote.id !== id) releaseRemoteScreen()
  const claim = remote ??= { id, feed: newFeed(`${REMOTE_SCREEN_PATH}?id=${encodeURIComponent(id)}`), paused: false }
  const c = await acquire()
  if (remote !== claim || !remoteAllowed()) return null
  if (!c) {
    releaseRemoteScreen()
    return null
  }
  emit()
  scheduleRemote()
  return remote === claim ? c.stream : null
}
export function releaseRemoteScreen(): void {
  if (!remote) return
  if (!manual && !context) {
    void stopScreenShare()
    return
  }
  const { feed } = remote
  remote = null
  clearTimer(feed)
  void markCold(feed)
  emit()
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
function markCold(feed: Feed): Promise<boolean> {
  if (feed.closing) return feed.closing
  const pending = feed.inFlight
  // IPC can't recall a dispatched POST. Let it settle before marking this
  // feed cold, and hold fresh uploads until the cleanup can't overwrite them.
  feed.closing = (async () => {
    try { if (pending) await pending } catch { /* still mark the feed cold */ }
    for (let tries = 0; tries < 2; tries++) {
      try { if ((await api(feed.path, { method: 'DELETE' })).ok) return true } catch { /* retry once */ }
    }
    return false // The server still rejects frames after their short freshness window.
  })().finally(() => { feed.closing = undefined })
  return feed.closing
}
function resetManual(why: ScreenUploadIssue | null): void {
  Object.assign(manualFeed, initialFrameState())
  // An ordinary stop ends "reduced"/"blocked", but must not erase an unread "stopped" notice.
  setIssue(why ?? (issue?.kind === 'stopped' ? issue : null))
}
function stopManual(why: ScreenUploadIssue | null): Promise<boolean> {
  if (!manual) return manualFeed.closing ?? Promise.resolve(true)
  if (!remote && !context) return stop(why)
  manual = null
  clearTimer(manualFeed)
  const cold = markCold(manualFeed)
  resetManual(why)
  emit()
  return cold
}

useSettingsStore.subscribe(({ permissions }) => {
  if (manual && !screenShareAllowed(permissions)) void stopManual(null)
  if (remote && !remoteScreenAllowed(permissions)) releaseRemoteScreen()
})

export function stopManualScreenShare(): Promise<boolean> {
  return stopManual(null)
}

export function stopScreenShare(): Promise<boolean> {
  return stop(null)
}
/** `why` is set only when manual uploads gave up, so the reason outlives the capture. */
async function stop(why: ScreenUploadIssue | null): Promise<boolean> {
  const wasManual = manual !== null
  const remoteFeed = remote?.feed
  generation++ // cancel a pending getDisplayMedia, including after stop/start
  opening = null
  context = null
  manual = null
  remote = null
  clearTimer(manualFeed)
  if (remoteFeed) clearTimer(remoteFeed)
  const old = capture
  capture = null
  if (old) {
    old.stream.getTracks().forEach(t => t.stop())
    old.video.srcObject = null
    void window.senti?.keepAwake?.(false, 'screenShare')
  }
  const manualCold = wasManual ? markCold(manualFeed) : manualFeed.closing
  const remoteCold = remoteFeed && markCold(remoteFeed)
  resetManual(why)
  if (old) emit()
  const results = await Promise.all([manualCold, remoteCold])
  return results.every(result => result !== false)
}
