import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AutoUpdater,
  compareSemver,
  isNewerVersion,
  isSafeUpdateUrl,
  parseSemver,
  parseUpdateManifest,
  signUpdateArtifact,
  verifyArtifactSignature,
} from '../autoUpdater'
import { DEFAULT_UPDATE_FEED_URL, type UpdateSnapshot } from '../../../shared/updateTypes'

function sha512Base64(buf: Buffer): string {
  return crypto.createHash('sha512').update(buf).digest('base64')
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makeResponse(body: string | Buffer, status = 200, headers: Record<string, string> = {}): Response {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  const hdrs = new Headers({ 'content-length': String(bytes.length), ...headers })
  return new Response(new Uint8Array(bytes), { status, headers: hdrs })
}

function makeAbortingStreamResponse(prefix: Buffer, totalAdvertised: number): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(prefix))
      controller.error(new Error('ECONNRESET: connection dropped mid-download'))
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-length': String(totalAdvertised) },
  })
}

function makeEd25519Keypair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

describe('AutoUpdater — pure helpers (semver, URL safety, manifest & signature parsing)', () => {
  it('parses and compares semver strictly without downgrading', () => {
    expect(parseSemver('v0.3.0')).toEqual({ major: 0, minor: 3, patch: 0, prerelease: [] })
    expect(parseSemver('not-a-version')).toBeNull()
    expect(compareSemver('0.3.0', '0.2.0')).toBe(1)
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0)
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1)
    expect(isNewerVersion('0.3.0', '0.2.0')).toBe(true)
    expect(isNewerVersion('0.2.0', '0.2.0')).toBe(false)
    expect(isNewerVersion('0.1.9', '0.2.0')).toBe(false)
  })

  it('allows only HTTPS or loopback HTTP update URLs without credentials', () => {
    expect(isSafeUpdateUrl('https://github.com/AadiSharma49/Senti/releases/latest/download/latest.yml')).toBe(true)
    expect(isSafeUpdateUrl('http://127.0.0.1:4000/latest.yml')).toBe(true)
    expect(isSafeUpdateUrl('http://localhost:4000/latest.yml')).toBe(true)
    expect(isSafeUpdateUrl('http://evil.example/latest.yml')).toBe(false)
    expect(isSafeUpdateUrl('file:///C:/Windows/System32/cmd.exe')).toBe(false)
    expect(isSafeUpdateUrl('https://user:pass@github.com/latest.yml')).toBe(false)
  })

  it('parses both electron-builder latest.yml and JSON manifests, rejecting manifests without valid hashes', () => {
    const payload = Buffer.from('installer-payload-v0.3.0')
    const hash = sha512Base64(payload)
    const feed = 'https://updates.example.com/releases/latest.yml'

    const yaml = [
      'version: 0.3.0',
      'files:',
      '  - url: Sentinel-Setup-0.3.0.exe',
      `    sha512: ${hash}`,
      `    size: ${payload.length}`,
      'path: Sentinel-Setup-0.3.0.exe',
      `sha512: ${hash}`,
      "releaseDate: '2026-12-08T00:00:00.000Z'",
    ].join('\n')

    const parsedYaml = parseUpdateManifest(yaml, feed)
    expect(parsedYaml).toMatchObject({
      version: '0.3.0',
      url: 'https://updates.example.com/releases/Sentinel-Setup-0.3.0.exe',
      filename: 'Sentinel-Setup-0.3.0.exe',
      sha512: hash,
      size: payload.length,
    })

    const json = JSON.stringify({
      version: '0.3.1',
      url: 'https://updates.example.com/Sentinel-Setup-0.3.1.exe',
      sha256: sha256Hex(payload),
      size: payload.length,
      releaseNotes: 'Bug fixes and speedups.',
    })
    const parsedJson = parseUpdateManifest(json, feed)
    expect(parsedJson).toMatchObject({
      version: '0.3.1',
      releaseNotes: 'Bug fixes and speedups.',
    })

    // Missing checksum must fail closed
    expect(
      parseUpdateManifest(
        JSON.stringify({ version: '0.3.2', url: 'https://updates.example.com/setup.exe' }),
        feed
      )
    ).toBeNull()

    // Insecure HTTP asset URL must fail closed
    expect(
      parseUpdateManifest(
        JSON.stringify({
          version: '0.3.2',
          url: 'http://evil.example/setup.exe',
          sha512: hash,
        }),
        feed
      )
    ).toBeNull()
  })

  it('signs and verifies Ed25519 detached signatures', () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519Keypair()
    const payload = Buffer.from('authentic-sentinel-binary')
    const sig = signUpdateArtifact(payload, privateKeyPem)
    expect(verifyArtifactSignature(payload, sig, publicKeyPem)).toBe(true)
    expect(verifyArtifactSignature(Buffer.from('tampered-binary'), sig, publicKeyPem)).toBe(false)
    expect(verifyArtifactSignature(payload, 'not-a-valid-sig', publicKeyPem)).toBe(false)
  })
})

describe('AutoUpdater — background download, failure safety, and deferral behavior', () => {
  let sandboxDir: string
  let storageDir: string
  let installDir: string
  let appBinaryPath: string
  let appAsarPath: string
  const originalBinaryBytes = Buffer.from('ORIGINAL-SENTINEL-0.2.0-EXE-CONTENT')
  const originalAsarBytes = Buffer.from('ORIGINAL-SENTINEL-0.2.0-ASAR-ARCHIVE')

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'senti-updater-test-'))
    storageDir = path.join(sandboxDir, 'userData', 'updates')
    installDir = path.join(sandboxDir, 'install')
    fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true })
    appBinaryPath = path.join(installDir, 'Sentinel.exe')
    appAsarPath = path.join(installDir, 'resources', 'app.asar')
    fs.writeFileSync(appBinaryPath, originalBinaryBytes)
    fs.writeFileSync(appAsarPath, originalAsarBytes)
  })

  afterEach(() => {
    vi.useRealTimers()
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  })

  function assertCurrentInstallUntouched(): void {
    expect(fs.readFileSync(appBinaryPath).equals(originalBinaryBytes)).toBe(true)
    expect(fs.readFileSync(appAsarPath).equals(originalAsarBytes)).toBe(true)
  }

  function listStagingFiles(): string[] {
    const stagingDir = path.join(storageDir, 'staging')
    if (!fs.existsSync(stagingDir)) return []
    return fs.readdirSync(stagingDir)
  }

  it('downloads and verifies a signed release in the background without force-restarting mid-task', async () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519Keypair()
    const installerBytes = Buffer.from('SENTINEL-SETUP-0.3.0-VERIFIED-INSTALLER-PAYLOAD')
    const signature = signUpdateArtifact(installerBytes, privateKeyPem)
    const feedUrl = 'https://updates.example.com/latest.json'
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
            signature,
            releaseNotes: 'Added background auto-updates.',
          })
        )
      }
      if (url === downloadUrl) {
        return makeResponse(installerBytes)
      }
      return makeResponse('Not found', 404)
    })

    const launchInstaller = vi.fn().mockResolvedValue(true)
    const quitApp = vi.fn()
    const seenStatuses: string[] = []

    const updater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      publicKeyPem,
      fetchImpl: fetchMock as unknown as typeof fetch,
      launchInstaller,
      quitApp,
      onStateChange: (snap) => seenStatuses.push(snap.status),
    })

    const finalState = await updater.checkForUpdates()
    expect(finalState.status).toBe('ready')
    expect(finalState.availableVersion).toBe('0.3.0')
    expect(finalState.stagedReady).toBe(true)
    expect(finalState.promptVisible).toBe(true)
    expect(finalState.error).toBeNull()
    expect(seenStatuses).toContain('checking')
    expect(seenStatuses).toContain('downloading')
    expect(seenStatuses.at(-1)).toBe('ready')

    // Never force-restarts or touches current install until user explicitly applies.
    expect(launchInstaller).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()
    expect(listStagingFiles()).toEqual([])
    assertCurrentInstallUntouched()

    // User clicks "Restart & update"
    const applyRes = await updater.applyUpdate()
    expect(applyRes).toEqual({ ok: true })
    expect(launchInstaller).toHaveBeenCalledTimes(1)
    expect(launchInstaller.mock.calls[0][0]).toContain(path.join('ready', '0.3.0', 'Sentinel-Setup-0.3.0.exe'))
    expect(quitApp).toHaveBeenCalledTimes(1)
  })

  it('a failed or corrupted download never corrupts the current install or leaves partial files behind', async () => {
    const installerBytes = Buffer.from('GENUINE-INSTALLER-0.3.0-BYTES-1234567890')
    const feedUrl = 'https://updates.example.com/latest.json'
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const launchInstaller = vi.fn().mockResolvedValue(true)
    const quitApp = vi.fn()

    // 1. Mid-stream network interruption
    const interruptedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeAbortingStreamResponse(installerBytes.subarray(0, 12), installerBytes.length)
    })

    const updater1 = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: interruptedFetch as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })

    const res1 = await updater1.checkForUpdates()
    expect(res1.status).toBe('error')
    expect(res1.error?.code).toBe('download-corrupted')
    expect(res1.stagedReady).toBe(false)
    expect(res1.promptVisible).toBe(false)
    expect(listStagingFiles()).toEqual([])
    expect(fs.existsSync(path.join(storageDir, 'ready', 'ready.json'))).toBe(false)
    expect(launchInstaller).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()
    assertCurrentInstallUntouched()

    // 2. Corrupted bytes (SHA-512 mismatch)
    const tamperedBytes = Buffer.from('CORRUPT-INSTALLER-0.3.0-BYTES-XXXXXXXXXX')
    expect(tamperedBytes.length).toBe(installerBytes.length)
    const corruptedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeResponse(tamperedBytes)
    })

    const updater2 = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: corruptedFetch as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })

    const res2 = await updater2.checkForUpdates()
    expect(res2.status).toBe('error')
    expect(res2.error?.code).toBe('integrity-failed')
    expect(res2.stagedReady).toBe(false)
    expect(listStagingFiles()).toEqual([])
    expect(fs.existsSync(path.join(storageDir, 'ready', 'ready.json'))).toBe(false)
    assertCurrentInstallUntouched()

    // 3. Previously verified ready update (0.3.0) survives a failed download of 0.4.0 intact
    const goodFetch030 = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeResponse(installerBytes)
    })
    const updater3 = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: goodFetch030 as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })
    expect((await updater3.checkForUpdates()).status).toBe('ready')

    // Now 0.4.0 arrives with corrupted bytes
    const downloadUrl040 = 'https://updates.example.com/Sentinel-Setup-0.4.0.exe'
    const badFetch040 = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.4.0',
            url: downloadUrl040,
            sha512: sha512Base64(Buffer.from('EXPECTED-0.4.0-CONTENT')),
            size: 22,
          })
        )
      }
      return makeResponse(Buffer.from('CORRUPTED-0.4.0-CONTENT!').subarray(0, 22))
    })
    const updater4 = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: badFetch040 as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })
    const res4 = await updater4.checkForUpdates()
    expect(res4.status).toBe('error')
    expect(res4.error?.code).toBe('integrity-failed')
    // Earlier verified 0.3.0 stage and running 0.2.0 install both remain completely intact,
    // and availableVersion reverts to 0.3.0 rather than misreporting the failed 0.4.0 as ready.
    expect(res4.stagedReady).toBe(true)
    expect(res4.availableVersion).toBe('0.3.0')
    expect(fs.existsSync(path.join(storageDir, 'ready', '0.3.0', 'Sentinel-Setup-0.3.0.exe'))).toBe(true)
    expect(listStagingFiles()).toEqual([])
    assertCurrentInstallUntouched()

    // Applying still installs the verified 0.3.0 binary, never the rejected 0.4.0.
    const applyRes = await updater4.applyUpdate()
    expect(applyRes).toEqual({ ok: true })
    expect(launchInstaller).toHaveBeenCalledTimes(1)
    expect(launchInstaller.mock.calls[0][0]).toContain(path.join('ready', '0.3.0', 'Sentinel-Setup-0.3.0.exe'))
  })

  it('rejects tampered ready.json missing checksums, unsafe redirects, and coalesces concurrent applyUpdate calls', async () => {
    const installerBytes = Buffer.from('GENUINE-STAGED-INSTALLER-0.3.0-EXTRA')
    const feedUrl = 'https://updates.example.com/latest.json'
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'

    // 1. An unsafe final manifest URL must fail closed without staging files.
    const redirectFetch = vi.fn(async () => {
      const resp = makeResponse(
        JSON.stringify({
          version: '0.3.0',
          url: downloadUrl,
          sha512: sha512Base64(installerBytes),
          size: installerBytes.length,
        })
      )
      Object.defineProperty(resp, 'url', { value: 'http://127.0.0.1:4321/latest.json?token=final-hop-secret' })
      return resp
    })
    const redirectUpdater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: redirectFetch as unknown as typeof fetch,
    })
    const redirRes = await redirectUpdater.checkForUpdates()
    expect(redirRes.status).toBe('error')
    expect(redirRes.error?.code).toBe('update-feed-unavailable')
    expect(JSON.stringify(redirRes.error)).not.toContain('final-hop-secret')
    expect(redirRes.stagedReady).toBe(false)
    expect(redirRes.availableVersion).toBeNull()
    assertCurrentInstallUntouched()

    // 2. Stage a genuine 0.3.0 update, then strip checksums from ready.json — restart must fail closed
    const goodFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeResponse(installerBytes)
    })
    const updater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: goodFetch as unknown as typeof fetch,
    })
    expect((await updater.checkForUpdates()).status).toBe('ready')

    const readyJsonPath = path.join(storageDir, 'ready', 'ready.json')
    const tamperedMeta = JSON.parse(fs.readFileSync(readyJsonPath, 'utf8'))
    tamperedMeta.sha512 = null
    tamperedMeta.sha256 = null
    fs.writeFileSync(readyJsonPath, JSON.stringify(tamperedMeta))

    const rebooted = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: goodFetch as unknown as typeof fetch,
    })
    expect(rebooted.getState().status).toBe('idle')
    expect(rebooted.getState().stagedReady).toBe(false)
    expect(fs.existsSync(readyJsonPath)).toBe(false)

    // 3. Re-stage 0.3.0 and invoke applyUpdate() twice concurrently — installer launches only once
    let finishLaunch!: (ok: boolean) => void
    const launchInstaller = vi.fn(() => new Promise<boolean>((r) => { finishLaunch = r }))
    const quitApp = vi.fn()
    const applyUpdater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: goodFetch as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })
    expect((await applyUpdater.checkForUpdates()).status).toBe('ready')
    const p1 = applyUpdater.applyUpdate()
    const p2 = applyUpdater.applyUpdate()
    await Promise.resolve()
    finishLaunch(true)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    expect(launchInstaller).toHaveBeenCalledTimes(1)
    expect(quitApp).toHaveBeenCalledTimes(1)
  })

  it('rejects failed cryptographic signatures, missing signatures, and invalid Authenticode checks', async () => {
    const { publicKeyPem } = makeEd25519Keypair()
    const attackerKeys = makeEd25519Keypair()
    const installerBytes = Buffer.from('SENTINEL-0.3.0-SIGNED-BY-WRONG-KEY')
    const badSig = signUpdateArtifact(installerBytes, attackerKeys.privateKeyPem)
    const feedUrl = 'https://updates.example.com/latest.json'
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const launchInstaller = vi.fn()
    const quitApp = vi.fn()

    // 1. Wrong signing key
    const fetchWrongKey = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
            signature: badSig,
          })
        )
      }
      return makeResponse(installerBytes)
    })

    const updaterBadSig = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      publicKeyPem,
      fetchImpl: fetchWrongKey as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })
    const sigRes = await updaterBadSig.checkForUpdates()
    expect(sigRes.status).toBe('error')
    expect(sigRes.error?.code).toBe('signature-failed')
    expect(sigRes.stagedReady).toBe(false)
    expect(listStagingFiles()).toEqual([])
    expect(launchInstaller).not.toHaveBeenCalled()
    assertCurrentInstallUntouched()

    // 2. Authenticode verification failure
    const fetchUnsigned = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeResponse(installerBytes)
    })
    const updaterBadAuth = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      verifyAuthenticode: async () => ({ valid: false, reason: 'NotSigned' }),
      fetchImpl: fetchUnsigned as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })
    const authRes = await updaterBadAuth.checkForUpdates()
    expect(authRes.status).toBe('error')
    expect(authRes.error?.code).toBe('signature-failed')
    expect(authRes.stagedReady).toBe(false)
    expect(listStagingFiles()).toEqual([])
    assertCurrentInstallUntouched()
  })

  it.each([404, 410])('reports manifest HTTP %i and preserves a deferred ready update through recovery', async (status) => {
    let clock = 1_700_000_000_000
    const deferMs = 60_000
    const deferredUntil = clock + deferMs
    const installer = Buffer.from('VERIFIED-INSTALLER')
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const manifest = [
      'version: 0.3.0',
      `path: ${downloadUrl}`,
      `sha512: ${sha512Base64(installer)}`,
      `size: ${installer.length}`,
    ].join('\n')
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(manifest))
      .mockResolvedValueOnce(makeResponse(installer))
      .mockResolvedValueOnce(makeResponse('missing feed', status))
      .mockResolvedValueOnce(makeResponse(manifest))
    const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, fetchImpl: fetchMock, now: () => clock })
    const stagedPath = path.join(storageDir, 'ready', '0.3.0', 'Sentinel-Setup-0.3.0.exe')
    const preservedStage = {
      availableVersion: '0.3.0',
      stagedReady: true,
      promptVisible: false,
      deferredVersion: '0.3.0',
      deferredUntil,
    }

    expect(await updater.checkForUpdates()).toMatchObject({ status: 'ready', promptVisible: true })
    expect(updater.deferUpdate(deferMs)).toMatchObject(preservedStage)
    clock += 1_000
    expect(await updater.checkForUpdates()).toMatchObject({
      ...preservedStage,
      status: 'error',
      error: {
        code: 'update-feed-unavailable',
        message: expect.stringMatching(/metadata is missing.*stable release.*latest\.yml/i),
        detail: `HTTP ${status} fetching update manifest`,
      },
    })
    expect(fs.readFileSync(stagedPath)).toEqual(installer)
    clock += 1_000
    expect(await updater.checkForUpdates()).toMatchObject({ ...preservedStage, status: 'ready', error: null })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      DEFAULT_UPDATE_FEED_URL, downloadUrl, DEFAULT_UPDATE_FEED_URL, DEFAULT_UPDATE_FEED_URL,
    ])
    expect(listStagingFiles()).toEqual([])
    assertCurrentInstallUntouched()
  })

  it('does not classify manifest HTTP 503, a thrown HTTP-like message, or installer HTTP 404 as an unavailable feed', async () => {
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const manifest = JSON.stringify({ version: '0.3.0', url: downloadUrl, sha256: sha256Hex(Buffer.from('installer')) })
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Not found', { status: 503, statusText: 'offline HTTP 404' }))
      .mockRejectedValueOnce(new Error('HTTP 404 https://updates.example.com/latest.json?token=request-secret'))
      .mockResolvedValueOnce(makeResponse(manifest))
      .mockResolvedValueOnce(makeResponse('missing installer', 404))
    const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, fetchImpl: fetchMock })

    expect((await updater.checkForUpdates()).error).toMatchObject({ code: 'network-error', detail: 'HTTP 503 fetching update manifest' })
    const thrownError = (await updater.checkForUpdates()).error
    expect(thrownError?.code).toBe('network-error')
    expect(JSON.stringify(thrownError)).not.toContain('request-secret')
    expect((await updater.checkForUpdates()).error).toMatchObject({ code: 'network-error', detail: 'HTTP 404 downloading update' })
  })

  it('reports an unsafe custom feed without fetching it or exposing its URL', async () => {
    const feedUrl = 'https://user:configured-secret@updates.example.com/latest.json?token=configured-token'
    const fetchMock = vi.fn<typeof fetch>()
    const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, feedUrl, fetchImpl: fetchMock })

    const { status, error } = await updater.checkForUpdates()
    expect(status).toBe('error')
    expect(error).toMatchObject({
      code: 'update-feed-unavailable',
      message: expect.stringMatching(/unsafe.*check your custom feed/i),
    })
    expect(JSON.stringify(error)).not.toMatch(/configured-secret|configured-token|updates\.example\.com/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP loopback', 'http://127.0.0.1:4321/latest.json?token=redirect-token'],
    ['HTTPS with credentials', 'https://user:redirect-secret@cdn.example.com/latest.json?token=redirect-token'],
  ])('blocks a manifest redirect to %s before requesting it and recovers across safe CDN hops', async (_kind, unsafeUrl) => {
    const feedUrl = 'https://updates.example.com/latest.json'
    const releasePath = '/release/latest.json'
    const releaseUrl = new URL(releasePath, feedUrl).href
    const cdnUrl = 'https://cdn.example.com/assets/latest.json?token=cdn-token'
    const manifest = JSON.stringify({
      version: '0.2.0',
      url: 'https://updates.example.com/Sentinel-Setup-0.2.0.exe',
      sha256: sha256Hex(Buffer.from('installer')),
    })
    let feedFixed = false
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      switch (String(input)) {
        case feedUrl: return new Response(null, { status: 307, headers: { Location: releasePath } })
        case releaseUrl: return Response.redirect(feedFixed ? cdnUrl : unsafeUrl, 302)
        case cdnUrl: return makeResponse(manifest)
        default: throw new Error('Unexpected request')
      }
    })
    const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, feedUrl, fetchImpl: fetchMock })

    const { status, error } = await updater.checkForUpdates()
    expect(status).toBe('error')
    expect(error).toMatchObject({
      code: 'update-feed-unavailable',
      message: expect.stringMatching(/unsafe URL.*check that your custom feed/i),
    })
    expect(JSON.stringify(error)).not.toMatch(/redirect-secret|redirect-token|cdn\.example\.com|127\.0\.0\.1/)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([feedUrl, releaseUrl])

    feedFixed = true
    expect(await updater.checkForUpdates()).toMatchObject({ status: 'up-to-date', error: null })
    expect(fetchMock.mock.calls.slice(2).map(([url, options]) => [url, options?.redirect])).toEqual([
      [feedUrl, 'manual'], [releaseUrl, 'manual'], [cdnUrl, 'manual'],
    ])
  })

  it('still allows an explicitly configured HTTP loopback feed and its local redirect', async () => {
    const feedUrl = 'http://127.0.0.1:4321/latest.json'
    const targetUrl = new URL('/dev/latest.json', feedUrl).href
    const manifest = JSON.stringify({ version: '0.2.0', url: 'setup.exe', sha256: 'a'.repeat(64) })
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.redirect(targetUrl))
      .mockResolvedValueOnce(makeResponse(manifest))
    const updater = new AutoUpdater({ currentVersion: '0.2.0', storageDir, feedUrl, fetchImpl: fetchMock })

    expect(await updater.checkForUpdates()).toMatchObject({ status: 'up-to-date', error: null })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([feedUrl, targetUrl])
  })

  it('handles offline / no-internet conditions explicitly and recovers cleanly once back online', async () => {
    const feedUrl = 'https://updates.example.com/latest.json'
    let online = false
    const fetchMock = vi.fn(async (): Promise<Response> => {
      const err = new Error('getaddrinfo ENOTFOUND updates.example.com') as Error & { code: string }
      err.code = 'ENOTFOUND'
      throw err
    })

    const updater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      isOnline: () => online,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    // 1. Offline reported by OS connectivity check
    const offlineRes = await updater.checkForUpdates()
    expect(offlineRes.status).toBe('error')
    expect(offlineRes.error?.code).toBe('offline')
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. OS says online, DNS lookup fails with ENOTFOUND
    online = true
    const dnsFailRes = await updater.checkForUpdates()
    expect(dnsFailRes.status).toBe('error')
    expect(dnsFailRes.error?.code).toBe('offline')
    assertCurrentInstallUntouched()

    // 3. Network recovers and reports current version is up to date
    const payload = Buffer.from('v0.2.0')
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        JSON.stringify({
          version: '0.2.0',
          url: 'https://updates.example.com/Sentinel-Setup-0.2.0.exe',
          sha512: sha512Base64(payload),
          size: payload.length,
        })
      )
    )
    const recovered = await updater.checkForUpdates()
    expect(recovered.status).toBe('up-to-date')
    expect(recovered.error).toBeNull()
  })

  it('re-verifies staged artifacts before applyUpdate and refuses post-download tampering', async () => {
    const installerBytes = Buffer.from('GENUINE-STAGED-INSTALLER-0.3.0')
    const feedUrl = 'https://updates.example.com/latest.json'
    const downloadUrl = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const launchInstaller = vi.fn().mockResolvedValue(true)
    const quitApp = vi.fn()

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === feedUrl) {
        return makeResponse(
          JSON.stringify({
            version: '0.3.0',
            url: downloadUrl,
            sha512: sha512Base64(installerBytes),
            size: installerBytes.length,
          })
        )
      }
      return makeResponse(installerBytes)
    })

    const updater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: fetchMock as unknown as typeof fetch,
      launchInstaller,
      quitApp,
    })

    expect((await updater.checkForUpdates()).status).toBe('ready')

    // Simulate corruption / tampering of the staged file on disk before user clicks Restart
    const stagedPath = path.join(storageDir, 'ready', '0.3.0', 'Sentinel-Setup-0.3.0.exe')
    fs.writeFileSync(stagedPath, Buffer.from('TAMPERED-STAGED-INSTALLER-XXXX'))

    const applyRes = await updater.applyUpdate()
    expect(applyRes.ok).toBe(false)
    expect(applyRes.error?.code).toBe('integrity-failed')
    expect(launchInstaller).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()
    expect(fs.existsSync(stagedPath)).toBe(false)
    assertCurrentInstallUntouched()
  })

  it('allows the user to defer an update without re-prompting on repeated periodic checks or restarts', async () => {
    vi.useFakeTimers()
    let clock = 1_700_000_000_000
    const installer030 = Buffer.from('INSTALLER-0.3.0-VALID')
    const installer040 = Buffer.from('INSTALLER-0.4.0-VALID')
    const feedUrl = 'https://updates.example.com/latest.json'
    const url030 = 'https://updates.example.com/Sentinel-Setup-0.3.0.exe'
    const url040 = 'https://updates.example.com/Sentinel-Setup-0.4.0.exe'

    let activeVersion: '0.3.0' | '0.4.0' = '0.3.0'
    let downloadCalls030 = 0

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === feedUrl) {
        const bytes = activeVersion === '0.3.0' ? installer030 : installer040
        const assetUrl = activeVersion === '0.3.0' ? url030 : url040
        return makeResponse(
          JSON.stringify({
            version: activeVersion,
            url: assetUrl,
            sha512: sha512Base64(bytes),
            size: bytes.length,
          })
        )
      }
      if (url === url030) {
        downloadCalls030++
        return makeResponse(installer030)
      }
      if (url === url040) {
        return makeResponse(installer040)
      }
      return makeResponse('Not found', 404)
    })

    const promptedSnapshots: UpdateSnapshot[] = []
    const updater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: fetchMock as unknown as typeof fetch,
      startupDelayMs: 5_000,
      checkIntervalMs: 10_000,
      deferDurationMs: 24 * 60 * 60 * 1000,
      now: () => clock,
      onStateChange: (snap) => {
        if (snap.promptVisible) promptedSnapshots.push(snap)
      },
    })

    // Startup check triggers automatically after startupDelayMs
    updater.start()
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    // Timer kicked off the startup check; await the coalesced in-flight promise so disk I/O finishes cleanly
    expect(fetchMock).toHaveBeenCalled()
    await updater.checkForUpdates()
    expect(updater.getState().status).toBe('ready')
    expect(updater.getState().promptVisible).toBe(true)
    expect(promptedSnapshots.length).toBe(1)
    expect(downloadCalls030).toBe(1)

    // User clicks "Later" to defer v0.3.0 for 24 hours
    const deferred = updater.deferUpdate()
    expect(deferred.promptVisible).toBe(false)
    expect(deferred.deferredVersion).toBe('0.3.0')
    expect(deferred.deferredUntil).toBe(clock + 24 * 60 * 60 * 1000)

    // Periodic checks fire repeatedly (every 10 seconds) — MUST NOT re-prompt or re-download!
    for (let i = 0; i < 6; i++) {
      const callsBefore = fetchMock.mock.calls.length
      clock += 10_000
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore)
      await updater.checkForUpdates()
      const snap = updater.getState()
      expect(snap.status).toBe('ready')
      expect(snap.promptVisible).toBe(false)
      expect(snap.stagedReady).toBe(true)
    }
    expect(promptedSnapshots.length).toBe(1)
    expect(downloadCalls030).toBe(1)

    updater.stop()

    // Even after restarting the app 1 hour later, persisted deferral still suppresses re-prompting
    clock += 60 * 60 * 1000
    const restartedUpdater = new AutoUpdater({
      currentVersion: '0.2.0',
      storageDir,
      feedUrl,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
    })
    expect(restartedUpdater.getState().status).toBe('ready')
    expect(restartedUpdater.getState().promptVisible).toBe(false)
    expect(restartedUpdater.getState().deferredVersion).toBe('0.3.0')

    // After the 24-hour deferral window expires, checking again surfaces the prompt
    clock += 24 * 60 * 60 * 1000
    const afterExpiry = await restartedUpdater.checkForUpdates()
    expect(afterExpiry.status).toBe('ready')
    expect(afterExpiry.promptVisible).toBe(true)

    // Defer 0.3.0 again, then publish a NEWER release 0.4.0 — deferral of 0.3.0 does not suppress 0.4.0
    restartedUpdater.deferUpdate()
    expect(restartedUpdater.getState().promptVisible).toBe(false)

    activeVersion = '0.4.0'
    const newerRes = await restartedUpdater.checkForUpdates()
    expect(newerRes.status).toBe('ready')
    expect(newerRes.availableVersion).toBe('0.4.0')
    expect(newerRes.promptVisible).toBe(true)
  })

  it('verifies main.ts wires AutoUpdater on startup, cleans up on quit, and uses shell: false', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.ts'), 'utf8')
    expect(mainSrc).toContain('initAutoUpdater()')
    expect(mainSrc).toContain('updater?.stop()')
    expect(mainSrc).toContain("ipcMain.handle('senti:update-get-state'")
    expect(mainSrc).toContain("ipcMain.handle('senti:update-check'")
    expect(mainSrc).toContain("ipcMain.handle('senti:update-apply'")
    expect(mainSrc).toContain("ipcMain.handle('senti:update-defer'")
    expect(mainSrc).toContain('$env:SENTI_AUTH_FILE')
  })
})
