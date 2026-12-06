/**
 * Consolidated security integration test suite for Sentinel.
 *
 * Exercises the real security controls shipped across desktop and dashboard:
 *   1. CSP headers (Electron session-enforced policy + Dashboard HTTP headers)
 *   2. Navigation guards (Electron will-navigate + setWindowOpenHandler lockdown)
 *   3. Rate limiting (/api/device/link, /api/device/remote/pin, /api/device/vision, /api/commands)
 *   4. PIN brute-force lockout surviving session restart & viewer switch (/api/device/remote/session)
 *   5. Destructive confirmations (DevicesManager & AccountDangerZone wired to real API routes)
 *   6. Screen frame size cap (/api/device/screen 413 + desktop screenShare.ts fitting frames to it)
 *
 * Run: npm run test:security (from dashboard/)
 */
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  createDomHarness,
  dashboardRoot,
  importDashboard,
  importDesktop,
  repoRoot,
  resetTestData,
  testEnv,
} from './harness.mjs'

// Real Electron security modules
const { DEFAULT_SERVER_ORIGIN } = await importDesktop('electron/apiGuard.ts')
const {
  applyCspResponseHeaders,
  buildContentSecurityPolicy,
  installSessionCsp,
  shouldApplyCspToUrl,
} = await importDesktop('electron/csp.ts')
const { installNavigationGuards, isAppContentUrl } = await importDesktop('electron/navigationGuard.ts')

// Real Next.js config & security helpers
const nextConfig = (await importDashboard('next.config.mjs')).default
const { hashToken, newDeviceToken } = await importDashboard('lib/crypto.ts')

// Real Next.js route handlers
const linkRoute = await importDashboard('app/api/device/link/route.ts')
const pinRoute = await importDashboard('app/api/device/remote/pin/route.ts')
const sessionRoute = await importDashboard('app/api/device/remote/session/route.ts')
const visionRoute = await importDashboard('app/api/device/vision/route.ts')
const commandsRoute = await importDashboard('app/api/commands/route.ts')
const accountRoute = await importDashboard('app/api/account/route.ts')
const screenRoute = await importDashboard('app/api/device/screen/route.ts')

// Real desktop upload path (its `./api` import is the one seam: see harness.mjs)
const screenShare = await importDesktop('src/services/screenShare.ts')

// Real React client components
const DevicesManager = (await importDashboard('components/DevicesManager.tsx')).default
const AccountDangerZone = (await importDashboard('components/AccountDangerZone.tsx')).default

const SAMPLE_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA=='

function parseCspDirectives(policy) {
  const map = new Map()
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (!tokens.length) continue
    map.set(tokens[0], tokens.slice(1))
  }
  return map
}

async function seedDevice({ id, userId, name = 'Test PC', os = 'Windows 11', status = 'online', linked = true }) {
  const token = newDeviceToken()
  const device = await testEnv.prisma.device.create({
    data: { id, userId, name, os, status, linked, tokenHash: hashToken(token) },
  })
  return { device, token }
}

// ===========================================================================
// 1. CSP HEADERS
// ===========================================================================
describe('1. CSP headers (Electron session policy & dashboard HTTP headers)', () => {
  it('Electron CSP header is strictly restrictive and blocks inline scripts, eval, and unpinned hosts', () => {
    const policy = buildContentSecurityPolicy({ apiOrigin: DEFAULT_SERVER_ORIGIN })
    const directives = parseCspDirectives(policy)

    assert.deepEqual(directives.get('default-src'), ["'none'"])
    assert.deepEqual(directives.get('script-src'), ["'self'", "'wasm-unsafe-eval'"])
    assert.ok(!directives.get('script-src').includes("'unsafe-inline'"))
    assert.ok(!directives.get('script-src').includes("'unsafe-eval'"))
    assert.ok(!directives.get('script-src').includes('blob:'))
    assert.ok(!directives.get('script-src').includes('data:'))

    assert.deepEqual(directives.get('connect-src'), ["'self'", DEFAULT_SERVER_ORIGIN])
    assert.ok(!directives.get('connect-src').includes('https:'))
    assert.deepEqual(directives.get('object-src'), ["'none'"])
    assert.deepEqual(directives.get('frame-src'), ["'none'"])
    assert.deepEqual(directives.get('frame-ancestors'), ["'none'"])
    assert.deepEqual(directives.get('base-uri'), ["'none'"])
    assert.deepEqual(directives.get('form-action'), ["'none'"])

    // Injection attempt via apiOrigin fails shut to 'self' only.
    const hostile = buildContentSecurityPolicy({
      apiOrigin: "https://evil.example; script-src 'unsafe-inline' 'unsafe-eval'",
    })
    const hostileDirs = parseCspDirectives(hostile)
    assert.deepEqual(hostileDirs.get('connect-src'), ["'self'"])
    assert.deepEqual(hostileDirs.get('script-src'), ["'self'", "'wasm-unsafe-eval'"])
  })

  it('Electron session webRequest hook strips weaker CSP headers, enforces live policy, and is wired in main.ts before createWindow()', () => {
    let listener = null
    const fakeSession = {
      webRequest: {
        onHeadersReceived(fn) {
          listener = fn
        },
      },
    }

    let activeOrigin = DEFAULT_SERVER_ORIGIN
    const getPolicy = () => buildContentSecurityPolicy({ apiOrigin: activeOrigin })

    assert.equal(installSessionCsp(fakeSession, getPolicy), true)
    assert.equal(installSessionCsp(fakeSession, getPolicy), false, 'must be idempotent per session')
    assert.ok(listener, 'webRequest.onHeadersReceived listener must be installed')

    let intercepted
    listener(
      {
        url: 'http://127.0.0.1:47615/index.html',
        responseHeaders: {
          'Content-Type': ['text/html; charset=utf-8'],
          'content-security-policy': ["default-src * 'unsafe-inline' 'unsafe-eval'"],
          'Content-Security-Policy-Report-Only': ['default-src *'],
        },
      },
      (res) => {
        intercepted = res
      }
    )

    assert.equal(intercepted.cancel, false)
    assert.equal(intercepted.responseHeaders['content-security-policy'], undefined)
    assert.equal(intercepted.responseHeaders['Content-Security-Policy-Report-Only'], undefined)
    assert.deepEqual(intercepted.responseHeaders['Content-Security-Policy'], [getPolicy()])
    assert.deepEqual(intercepted.responseHeaders['Content-Type'], ['text/html; charset=utf-8'])
    assert.equal(shouldApplyCspToUrl('https://attacker.example/'), true)
    assert.equal(shouldApplyCspToUrl('devtools://devtools/bundled/inspector.html'), false)

    // Dynamic server-origin change updates connect-src live without re-installing.
    activeOrigin = 'http://localhost:3000'
    let updated
    listener({ url: 'http://127.0.0.1:47615/index.html', responseHeaders: {} }, (res) => {
      updated = res
    })
    const updatedDirs = parseCspDirectives(updated.responseHeaders['Content-Security-Policy'][0])
    assert.deepEqual(updatedDirs.get('connect-src'), ["'self'", 'http://localhost:3000'])

    // Wiring invariants across Electron main.ts and index.html
    const mainSrc = readFileSync(path.join(repoRoot, 'desktop/electron/main.ts'), 'utf8')
    const indexHtml = readFileSync(path.join(repoRoot, 'desktop/index.html'), 'utf8')
    assert.ok(mainSrc.includes("app.on('session-created'"), 'must enforce CSP on every created session')
    const readyIdx = mainSrc.indexOf('app.whenReady().then(')
    const installIdx = mainSrc.indexOf('installSessionCsp(session.defaultSession', readyIdx)
    const createIdx = mainSrc.indexOf('createWindow()', readyIdx)
    assert.ok(readyIdx >= 0 && installIdx > readyIdx && createIdx > installIdx)
    assert.ok(!indexHtml.toLowerCase().includes('content-security-policy'), 'no strippable meta CSP')
  })

  it('Dashboard HTTP responses carry Content-Security-Policy and anti-clickjacking headers from next.config.mjs', async () => {
    // 1) Verify real next.config.mjs header rules directly & over a real HTTP response.
    assert.equal(nextConfig.poweredByHeader, false)
    const rules = await nextConfig.headers()
    const catchAll = rules.find((r) => r.source === '/:path*')
    assert.ok(catchAll, 'next.config.mjs must apply security headers to /:path*')

    const server = createServer((_req, res) => {
      for (const h of catchAll.headers) res.setHeader(h.key, h.value)
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address()
      const res = await fetch(`http://127.0.0.1:${port}/dashboard`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'")
      assert.equal(res.headers.get('x-frame-options'), 'DENY')
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
      assert.ok(res.headers.get('strict-transport-security')?.includes('max-age=31536000'))
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
      assert.equal(res.headers.get('x-powered-by'), null)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }

    // 2) If a live Next.js server URL is provided, also verify its live HTTP headers directly.
    if (process.env.SECURITY_TEST_BASE_URL) {
      const live = await fetch(`${process.env.SECURITY_TEST_BASE_URL}/`)
      assert.equal(live.status, 200)
      assert.equal(live.headers.get('content-security-policy'), "frame-ancestors 'none'")
      assert.equal(live.headers.get('x-frame-options'), 'DENY')
      assert.equal(live.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(live.headers.get('x-powered-by'), null)
    }
  })
})

// ===========================================================================
// 2. NAVIGATION GUARDS
// ===========================================================================
describe('2. Navigation guard (Electron renderer lockdown)', () => {
  function createWebContentsHarness() {
    let windowOpenHandler = null
    let navigateListener = null
    const contents = {
      setWindowOpenHandler(fn) {
        windowOpenHandler = fn
      },
      on(event, fn) {
        assert.equal(event, 'will-navigate')
        navigateListener = fn
      },
    }
    return {
      contents,
      triggerNavigate(url) {
        let prevented = false
        navigateListener({ preventDefault() { prevented = true } }, url)
        return prevented
      },
      triggerWindowOpen(url) {
        return windowOpenHandler({ url })
      },
    }
  }

  it('blocks cross-origin, different-port, lookalike-host, and non-http navigate attempts while allowing same-origin app navigation', () => {
    const APP_ORIGIN = 'http://127.0.0.1:47615'
    const wc = createWebContentsHarness()
    const blocked = []

    installNavigationGuards(wc.contents, () => APP_ORIGIN, (kind, url) => blocked.push([kind, url]))

    // Same-origin navigation inside the app is permitted.
    assert.equal(wc.triggerNavigate('http://127.0.0.1:47615/settings?tab=security'), false)
    assert.equal(blocked.length, 0)

    // Cross-origin and hostile navigations must be prevented via event.preventDefault().
    const hostileUrls = [
      'https://evil.example/phish',
      'http://127.0.0.1:9999/other-local-service',
      'http://127.0.0.1:47615.evil.example/',
      'http://127.0.0.1:47615@evil.example/',
      'https://127.0.0.1:47615/',
      'file:///C:/Windows/System32/cmd.exe',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ]
    for (const url of hostileUrls) {
      assert.equal(wc.triggerNavigate(url), true, `expected will-navigate to block ${url}`)
      assert.equal(isAppContentUrl(url, APP_ORIGIN), false)
    }
    assert.equal(blocked.length, hostileUrls.length)
    assert.ok(blocked.every(([kind]) => kind === 'navigate'))
  })

  it('denies every window.open() attempt, fails shut before app server starts, and is wired on web-contents-created in main.ts', () => {
    const wc = createWebContentsHarness()
    const blocked = []
    let boundOrigin = ''

    installNavigationGuards(wc.contents, () => boundOrigin, (kind, url) => blocked.push([kind, url]))

    // Before packaged static server binds, even loopback navigation fails shut.
    assert.equal(wc.triggerNavigate('http://127.0.0.1:47615/'), true)

    // Once bound, same-origin succeeds lazily without re-installing.
    boundOrigin = 'http://127.0.0.1:47615'
    assert.equal(wc.triggerNavigate('http://127.0.0.1:47615/'), false)

    // window.open is denied unconditionally, even for the app's own origin.
    for (const url of ['https://evil.example/popup', 'http://127.0.0.1:47615/', 'about:blank']) {
      assert.deepEqual(wc.triggerWindowOpen(url), { action: 'deny' })
    }
    assert.equal(blocked.filter(([k]) => k === 'window-open').length, 3)

    const mainSrc = readFileSync(path.join(repoRoot, 'desktop/electron/main.ts'), 'utf8')
    assert.ok(mainSrc.includes("app.on('web-contents-created'"))
    assert.ok(mainSrc.includes('installNavigationGuards('))
  })
})

// ===========================================================================
// 3. RATE LIMITING ON ALL FOUR ROUTES
// ===========================================================================
describe('3. Rate limiting (real route handlers + real lib/ratelimit.ts)', () => {
  beforeEach(() => {
    resetTestData()
  })

  it('POST /api/device/link returns 429 on request #11 while GET reads and other accounts stay unaffected', async () => {
    testEnv.clerk.userId = 'user_rl_link_a'
    const ipA = '198.51.100.11'

    for (let i = 1; i <= 10; i++) {
      const res = await linkRoute.POST(
        new Request('http://127.0.0.1/api/device/link', {
          method: 'POST',
          headers: { 'x-forwarded-for': ipA },
        })
      )
      assert.equal(res.status, 200, `POST /api/device/link #${i} should succeed`)
      const body = await res.json()
      assert.ok(typeof body.token === 'string' && body.token.length >= 32)
    }

    const rejected = await linkRoute.POST(
      new Request('http://127.0.0.1/api/device/link', {
        method: 'POST',
        headers: { 'x-forwarded-for': ipA },
      })
    )
    assert.equal(rejected.status, 429)
    assert.equal(rejected.headers.get('cache-control'), 'no-store')
    const retryAfter = Number(rejected.headers.get('retry-after'))
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60)
    assert.deepEqual(await rejected.json(), { error: 'Too many requests' })

    // Separate read budget (30/min) is NOT starved by writes.
    const readRes = await linkRoute.GET(
      new Request('http://127.0.0.1/api/device/link', {
        headers: { 'x-forwarded-for': ipA },
      })
    )
    assert.equal(readRes.status, 200)
    assert.equal((await readRes.json()).length, 10)

    // Another user from another IP is completely unaffected.
    testEnv.clerk.userId = 'user_rl_link_b'
    const otherUserRes = await linkRoute.POST(
      new Request('http://127.0.0.1/api/device/link', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.12' },
      })
    )
    assert.equal(otherUserRes.status, 200)
  })

  it('POST /api/device/remote/pin returns 429 on request #6 while GET pin-status remains unaffected', async () => {
    const { token } = await seedDevice({ id: 'dev_rl_pin', userId: 'user_rl_pin' })
    const ip = '198.51.100.21'

    for (let i = 1; i <= 5; i++) {
      const res = await pinRoute.POST(
        new Request('http://127.0.0.1/api/device/remote/pin', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'x-forwarded-for': ip,
          },
          body: JSON.stringify({ pin: `1234${i}` }),
        })
      )
      assert.equal(res.status, 200, `POST /api/device/remote/pin #${i} should succeed`)
      assert.deepEqual(await res.json(), { ok: true, set: true })
    }

    const rejected = await pinRoute.POST(
      new Request('http://127.0.0.1/api/device/remote/pin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-forwarded-for': ip,
        },
        body: JSON.stringify({ pin: '99999' }),
      })
    )
    assert.equal(rejected.status, 429)
    assert.equal(rejected.headers.get('cache-control'), 'no-store')
    assert.ok(Number(rejected.headers.get('retry-after')) >= 1)
    assert.deepEqual(await rejected.json(), { error: 'Too many requests' })

    // Read bucket (remotePinRead, 20/min) remains available and never leaks the PIN.
    const statusRes = await pinRoute.GET(
      new Request('http://127.0.0.1/api/device/remote/pin', {
        headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': ip },
      })
    )
    assert.equal(statusRes.status, 200)
    assert.deepEqual(await statusRes.json(), { set: true })
  })

  it('POST /api/device/vision returns 429 on interactive ask #7 and on background frame #16 while isolating devices', async () => {
    const devInteractive = await seedDevice({ id: 'dev_rl_vis_ask', userId: 'user_rl_vis' })
    const devWatch = await seedDevice({ id: 'dev_rl_vis_watch', userId: 'user_rl_vis' })
    const devOther = await seedDevice({ id: 'dev_rl_vis_other', userId: 'user_rl_vis' })

    // Interactive asks (paid multimodal LLM + TTS): 6/min cap -> #7 is 429.
    for (let i = 1; i <= 6; i++) {
      const res = await visionRoute.POST(
        new Request('http://127.0.0.1/api/device/vision', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${devInteractive.token}`,
            'x-forwarded-for': '198.51.100.31',
          },
          body: JSON.stringify({ image: SAMPLE_JPEG, question: 'What is on screen?', context: false }),
        })
      )
      assert.equal(res.status, 200, `interactive vision #${i} should succeed`)
    }
    const askRejected = await visionRoute.POST(
      new Request('http://127.0.0.1/api/device/vision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${devInteractive.token}`,
          'x-forwarded-for': '198.51.100.31',
        },
        body: JSON.stringify({ image: SAMPLE_JPEG, question: 'One more', context: false }),
      })
    )
    assert.equal(askRejected.status, 429)
    assert.ok(Number(askRejected.headers.get('retry-after')) >= 1)

    // Background context watcher: 15/min overall device vision cap -> #16 is 429.
    for (let i = 1; i <= 15; i++) {
      const res = await visionRoute.POST(
        new Request('http://127.0.0.1/api/device/vision', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${devWatch.token}`,
            'x-forwarded-for': '198.51.100.32',
          },
          body: JSON.stringify({ image: SAMPLE_JPEG, context: true }),
        })
      )
      assert.equal(res.status, 200, `background vision #${i} should succeed`)
    }
    const watchRejected = await visionRoute.POST(
      new Request('http://127.0.0.1/api/device/vision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${devWatch.token}`,
          'x-forwarded-for': '198.51.100.32',
        },
        body: JSON.stringify({ image: SAMPLE_JPEG, context: true }),
      })
    )
    assert.equal(watchRejected.status, 429)
    assert.equal(watchRejected.headers.get('cache-control'), 'no-store')
    assert.ok(Number(watchRejected.headers.get('retry-after')) >= 1)

    // A separate device token on the same account is NOT throttled.
    const otherRes = await visionRoute.POST(
      new Request('http://127.0.0.1/api/device/vision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${devOther.token}`,
          'x-forwarded-for': '198.51.100.32',
        },
        body: JSON.stringify({ image: SAMPLE_JPEG, context: true }),
      })
    )
    assert.equal(otherRes.status, 200)
  })

  it('POST /api/commands returns 429 on request #11 per Clerk user while other users and GET history remain unaffected', async () => {
    await seedDevice({ id: 'dev_cmd_alice', userId: 'user_cmd_alice', name: 'Alice PC' })
    await seedDevice({ id: 'dev_cmd_bob', userId: 'user_cmd_bob', name: 'Bob PC' })

    testEnv.clerk.userId = 'user_cmd_alice'
    const sharedIp = '198.51.100.41'

    for (let i = 1; i <= 10; i++) {
      const res = await commandsRoute.POST(
        new Request('http://127.0.0.1/api/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': sharedIp },
          body: JSON.stringify({ deviceId: 'dev_cmd_alice', action: 'lock_workstation' }),
        })
      )
      assert.equal(res.status, 200, `POST /api/commands #${i} should succeed`)
      assert.equal((await res.json()).queued, true)
    }

    // #11 by Alice is rejected even when switching to a different disruptive action.
    const rejected = await commandsRoute.POST(
      new Request('http://127.0.0.1/api/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': sharedIp },
        body: JSON.stringify({ deviceId: 'dev_cmd_alice', action: 'power', mode: 'shutdown' }),
      })
    )
    assert.equal(rejected.status, 429)
    assert.equal(rejected.headers.get('cache-control'), 'no-store')
    assert.ok(Number(rejected.headers.get('retry-after')) >= 1)
    assert.deepEqual(await rejected.json(), { error: 'Too many requests' })

    // Same household IP, different Clerk user (Bob): must NOT share Alice's bucket.
    testEnv.clerk.userId = 'user_cmd_bob'
    const bobRes = await commandsRoute.POST(
      new Request('http://127.0.0.1/api/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': sharedIp },
        body: JSON.stringify({ deviceId: 'dev_cmd_bob', action: 'lock_workstation' }),
      })
    )
    assert.equal(bobRes.status, 200)

    // Alice's read history remains accessible, and no rejected spam was queued.
    testEnv.clerk.userId = 'user_cmd_alice'
    const historyRes = await commandsRoute.GET(
      new Request('http://127.0.0.1/api/commands?deviceId=dev_cmd_alice', {
        headers: { 'x-forwarded-for': sharedIp },
      })
    )
    assert.equal(historyRes.status, 200)
    const { commands } = await historyRes.json()
    assert.equal(commands.length, 8)
    assert.ok(commands.every((c) => c.action === 'lock_workstation'))
  })
})

// ===========================================================================
// 4. PIN BRUTE-FORCE LOCKOUT SURVIVING SESSION RESTART
// ===========================================================================
describe('4. PIN brute-force lockout (survives session restart & viewer switch)', () => {
  beforeEach(() => {
    resetTestData()
  })

  it('persists failure counter across explicit session end/restart and locks target on 5th wrong PIN via POST /api/device/remote/session', async () => {
    const userId = 'user_pin_lockout'
    const target = await seedDevice({ id: 'dev_lock_target', userId, name: 'Workstation' })
    const otherTarget = await seedDevice({ id: 'dev_lock_other', userId, name: 'Media PC' })
    const viewerA = await seedDevice({ id: 'dev_lock_viewer_a', userId, name: 'Laptop A' })
    const viewerB = await seedDevice({ id: 'dev_lock_viewer_b', userId, name: 'Laptop B' })

    const CORRECT_PIN = '7391'
    const WRONG_PIN = '0000'

    // Set real scrypt PINs on both target devices through the real PIN route.
    for (const [dev, ip] of [
      [target, '198.51.100.50'],
      [otherTarget, '198.51.100.51'],
    ]) {
      const setRes = await pinRoute.POST(
        new Request('http://127.0.0.1/api/device/remote/pin', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${dev.token}`,
            'x-forwarded-for': ip,
          },
          body: JSON.stringify({ pin: CORRECT_PIN }),
        })
      )
      assert.equal(setRes.status, 200)
    }

    const callSession = (token, ip, payload) =>
      sessionRoute.POST(
        new Request('http://127.0.0.1/api/device/remote/session', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'x-forwarded-for': ip,
          },
          body: JSON.stringify(payload),
        })
      )

    // Session 1 (Viewer A): start + 3 wrong PINs -> attemptsLeft: 4, 3, 2.
    const start1 = await callSession(viewerA.token, '198.51.100.52', {
      action: 'start',
      targetDeviceId: target.device.id,
    })
    assert.equal(start1.status, 200)
    const s1 = await start1.json()
    assert.equal(s1.state, 'pending')
    assert.equal(s1.method, 'pin')

    for (const expectedLeft of [4, 3, 2]) {
      const bad = await callSession(viewerA.token, '198.51.100.52', {
        action: 'verify',
        id: s1.id,
        pin: WRONG_PIN,
      })
      assert.equal(bad.status, 403)
      assert.deepEqual(await bad.json(), { error: 'bad-pin', attemptsLeft: expectedLeft })
    }

    // Explicitly end Session 1 and restart with a fresh Session 2.
    const end1 = await callSession(viewerA.token, '198.51.100.52', { action: 'end', id: s1.id })
    assert.equal(end1.status, 200)

    const start2 = await callSession(viewerA.token, '198.51.100.52', {
      action: 'start',
      targetDeviceId: target.device.id,
    })
    assert.equal(start2.status, 200)
    const s2 = await start2.json()
    assert.notEqual(s2.id, s1.id)

    // 4th wrong PIN on the restarted session MUST carry over the count (attemptsLeft: 1, NOT 4).
    const fourth = await callSession(viewerA.token, '198.51.100.52', {
      action: 'verify',
      id: s2.id,
      pin: WRONG_PIN,
    })
    assert.equal(fourth.status, 403)
    assert.deepEqual(await fourth.json(), { error: 'bad-pin', attemptsLeft: 1 })

    // Switch to Viewer B (different device + IP) and start Session 3 (replaces Session 2).
    const start3 = await callSession(viewerB.token, '198.51.100.53', {
      action: 'start',
      targetDeviceId: target.device.id,
    })
    assert.equal(start3.status, 200)
    const s3 = await start3.json()

    // 5th wrong PIN locks the target device for 10 minutes.
    const fifth = await callSession(viewerB.token, '198.51.100.53', {
      action: 'verify',
      id: s3.id,
      pin: WRONG_PIN,
    })
    assert.equal(fifth.status, 429)
    assert.equal(Number(fifth.headers.get('retry-after')), 600)
    const fifthBody = await fifth.json()
    assert.equal(fifthBody.error, 'locked-out')
    assert.equal(fifthBody.attemptsLeft, 0)
    assert.equal(fifthBody.retryAfterMs, 600_000)

    // Trying to restart a 4th session immediately is STILL locked out (even with a fresh start).
    const blockedStart = await callSession(viewerB.token, '198.51.100.53', {
      action: 'start',
      targetDeviceId: target.device.id,
    })
    assert.equal(blockedStart.status, 429)
    const blockedBody = await blockedStart.json()
    assert.equal(blockedBody.error, 'locked-out')
    assert.equal(blockedBody.attemptsLeft, 0)

    // Even trying the CORRECT PIN on the ended session is rejected while locked out.
    const verifyAfterLock = await callSession(viewerB.token, '198.51.100.53', {
      action: 'verify',
      id: s3.id,
      pin: CORRECT_PIN,
    })
    assert.equal(verifyAfterLock.status, 404) // session was ended on lockout

    // Lockout is scoped to the targeted device: starting a session on another PC still works.
    const otherStart = await callSession(viewerB.token, '198.51.100.53', {
      action: 'start',
      targetDeviceId: otherTarget.device.id,
    })
    assert.equal(otherStart.status, 200)
  })
})

// ===========================================================================
// 5. DESTRUCTIVE UI CONFIRMATIONS -> REAL API ROUTES
// ===========================================================================
describe('5. Destructive confirmations (real React components -> real API route handlers)', () => {
  beforeEach(() => {
    resetTestData()
  })

  it('DevicesManager blocks DELETE /api/device/link until explicitly confirmed, and removes device only after confirmation', async () => {
    const userId = 'user_ui_devices'
    testEnv.clerk.userId = userId
    await seedDevice({ id: 'dev_studio', userId, name: 'Studio Desktop', os: 'Windows 11', linked: true })
    await seedDevice({ id: 'dev_travel', userId, name: 'Travel Laptop', os: 'Windows 11', linked: true })

    const apiCalls = []
    const dom = await createDomHarness('http://127.0.0.1:3000/dashboard')
    try {
      dom.setFetch(async (input, init = {}) => {
        const url = new URL(String(input), 'http://127.0.0.1:3000')
        const method = (init.method || 'GET').toUpperCase()
        apiCalls.push({ method, pathname: url.pathname, body: init.body ? JSON.parse(String(init.body)) : null })

        const req = new Request(url.toString(), {
          method,
          headers: {
            origin: 'http://127.0.0.1:3000',
            host: '127.0.0.1:3000',
            'x-forwarded-for': '198.51.100.61',
            ...(init.headers || {}),
          },
          body: init.body,
        })
        if (url.pathname === '/api/device/link') {
          if (method === 'GET') return linkRoute.GET(req)
          if (method === 'POST') return linkRoute.POST(req)
          if (method === 'DELETE') return linkRoute.DELETE(req)
        }
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
      })

      await dom.render(dom.React.createElement(DevicesManager))
      await dom.flush()

      assert.ok(dom.container.textContent.includes('Studio Desktop'))
      assert.ok(dom.container.textContent.includes('Travel Laptop'))
      assert.equal(apiCalls.filter((c) => c.method === 'DELETE').length, 0)

      // Step 1: Click "Remove" on Studio Desktop -> must ONLY open confirmation, ZERO DELETE calls.
      const removeStudioBtn = dom.container.querySelector('button[aria-label="Remove Studio Desktop"]')
      assert.ok(removeStudioBtn)
      await dom.click(removeStudioBtn)

      assert.equal(apiCalls.filter((c) => c.method === 'DELETE').length, 0, 'Remove click must not call DELETE')
      const confirmGroup = dom.container.querySelector('div[role="group"][aria-label="Confirm removing Studio Desktop"]')
      assert.ok(confirmGroup, 'confirmation panel must open and name the device')
      assert.ok(confirmGroup.textContent.includes('Remove Studio Desktop?'))
      assert.equal(dom.document.activeElement?.textContent?.trim(), 'Cancel', 'focus must land on Cancel')

      // Step 2: Press Escape -> closes confirmation with ZERO DELETE calls; device still exists in DB.
      await dom.pressKey(confirmGroup, 'Escape')
      assert.equal(dom.container.querySelector('div[role="group"]'), null)
      assert.equal(apiCalls.filter((c) => c.method === 'DELETE').length, 0)
      assert.equal(testEnv.tables.devices.length, 2)

      // Step 3: Re-open and click Cancel -> still ZERO DELETE calls.
      await dom.click(dom.container.querySelector('button[aria-label="Remove Studio Desktop"]'))
      const cancelBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')
      assert.ok(cancelBtn)
      await dom.click(cancelBtn)
      assert.equal(dom.container.querySelector('div[role="group"]'), null)
      assert.equal(apiCalls.filter((c) => c.method === 'DELETE').length, 0)
      assert.equal(testEnv.tables.devices.length, 2)

      // Step 4: Re-open and confirm via "Remove device" -> NOW DELETE fires and removes the device.
      await dom.click(dom.container.querySelector('button[aria-label="Remove Studio Desktop"]'))
      const confirmRemoveBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Remove device'
      )
      assert.ok(confirmRemoveBtn)
      await dom.click(confirmRemoveBtn)

      const deletes = apiCalls.filter((c) => c.method === 'DELETE')
      assert.equal(deletes.length, 1)
      assert.deepEqual(deletes[0].body, { id: 'dev_studio' })
      assert.equal(testEnv.tables.devices.length, 1)
      assert.equal(testEnv.tables.devices[0].id, 'dev_travel')
      assert.ok(!dom.container.textContent.includes('Studio Desktop'))
      assert.ok(dom.container.textContent.includes('Travel Laptop'))
    } finally {
      await dom.cleanup()
    }
  })

  it('AccountDangerZone blocks DELETE /api/account until exact "DELETE" is typed and submitted (and server enforces confirm too)', async () => {
    const userId = 'user_ui_delete'
    testEnv.clerk.userId = userId
    testEnv.clerk.sessionId = 'sess_current'
    await testEnv.prisma.user.upsert({
      where: { id: userId },
      update: {},
      create: { id: userId, email: 'del@example.com', name: 'Del' },
    })
    await seedDevice({ id: 'dev_del_1', userId, name: 'Main PC' })

    // Server-side guard check: calling DELETE /api/account directly without exact "DELETE" is rejected with 400.
    const directBad = await accountRoute.DELETE(
      new Request('http://127.0.0.1:3000/api/account', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://127.0.0.1:3000',
          host: '127.0.0.1:3000',
        },
        body: JSON.stringify({ confirm: 'delete' }),
      })
    )
    assert.equal(directBad.status, 400)
    assert.equal(testEnv.clerk.deletedUsers.length, 0)
    assert.equal(testEnv.tables.devices.length, 1)

    const apiCalls = []
    let lastResponse = null
    const dom = await createDomHarness('http://127.0.0.1:3000/dashboard/settings')
    try {
      dom.setFetch(async (input, init = {}) => {
        const url = new URL(String(input), 'http://127.0.0.1:3000')
        const method = (init.method || 'GET').toUpperCase()
        apiCalls.push({ method, pathname: url.pathname, body: init.body ? JSON.parse(String(init.body)) : null })

        const req = new Request(url.toString(), {
          method,
          headers: {
            origin: 'http://127.0.0.1:3000',
            host: '127.0.0.1:3000',
            cookie: '__session=fake-token',
            ...(init.headers || {}),
          },
          body: init.body,
        })
        if (url.pathname === '/api/account' && method === 'DELETE') {
          lastResponse = await accountRoute.DELETE(req)
          return lastResponse
        }
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
      })

      await dom.render(dom.React.createElement(AccountDangerZone, { clerkEnabled: true }))

      // Step 1: Click "Delete account" -> opens confirmation form, ZERO DELETE calls.
      const openBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Delete account'
      )
      assert.ok(openBtn)
      await dom.click(openBtn)
      assert.equal(apiCalls.length, 0)

      let form = dom.container.querySelector('form')
      let input = dom.container.querySelector('input[aria-label="Type DELETE to confirm account deletion"]')
      let submitBtn = dom.container.querySelector('button[type="submit"]')
      assert.ok(form && input && submitBtn)
      assert.equal(submitBtn.disabled, true, 'submit button must be disabled before typing DELETE')

      // Step 2: Empty, lowercase, partial, and trailing-space inputs all block submission & API calls.
      for (const badText of ['', 'delete', 'DELET', 'DELETE ']) {
        await dom.type(input, badText)
        assert.equal(submitBtn.disabled, true, `submit must remain disabled for ${JSON.stringify(badText)}`)
        await dom.submit(form)
        assert.equal(apiCalls.length, 0, `form submit with ${JSON.stringify(badText)} must not call /api/account`)
      }
      assert.equal(testEnv.clerk.deletedUsers.length, 0)
      assert.equal(testEnv.tables.devices.length, 1)

      // Step 3: Typing "DELETE" then clicking Cancel resets the input and sends ZERO API calls.
      await dom.type(input, 'DELETE')
      assert.equal(submitBtn.disabled, false)
      const cancelBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')
      assert.ok(cancelBtn)
      await dom.click(cancelBtn)
      assert.equal(dom.container.querySelector('form'), null)
      assert.equal(apiCalls.length, 0)

      // Re-opening must start clean with submit disabled again.
      await dom.click(openBtn)
      form = dom.container.querySelector('form')
      input = dom.container.querySelector('input[aria-label="Type DELETE to confirm account deletion"]')
      submitBtn = dom.container.querySelector('button[type="submit"]')
      assert.equal(input.value, '')
      assert.equal(submitBtn.disabled, true)

      // Step 4: Typing exact "DELETE" enables submit and executes DELETE /api/account.
      await dom.type(input, 'DELETE')
      assert.equal(submitBtn.disabled, false, 'submit must enable once exact DELETE is typed')
      await dom.submit(form)

      assert.equal(apiCalls.length, 1)
      assert.equal(apiCalls[0].method, 'DELETE')
      assert.deepEqual(apiCalls[0].body, { confirm: 'DELETE' })
      assert.ok(lastResponse?.headers.get('set-cookie')?.includes('__session=;'))
      assert.deepEqual(testEnv.clerk.deletedUsers, [userId])
      assert.equal(testEnv.tables.devices.length, 0)
      assert.equal(testEnv.tables.users.length, 0)
      assert.deepEqual(dom.redirects, ['/'])
    } finally {
      await dom.cleanup()
    }
  })

  it('AccountDangerZone blocks POST /api/account (sign_out_all) until confirmed, then unlinks devices and revokes sessions', async () => {
    const userId = 'user_ui_signout'
    testEnv.clerk.userId = userId
    testEnv.clerk.sessionId = 'sess_cur'
    testEnv.clerk.activeSessions.push(
      { id: 'sess_other', userId },
      { id: 'sess_cur', userId }
    )
    await seedDevice({ id: 'dev_so_1', userId, name: 'Office PC' })

    const apiCalls = []
    const dom = await createDomHarness('http://127.0.0.1:3000/dashboard/settings')
    try {
      dom.setFetch(async (input, init = {}) => {
        const url = new URL(String(input), 'http://127.0.0.1:3000')
        const method = (init.method || 'GET').toUpperCase()
        apiCalls.push({ method, pathname: url.pathname, body: init.body ? JSON.parse(String(init.body)) : null })

        const req = new Request(url.toString(), {
          method,
          headers: {
            origin: 'http://127.0.0.1:3000',
            host: '127.0.0.1:3000',
            cookie: '__session=fake-token',
            ...(init.headers || {}),
          },
          body: init.body,
        })
        if (url.pathname === '/api/account' && method === 'POST') return accountRoute.POST(req)
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
      })

      await dom.render(dom.React.createElement(AccountDangerZone, { clerkEnabled: true }))

      // Click "Sign out all devices" -> opens confirmation only, ZERO API calls.
      const openBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Sign out all devices'
      )
      await dom.click(openBtn)
      assert.equal(apiCalls.length, 0)

      // Cancel -> closes with ZERO API calls.
      const cancelBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')
      await dom.click(cancelBtn)
      assert.equal(apiCalls.length, 0)
      assert.equal(testEnv.tables.devices.length, 1)

      // Re-open and confirm -> fires POST /api/account { action: 'sign_out_all' }.
      await dom.click(openBtn)
      const confirmBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Confirm sign out everywhere'
      )
      assert.ok(confirmBtn)
      await dom.click(confirmBtn)

      assert.equal(apiCalls.length, 1)
      assert.equal(apiCalls[0].method, 'POST')
      assert.deepEqual(apiCalls[0].body, { action: 'sign_out_all' })
      assert.equal(testEnv.tables.devices.length, 0)
      assert.deepEqual(testEnv.clerk.revokedSessions, ['sess_other', 'sess_cur'])
      assert.deepEqual(dom.redirects, ['/login'])
    } finally {
      await dom.cleanup()
    }
  })
})

// ===========================================================================
// 6. SCREEN FRAME UPLOAD SIZE CAP
// ===========================================================================
describe('6. Screen frame size cap (real /api/device/screen handler + real desktop upload path)', () => {
  /** The route's contract. If it changes, desktop/src/services/screenShare.ts must follow. */
  const MAX_FRAME_CHARS = 500_000
  const PREFIX = 'data:image/jpeg;base64,'
  /** A syntactically valid JPEG data URI of exactly `chars` characters. */
  const frameOf = (chars) => PREFIX + 'A'.repeat(chars - PREFIX.length)

  const post = (token, body, headers = {}) =>
    screenRoute.POST(
      new Request('http://127.0.0.1/api/device/screen', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body,
        ...(typeof body === 'string' ? {} : { duplex: 'half' }),
      })
    )

  beforeEach(() => {
    resetTestData()
  })

  it('stores real-size frames up to the limit and rejects one character more with a 413 that states the limit', async () => {
    const { device, token } = await seedDevice({ id: 'dev_frame_cap', userId: 'user_frame_cap' })
    const stored = () => testEnv.tables.screenFrames.find((f) => f.deviceId === device.id)

    // What a dense 16:9 code editor really encodes to at the PC's default 1280px / q0.5.
    const realistic = frameOf(343_000)
    const ok = await post(token, JSON.stringify({ data: realistic, sharing: true }))
    assert.equal(ok.status, 200)
    assert.equal(stored().data, realistic)

    const atLimit = frameOf(MAX_FRAME_CHARS)
    const edge = await post(token, JSON.stringify({ data: atLimit, sharing: true }))
    assert.equal(edge.status, 200, 'a frame of exactly the limit is accepted')
    assert.equal(stored().data.length, MAX_FRAME_CHARS)

    const over = await post(token, JSON.stringify({ data: frameOf(MAX_FRAME_CHARS + 1), sharing: true }))
    assert.equal(over.status, 413)
    assert.equal(over.headers.get('cache-control'), 'no-store')
    const body = await over.json()
    assert.equal(body.code, 'frame_too_large')
    assert.equal(body.maxFrameChars, MAX_FRAME_CHARS)
    assert.equal(body.maxBodyBytes, MAX_FRAME_CHARS + 1024)
    assert.match(body.error, /^Screen frame too large\. .*at most 500000 characters/)

    // The rejected frame replaced nothing: viewers still get the last good one.
    assert.equal(testEnv.tables.screenFrames.length, 1)
    assert.equal(stored().data, atLimit)

    // Size is not the only gate: a small non-image is still a plain 400.
    const svg = await post(token, JSON.stringify({ data: 'data:image/svg+xml;base64,PHN2Zz4=', sharing: true }))
    assert.equal(svg.status, 400)
    assert.deepEqual(await svg.json(), { error: 'Bad frame' })
  })

  it('refuses an oversized body without buffering it: by Content-Length up front, and mid-stream when chunked', async () => {
    const { device, token } = await seedDevice({ id: 'dev_frame_stream', userId: 'user_frame_stream' })
    const CHUNK = 64 * 1024
    const TOTAL = 8 * 1024 * 1024

    /** An 8 MiB upload that records how much of it the server actually pulled. */
    const hugeUpload = () => {
      const seen = { bytes: 0, cancelled: false }
      const chunk = new TextEncoder().encode('A'.repeat(CHUNK))
      const stream = new ReadableStream(
        {
          pull(controller) {
            if (seen.bytes >= TOTAL) return controller.close()
            seen.bytes += CHUNK
            controller.enqueue(chunk)
          },
          cancel() {
            seen.cancelled = true
          },
        },
        { highWaterMark: 0 }
      )
      return { seen, stream }
    }

    // Honest client: Content-Length says 8 MiB, so nothing is read at all.
    const declared = hugeUpload()
    const byHeader = await post(token, declared.stream, { 'Content-Length': String(TOTAL) })
    assert.equal(byHeader.status, 413)
    assert.equal((await byHeader.json()).code, 'frame_too_large')
    assert.equal(declared.seen.bytes, 0, 'body must not be read when Content-Length already exceeds the cap')

    // Chunked client (no Content-Length): cut off as soon as the cap is crossed.
    const chunked = hugeUpload()
    const byStream = await post(token, chunked.stream)
    assert.equal(byStream.status, 413)
    assert.equal((await byStream.json()).maxFrameChars, MAX_FRAME_CHARS)
    assert.equal(chunked.seen.cancelled, true, 'the upload stream must be cancelled, not drained')
    assert.ok(
      chunked.seen.bytes <= MAX_FRAME_CHARS + 1024 + 2 * CHUNK,
      `read ${chunked.seen.bytes} of ${TOTAL} bytes; expected to stop just past the cap`
    )

    assert.equal(testEnv.tables.screenFrames.filter((f) => f.deviceId === device.id).length, 0)

    // The cap is not a way around auth: no token, no body read, 401.
    const anon = hugeUpload()
    const unauth = await post(null, anon.stream)
    assert.equal(unauth.status, 401)
    assert.equal(anon.seen.bytes, 0)
  })

  it('desktop screenShare.ts shrinks a portrait-monitor frame to fit, the real route accepts it, and the user is told quality dropped', async () => {
    const { device, token } = await seedDevice({ id: 'dev_frame_e2e', userId: 'user_frame_e2e' })

    // Measured Chromium JPEG sizes for a dense code editor on a 1440x2560 portrait monitor.
    const PORTRAIT = { '1280@0.5': 1_080_423, '1280@0.35': 860_691, '960@0.35': 441_579, '640@0.3': 168_259 }
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
      toDataURL: (_type, quality) => frameOf(PORTRAIT[`${canvas.width}@${quality}`]),
    }
    const video = { videoWidth: 1440, videoHeight: 2560, play: async () => {} }
    const track = { addEventListener() {}, stop() {} }
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] }

    // Electron main's apiRequest, pointed at the real route handler instead of the network.
    const sent = []
    testEnv.deviceApi = async (path, opts) => {
      assert.equal(path, '/api/device/screen')
      const method = opts.method || 'GET'
      if (method === 'POST') sent.push(opts.body.data.length)
      const res = await screenRoute[method](
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        })
      )
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) }
    }

    const saved = ['window', 'navigator', 'document'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
    const install = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    install('window', globalThis)
    install('navigator', { mediaDevices: { getDisplayMedia: async () => stream } })
    install('document', { createElement: (tag) => (tag === 'canvas' ? canvas : video) })

    const issues = []
    const unsubscribe = screenShare.onScreenUploadIssue((issue) => issues.push(issue))
    try {
      screenShare.setFastFrames(true) // 200ms cadence keeps the test short
      assert.equal(await screenShare.startScreenShare(), true)

      const deadline = Date.now() + 5000
      while (sent.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))

      assert.ok(sent.length >= 2, 'frames should be flowing')
      assert.ok(
        sent.every((chars) => chars === PORTRAIT['960@0.35']),
        `every upload should be the first encode that fits, got ${sent}`
      )
      const row = testEnv.tables.screenFrames.find((f) => f.deviceId === device.id)
      assert.equal(row.data.length, PORTRAIT['960@0.35'], 'the real route stored the shrunken frame')
      assert.equal(row.sharing, true)
      assert.equal(issues.at(-1)?.kind, 'reduced')
      assert.match(issues.at(-1).message, /reduced quality/)
    } finally {
      await screenShare.stopScreenShare()
      unsubscribe()
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
    }
    assert.equal(
      testEnv.tables.screenFrames.find((f) => f.deviceId === device.id).sharing,
      false,
      'stopping marks the feed cold'
    )
  })
})
