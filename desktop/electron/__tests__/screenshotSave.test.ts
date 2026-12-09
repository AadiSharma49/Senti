import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * "Take a screenshot" from the spoken phrase all the way to the file on disk.
 *
 * Electron is mocked at its boundary — the screen returns a known 4×3 image —
 * but everything between is the real code: the phrase matcher, the permission
 * dial, the action layer, the preload bridge, and main's save routine. What
 * lands in the folder is then decoded and compared pixel for pixel with the
 * screen it was taken from.
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const mocks = vi.hoisted(() => ({
  userData: '',
  pictures: '',
  api: null as unknown,
  handlers: new Map<string, Handler>(),
  syncHandlers: new Map<string, Handler>(),
  getSources: vi.fn(),
  openPath: vi.fn(),
}))
const electron = {
  app: {
    getPath: (name: string) => (name === 'pictures' ? mocks.pictures : name === 'userData' ? mocks.userData : path.join(mocks.userData, name)),
    requestSingleInstanceLock: () => true,
    on: vi.fn(),
    whenReady: () => new Promise(() => {}),
  },
  ipcMain: {
    handle: (channel: string, fn: Handler) => void mocks.handlers.set(channel, fn),
    on: (channel: string, fn: Handler) => void mocks.syncHandlers.set(channel, fn),
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) =>
      Promise.resolve().then(() => {
        const handler = mocks.handlers.get(channel)
        if (!handler) throw new Error(`No handler for ${channel}`)
        return handler({}, ...args)
      }),
    sendSync: (channel: string, ...args: unknown[]) => {
      const event = { returnValue: undefined, senderFrame: { url: 'http://127.0.0.1:47631/index.html' } }
      mocks.syncHandlers.get(channel)!(event, ...args)
      return event.returnValue
    },
  },
  contextBridge: { exposeInMainWorld: (_: string, bridge: unknown) => void (mocks.api = bridge) },
  screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 4, height: 3 } }) },
  desktopCapturer: { getSources: mocks.getSources },
  shell: { openPath: mocks.openPath },
}
vi.mock('electron', () => ({ default: electron, ...electron }))

// --- A tiny PNG encoder/decoder, so "correct content" means the pixels ----

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buf: Buffer): number => {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.concat([Buffer.from(type), data])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(head))
  return Buffer.concat([len, head, crc])
}
/** What is "on screen": each pixel encodes its own position in colour. */
const WIDTH = 4
const HEIGHT = 3
const pixel = (x: number, y: number): [number, number, number, number] => [x * 40, y * 70, 200, 255]
const rawScanlines = (): Buffer => {
  const rows: number[] = []
  for (let y = 0; y < HEIGHT; y++) {
    rows.push(0) // filter: none
    for (let x = 0; x < WIDTH; x++) rows.push(...pixel(x, y))
  }
  return Buffer.from(rows)
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(WIDTH, 0)
ihdr.writeUInt32BE(HEIGHT, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // RGBA
const SCREEN_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(rawScanlines())),
  chunk('IEND', Buffer.alloc(0)),
])
/** The same pixels without the per-row filter bytes, as `decodeScanlines` returns them. */
const stripFilters = (raw: Buffer): Buffer => {
  const stride = 1 + WIDTH * 4
  const out: number[] = []
  for (let row = 0; row < HEIGHT; row++) out.push(...raw.subarray(row * stride + 1, (row + 1) * stride))
  return Buffer.from(out)
}
/** Decode a PNG file back to its raw (filter-stripped) scanlines. */
function decodeScanlines(file: Buffer): Buffer {
  expect(file.subarray(0, 8)).toEqual(SCREEN_PNG.subarray(0, 8)) // PNG signature
  const idat: Buffer[] = []
  let width = 0
  let height = 0
  for (let at = 8; at < file.length; ) {
    const len = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const data = file.subarray(at + 8, at + 8 + len)
    expect(file.readUInt32BE(at + 8 + len)).toBe(crc32(file.subarray(at + 4, at + 8 + len))) // intact
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4) }
    if (type === 'IDAT') idat.push(data)
    at += 12 + len
  }
  expect([width, height]).toEqual([WIDTH, HEIGHT])
  const raw = inflateSync(Buffer.concat(idat))
  // Only what our encoder writes: filter byte 0 at the start of each row.
  const stride = 1 + width * 4
  const out: number[] = []
  for (let row = 0; row < height; row++) {
    expect(raw[row * stride]).toBe(0)
    out.push(...raw.subarray(row * stride + 1, (row + 1) * stride))
  }
  return Buffer.from(out)
}

describe('screenshot command → saved file', () => {
  let bridge: Record<string, any>
  let storage: Map<string, string>
  let folder: string
  const savedFiles = (): string[] => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [])

  async function launch() {
    vi.resetModules()
    mocks.handlers.clear()
    mocks.syncHandlers.clear()
    await import('../main')
    await import('../preload')
    bridge = mocks.api as Record<string, any>
  }

  beforeEach(async () => {
    mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-shot-user-'))
    mocks.pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-shot-pictures-'))
    folder = path.join(mocks.pictures, 'Sentinel Screenshots')
    mocks.getSources.mockReset().mockResolvedValue([
      { id: 'screen:1', thumbnail: { isEmpty: () => false, toDataURL: () => `data:image/png;base64,${SCREEN_PNG.toString('base64')}` } },
    ])
    mocks.openPath.mockReset().mockResolvedValue('')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-09T14:03:07.123Z'))
    storage = new Map<string, string>()
    const localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    }
    await launch()
    vi.stubGlobal('window', { senti: bridge, localStorage, setTimeout, clearTimeout })
    vi.stubGlobal('localStorage', localStorage)
    const { DEFAULT_PERMISSIONS, useSettingsStore } = await import('../../src/state/settingsStore')
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: true, watchScreen: false } })
    ;(await import('../../src/state/actionLogStore')).useActionLogStore.getState().clearLog()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    fs.rmSync(mocks.userData, { recursive: true, force: true })
    fs.rmSync(mocks.pictures, { recursive: true, force: true })
  })

  it('saves the screen as a timestamped PNG in the Sentinel screenshots folder, pixel for pixel', async () => {
    const { answerLocalCommand } = await import('../../src/services/localCommands')
    // Exactly as a voice turn arrives: the wake parser lifts the address off.
    const { parseWake } = await import('../../src/services/wakeParse')
    const heard = parseWake('Hey Sentinel, take a screenshot of my screen')
    expect(heard).toEqual({ woke: true, command: 'take a screenshot of my screen' })
    const reply = await answerLocalCommand(heard.command)

    expect(savedFiles()).toEqual(['screenshot-2026-12-09T14-03-07-123.png'])
    const file = fs.readFileSync(path.join(folder, 'screenshot-2026-12-09T14-03-07-123.png'))
    expect(decodeScanlines(file)).toEqual(stripFilters(rawScanlines()))

    // Asked at full resolution: this file is kept, not described.
    expect(mocks.getSources).toHaveBeenCalledWith({ types: ['screen'], thumbnailSize: { width: WIDTH, height: HEIGHT } })
    // The first time, you are told where it went.
    expect(reply).toEqual({ text: 'Got it — saved in your Pictures folder, under Sentinel Screenshots.', audio: null, action: null })
    expect(storage.get('senti:screenshotsFolderTold')).toBe('1')
  })

  it('confirms briefly after the first time instead of repeating the location', async () => {
    const { answerLocalCommand } = await import('../../src/services/localCommands')
    const { SCREENSHOT_SAVED_REPLIES } = await import('../../src/services/screenshots')
    await answerLocalCommand('take a screenshot')

    vi.setSystemTime(new Date('2026-12-09T14:03:08.500Z'))
    expect(SCREENSHOT_SAVED_REPLIES).toContain((await answerLocalCommand('grab my screen'))?.text)
    vi.setSystemTime(new Date('2026-12-09T14:03:09.000Z'))
    const again = await answerLocalCommand('screenshot this')
    expect(SCREENSHOT_SAVED_REPLIES).toContain(again?.text)
    expect(again?.text).not.toMatch(/Pictures|folder/i)
    // Each one is its own file; none overwrote another.
    expect(savedFiles()).toEqual([
      'screenshot-2026-12-09T14-03-07-123.png',
      'screenshot-2026-12-09T14-03-08-500.png',
      'screenshot-2026-12-09T14-03-09-000.png',
    ])
  })

  it('never captures without the screen permission, and says so clearly', async () => {
    const { DEFAULT_PERMISSIONS, useSettingsStore } = await import('../../src/state/settingsStore')
    const { answerLocalCommand } = await import('../../src/services/localCommands')
    const { useActionLogStore } = await import('../../src/state/actionLogStore')
    // Both screen switches off — and "watchScreen" alone (impossible without
    // seeScreen, but checked here anyway) must not open a side door.
    for (const perms of [
      { ...DEFAULT_PERMISSIONS, seeScreen: false, watchScreen: false },
      { ...DEFAULT_PERMISSIONS, seeScreen: false, watchScreen: true },
      { seeScreen: false, watchScreen: false },
    ]) {
      useSettingsStore.setState({ permissions: perms as typeof DEFAULT_PERMISSIONS })
      const reply = await answerLocalCommand('take a screenshot')
      expect(reply?.text).toMatch(/not allowed to take screenshots.*Settings/)
      expect(reply?.action).toBeNull()
    }

    // Nothing was ever asked of the screen, and nothing is on disk.
    expect(mocks.getSources).not.toHaveBeenCalled()
    expect(savedFiles()).toEqual([])
    expect(fs.existsSync(folder)).toBe(false)

    // The refusal is in the action log, like every other denied action.
    const entry = useActionLogStore.getState().entries.at(-1)
    expect(entry).toMatchObject({ action: 'take_screenshot', status: 'rejected', reason: 'permission-denied' })

    // Turning the switch on is all it takes for the very next ask to work.
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, seeScreen: true, watchScreen: false } })
    expect(await answerLocalCommand('screenshot this')).toMatchObject({ action: null })
    expect(savedFiles()).toHaveLength(1)
  })

  it('opens the screenshots folder from Settings without capturing anything', async () => {
    expect(await bridge.openScreenshotsFolder()).toBe(true)
    expect(mocks.openPath).toHaveBeenCalledWith(folder)
    expect(fs.existsSync(folder)).toBe(true)
    expect(mocks.getSources).not.toHaveBeenCalled()
  })
})
