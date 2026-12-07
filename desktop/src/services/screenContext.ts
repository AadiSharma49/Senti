import { api } from './api'
import { getPerformanceProfile, NORMAL_PROFILE } from './performanceProfile'
import { contextStill, setContextCapture } from './screenShare'
import { useSettingsStore } from '../state/settingsStore'
import { useScreenContextStore, type ScreenContext } from '../state/screenContextStore'
import { useScreenContextUiStore, type SharedScreenContext } from '../state/screenContextUiStore'

const VISION_CONTEXT_PATH = '/api/device/vision'
const VISION_CONTEXT_PROMPT =
  'Describe what is on this screen. Return a concise summary (1-2 sentences) ' +
  'of what the user is doing, which apps are visible, and what is happening. ' +
  'Also identify the primary app or activity.'

/**
 * Opt-in background screen context interval.
 *
 * Disabled by default (`permissions.watchScreen === false`). When the user
 * explicitly enables it in Settings alongside `seeScreen`, Sentinel samples a
 * downscaled still at the startup profile's cadence and sends changed frames
 * for analysis. The red capture badge stays visible the entire time.
 */
export const WATCH_INTERVAL_MS = NORMAL_PROFILE.screenSampleMs

/** Maximum age of an observation considered fresh for an explicit on-screen question. */
export const SCREEN_CONTEXT_FRESH_MS = 15_000

const MIN_CHANGE_RATIO = 0.03
const MAX_ERRORS_BEFORE_PAUSE = 5
const MAX_BACKOFF_MS = 60_000

let timer: number | null = null
let running = false
let lastDataUrl: string | null = null
let generation = 0
let unsubscribe: (() => void) | undefined
let consecutiveErrors = 0
let inFlightRefresh: { gen: number; promise: Promise<ScreenContext | null> } | null = null

interface VisionContextPayload {
  summary?: string
  apps?: string[]
  activity?: string
  label?: string
}

interface VisionContextResponse extends VisionContextPayload {
  context?: VisionContextPayload
}

/** True only when both explicit screen permissions are enabled. */
export function isScreenContextAllowed(): boolean {
  const { permissions } = useSettingsStore.getState()
  return permissions.watchScreen === true && permissions.seeScreen === true
}

/** True when a stored observation is recent enough to answer about what is on screen right now. */
export function isScreenContextFresh(
  ctx: ScreenContext | null,
  now = Date.now(),
  maxAgeMs = SCREEN_CONTEXT_FRESH_MS
): boolean {
  return !!ctx && ctx.fresh === true && now >= ctx.ts && now - ctx.ts <= maxAgeMs
}

/**
 * Build the exact structured payload shared with the assistant.
 * Both the transparency preview UI and the on-screen question path call this
 * helper so the user always sees the exact fields being sent.
 */
export function buildSharedScreenContext(ctx: ScreenContext): SharedScreenContext {
  return {
    summary: ctx.summary,
    apps: [...ctx.apps],
    activity: ctx.activity,
    label: ctx.label,
    capturedAt: new Date(ctx.ts).toISOString(),
  }
}

function clearScheduledTimer(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

function parseVisionContext(data: VisionContextResponse | undefined): ScreenContext | null {
  const payload = data?.context ?? data
  if (!payload?.summary) return null
  return {
    ts: Date.now(),
    summary: String(payload.summary).slice(0, 500),
    apps: Array.isArray(payload.apps) ? payload.apps.slice(0, 8).map(String) : [],
    activity: normalizeActivity(payload.activity),
    label: String(payload.label || payload.summary).slice(0, 80),
    fresh: true,
  }
}

export function backoffDelay(errors: number, intervalMs = WATCH_INTERVAL_MS): number {
  if (errors <= 0) return intervalMs
  if (errors >= MAX_ERRORS_BEFORE_PAUSE) return MAX_BACKOFF_MS
  return Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** errors)
}

/**
 * Start the opt-in background screen watcher. Safe to call multiple times —
 * at most one timer is ever armed across start/stop/permission transitions.
 */
export function startScreenContext(): void {
  if (running) return
  running = true
  let enabled: boolean | undefined
  const syncPermissions = () => {
    const nextAllowed = isScreenContextAllowed()
    if (enabled === nextAllowed) return
    enabled = nextAllowed
    // Invalidate pending profile reads and observations, including off/on flips.
    const gen = ++generation
    consecutiveErrors = 0
    lastDataUrl = null
    setContextCapture(enabled)
    if (enabled) {
      useScreenContextUiStore.getState().setError(null)
      useScreenContextStore.getState().startWatching()
      void getPerformanceProfile().then(({ screenSampleMs }) => schedule(gen, screenSampleMs))
    } else {
      clearScheduledTimer()
      inFlightRefresh = null
      useScreenContextStore.getState().reset()
      useScreenContextUiStore.getState().clearUi()
    }
  }
  syncPermissions()
  unsubscribe = useSettingsStore.subscribe(syncPermissions)
}

export function stopScreenContext(): void {
  running = false
  generation++
  clearScheduledTimer()
  lastDataUrl = null
  consecutiveErrors = 0
  inFlightRefresh = null
  unsubscribe?.()
  unsubscribe = undefined
  setContextCapture(false)
  useScreenContextStore.getState().reset()
  useScreenContextUiStore.getState().clearUi()
}

/**
 * Forget all stored screen summaries without turning off background watching
 * or restarting the capture stream. Also invalidates any in-flight observation
 * so pre-clear frames cannot repopulate the store.
 */
export function clearScreenContext(): void {
  const gen = ++generation
  clearScheduledTimer()
  lastDataUrl = null
  consecutiveErrors = 0
  inFlightRefresh = null
  useScreenContextStore.getState().clearHistory()
  useScreenContextUiStore.getState().clearUi()
  if (running && isScreenContextAllowed()) {
    void getPerformanceProfile().then(({ screenSampleMs }) => schedule(gen, screenSampleMs))
  }
}

/**
 * Capture and analyze a fresh screen observation on demand.
 * Strictly gated by the existing screen permissions — never captures silently
 * when background watching is turned off.
 */
export function refreshScreenContext(): Promise<ScreenContext | null> {
  if (!isScreenContextAllowed()) {
    useScreenContextUiStore
      .getState()
      .setError('Turn on “Watch my screen in the background” before capturing screen context.')
    return Promise.resolve(null)
  }

  const gen = generation
  if (inFlightRefresh && inFlightRefresh.gen === gen) {
    return inFlightRefresh.promise
  }

  const ownedCapture = !running
  const run = (async (): Promise<ScreenContext | null> => {
    const ui = useScreenContextUiStore.getState()
    ui.setRefreshing(true)
    ui.setError(null)
    if (ownedCapture) setContextCapture(true)
    try {
      const dataUrl = await contextStill()
      if (gen !== generation || !isScreenContextAllowed()) return null
      if (!dataUrl) {
        useScreenContextUiStore.getState().setError('Could not capture a screen frame right now.')
        return null
      }

      const res = await api<VisionContextResponse>(VISION_CONTEXT_PATH, {
        method: 'POST',
        body: { image: dataUrl, question: VISION_CONTEXT_PROMPT, language: 'en-US', context: true },
      })
      if (gen !== generation || !isScreenContextAllowed()) return null

      if (!res.ok) {
        const msg =
          res.status === 429
            ? 'Screen vision is rate-limited right now. Wait a moment and try again.'
            : 'Could not refresh screen context right now.'
        useScreenContextUiStore.getState().setError(msg)
        return null
      }

      const ctx = parseVisionContext(res.data)
      if (!ctx) {
        useScreenContextUiStore.getState().setError('Vision service returned an empty screen summary.')
        return null
      }

      lastDataUrl = dataUrl
      consecutiveErrors = 0
      useScreenContextStore.getState().pushContext(ctx)
      return ctx
    } catch {
      if (gen === generation && isScreenContextAllowed()) {
        useScreenContextUiStore.getState().setError('Could not reach the screen vision service.')
      }
      return null
    } finally {
      if (ownedCapture && !running) setContextCapture(false)
      if (inFlightRefresh?.gen === gen) {
        inFlightRefresh = null
        useScreenContextUiStore.getState().setRefreshing(false)
      }
    }
  })()

  inFlightRefresh = { gen, promise: run }
  return run
}

function schedule(gen: number, intervalMs: number, delay = intervalMs): void {
  if (gen !== generation || !running || !isScreenContextAllowed()) return
  clearScheduledTimer()
  timer = window.setTimeout(() => {
    timer = null
    void observe(gen, intervalMs)
  }, delay)
}

async function observe(gen: number, intervalMs: number): Promise<void> {
  if (gen !== generation || !running || !isScreenContextAllowed()) return
  let next = intervalMs
  try {
    const dataUrl = await contextStill()
    if (gen !== generation || !running || !isScreenContextAllowed()) return
    if (!dataUrl || !isChangedEnough(dataUrl, lastDataUrl)) return

    const res = await api<VisionContextResponse>(VISION_CONTEXT_PATH, {
      method: 'POST',
      body: { image: dataUrl, question: VISION_CONTEXT_PROMPT, language: 'en-US', context: true },
    })

    if (gen !== generation || !running || !isScreenContextAllowed()) return
    if (res.ok) {
      lastDataUrl = dataUrl
      consecutiveErrors = 0
      const ctx = parseVisionContext(res.data)
      if (ctx) {
        useScreenContextStore.getState().pushContext(ctx)
        useScreenContextUiStore.getState().setError(null)
      }
    } else {
      consecutiveErrors++
      next = backoffDelay(consecutiveErrors, intervalMs)
    }
  } catch {
    if (gen !== generation) return
    consecutiveErrors++
    next = backoffDelay(consecutiveErrors, intervalMs)
  } finally {
    schedule(gen, intervalMs, next)
  }
}

/**
 * Stride-sampled base64 diff across the full JPEG data URL so changes anywhere
 * on the screen (not just the JPEG header or top rows) are caught in O(1) time.
 */
function isChangedEnough(a: string | null, b: string | null): boolean {
  if (!a || !b) return true
  if (a === b) return false
  if (Math.abs(a.length - b.length) / Math.max(a.length, b.length, 1) >= MIN_CHANGE_RATIO) {
    return true
  }

  const len = Math.min(a.length, b.length)
  const samples = Math.min(len, 2000)
  const step = Math.max(1, Math.floor(len / samples))
  let diff = 0
  let checked = 0
  for (let i = 0; i < len; i += step) {
    checked++
    if (a.charCodeAt(i) !== b.charCodeAt(i)) diff++
  }
  return checked > 0 && diff / checked >= MIN_CHANGE_RATIO
}

function normalizeActivity(raw: unknown): ScreenContext['activity'] {
  const s = String(raw || '').toLowerCase().trim()
  const map: Record<string, ScreenContext['activity']> = {
    coding: 'coding', programming: 'coding', 'writing code': 'coding', 'editing code': 'coding',
    gaming: 'gaming', playing: 'gaming', 'in game': 'gaming',
    browsing: 'browsing', surfing: 'browsing', 'reading web': 'browsing',
    watching: 'watching', 'watching video': 'watching', 'watching movie': 'watching',
    reading: 'reading', 'reading document': 'reading',
    writing: 'writing', 'writing email': 'writing', 'writing doc': 'writing',
    working: 'working', 'in meeting': 'working', 'on a call': 'working',
    idle: 'idle', 'desktop empty': 'idle', nothing: 'idle',
  }
  return map[s] || 'unknown'
}
