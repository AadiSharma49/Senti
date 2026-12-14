import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as share from '../screenShare'
import type { ScreenUploadIssue } from '../screenShare'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../../state/settingsStore'

/**
 * What the PC does when /api/device/screen says a frame is too big.
 * The server is faked here with the real route's contract (413 + maxFrameChars);
 * dashboard/tests/security runs this same module against the real route handler.
 */
const request = vi.hoisted(() => vi.fn())
vi.mock('../api', () => ({ api: request }))

const PREFIX = 'data:image/jpeg;base64,'
const frameOf = (chars: number) => PREFIX + 'A'.repeat(chars - PREFIX.length)

// Measured Chromium JPEG sizes (data-URI chars) per encode the PC falls back through.
type Sizes = Record<'1280@0.5' | '1280@0.35' | '960@0.35' | '640@0.3', number>
const LANDSCAPE_EDITOR: Sizes = { '1280@0.5': 342_935, '1280@0.35': 273_711, '960@0.35': 140_251, '640@0.3': 54_151 }
const PORTRAIT_EDITOR: Sizes = { '1280@0.5': 1_080_423, '1280@0.35': 860_691, '960@0.35': 441_579, '640@0.3': 168_259 }
const NEVER_FITS: Sizes = { '1280@0.5': 3_000_000, '1280@0.35': 2_500_000, '960@0.35': 1_500_000, '640@0.3': 900_000 }

let screen: Sizes
let serverLimit: number
/** null = the size check answers; otherwise every POST gets this reply (a proxy, an outage). */
let serverOverride: { ok: boolean; status: number; data: unknown } | null

const stop = vi.fn()
const toDataURL = vi.fn((_type: string, quality: number): string =>
  frameOf(screen[`${canvas.width}@${quality}` as keyof Sizes]))
const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }), toDataURL }
const stream = { getVideoTracks: () => [{ addEventListener: vi.fn() }], getTracks: () => [{ stop }] }

const posted = (): number[] =>
  request.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([, opts]) => opts.body.data.length)
const deletes = () => request.mock.calls.filter(([, opts]) => opts?.method === 'DELETE')

let issues: Array<ScreenUploadIssue | null>
let unsubscribe: () => void
const issue = () => issues.at(-1) ?? null
const tick = (ms = 1000) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  screen = LANDSCAPE_EDITOR
  serverLimit = 500_000
  serverOverride = null
  request.mockImplementation(async (_path: string, opts: { method?: string; body?: { data: string } }) => {
    if (opts.method !== 'POST') return { ok: true, status: 200, data: { ok: true } }
    if (serverOverride) return serverOverride
    return opts.body!.data.length > serverLimit
      ? { ok: false, status: 413, data: { error: 'Screen frame too large.', code: 'frame_too_large', maxFrameChars: serverLimit } }
      : { ok: true, status: 200, data: { ok: true } }
  })
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn(async () => stream) } })
  vi.stubGlobal('document', {
    createElement: (tag: string) => tag === 'canvas' ? canvas : { videoWidth: 1920, videoHeight: 1080, play: async () => {} },
  })
  issues = []
  unsubscribe = share.onScreenUploadIssue(i => issues.push(i))
})
afterEach(async () => {
  await share.stopScreenShare()
  share.dismissScreenUploadIssue()
  unsubscribe()
  useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS } })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('screen frame uploads and the server size limit', () => {
  it('an ordinary screen goes up at full quality with nothing to report', async () => {
    await share.startScreenShare()
    await tick(3000)
    expect(posted()).toEqual([342_935, 342_935, 342_935])
    expect(canvas.toDataURL).toHaveBeenCalledTimes(3) // one encode per frame
    expect(issue()).toBeNull()
  })

  it('shrinks a frame it knows is too big instead of sending it to be refused', async () => {
    screen = PORTRAIT_EDITOR
    await share.startScreenShare()
    await tick(3000)
    expect(posted()).toEqual([441_579, 441_579, 441_579]) // nothing over the limit ever left the PC
    expect(canvas.toDataURL).toHaveBeenCalledTimes(5) // stepped down once (3 encodes), then one per frame
    expect(issue()).toMatchObject({ kind: 'reduced', message: expect.stringContaining('reduced quality') })
    expect(stop).not.toHaveBeenCalled()
  })

  it('adopts the limit a 413 states and retries smaller on the next tick, without treating it as a failed share', async () => {
    serverLimit = 200_000 // a server stricter than this build expects
    await share.startScreenShare()
    await tick(1000)
    expect(posted()).toEqual([342_935]) // refused once...
    await tick(1000)
    expect(posted()).toEqual([342_935, 140_251]) // ...then skipped 273,711 (known too big) and fit
    expect(issue()?.kind).toBe('reduced')
    await tick(20_000) // far past the 8-failure cut-off: still sharing, and never refused again
    expect(stop).not.toHaveBeenCalled()
    expect(posted().slice(1).every(chars => chars <= serverLimit)).toBe(true)
  })

  it('steps down on a bare 413 from a proxy that says nothing about the limit', async () => {
    serverOverride = { ok: false, status: 413, data: null }
    await share.startScreenShare()
    await tick(1000)
    serverOverride = null
    await tick(1000)
    expect(posted()).toEqual([342_935, 273_711])
    expect(issue()?.kind).toBe('reduced')
  })

  it('when no encode fits: sends nothing, says so, then stops a manual share with the reason on screen', async () => {
    screen = NEVER_FITS
    const started = await share.startScreenShare()
    expect(started).toBe(true)
    await tick(1000)
    expect(posted()).toEqual([]) // no doomed uploads
    expect(issue()).toMatchObject({ kind: 'blocked' })
    expect(stop).not.toHaveBeenCalled()
    await tick(7000)
    expect(posted()).toEqual([])
    expect(stop).toHaveBeenCalledOnce() // capture released rather than left running unseen
    expect(deletes()).toHaveLength(1) // feed marked cold for viewers
    expect(issue()).toMatchObject({ kind: 'stopped', message: expect.stringContaining('too detailed') })

    await share.stopScreenShare() // an unrelated stop must not erase the unread notice
    expect(issue()?.kind).toBe('stopped')
    screen = LANDSCAPE_EDITOR
    await share.startScreenShare() // starting again clears it
    expect(issue()).toBeNull()
  })

  it('a remote-control session keeps its capture while the JPEG fallback is blocked, and resumes when a frame fits', async () => {
    // A remote session only exists once remote control has been granted.
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, remoteControl: true } })
    screen = NEVER_FITS
    await share.getScreenStream('verified-session')
    await tick(20_000)
    expect(posted()).toEqual([])
    expect(stop).not.toHaveBeenCalled() // WebRTC still owns the stream
    expect(issue()).toBeNull() // relay quality is not a manual share issue
    screen = LANDSCAPE_EDITOR
    await tick(1000)
    expect(posted()).toEqual([54_151, 54_151, 54_151, 54_151, 54_151])
    expect(issue()).toBeNull()
  })

  it('returns to full sharpness once the screen is simple enough again', async () => {
    screen = PORTRAIT_EDITOR
    await share.startScreenShare()
    await tick()
    expect(issue()?.kind).toBe('reduced')
    screen = LANDSCAPE_EDITOR
    await tick(70_000)
    expect(posted().at(-1)).toBe(342_935)
    expect(issue()).toBeNull()
    // Finding out costs nothing extra: only the first step down re-encoded (twice).
    expect(canvas.toDataURL).toHaveBeenCalledTimes(posted().length + 2)
  })

  it('an unreachable or unlinked server stops a manual share with a reason, not silently', async () => {
    serverOverride = { ok: false, status: 0, data: { error: 'fetch failed' } }
    await share.startScreenShare()
    await tick(8000)
    expect(posted()).toHaveLength(8)
    expect(stop).toHaveBeenCalledOnce()
    expect(issue()).toMatchObject({ kind: 'stopped', message: expect.stringContaining("couldn't reach") })

    serverOverride = { ok: false, status: 401, data: { error: 'Unauthorized' } }
    await share.startScreenShare()
    await tick(8000)
    expect(issue()).toMatchObject({ kind: 'stopped', message: expect.stringContaining("isn't linked") })
  })
})
