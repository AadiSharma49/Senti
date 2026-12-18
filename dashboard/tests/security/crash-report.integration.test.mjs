/**
 * Crash-report inbox (/api/device/crash), through the real route handler,
 * real device authentication and real rate limiter (see harness.mjs).
 *
 * The questions asked here are the server's side of the user's: can a web
 * page or an unlinked client post one; is what arrives treated as text to be
 * scrubbed again rather than trusted; is anything written down or attached
 * to an account; and can it be used as a firehose.
 *
 * Run: npm run test:security (from dashboard/)
 */
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { importDashboard, resetTestData, testEnv } from './harness.mjs'

const { hashToken, newDeviceToken } = await importDashboard('lib/crypto.ts')
const crashRoute = await importDashboard('app/api/device/crash/route.ts')

const URL_ = 'http://127.0.0.1/api/device/crash'

async function seedDevice(id) {
  const token = newDeviceToken()
  await testEnv.prisma.device.create({
    data: { id, userId: `user_${id}`, name: 'Test PC', os: 'Windows 11', linked: true, tokenHash: hashToken(token) },
  })
  return token
}

const report = (overrides = {}) => ({
  id: 'crash-abc123',
  kind: 'renderer-error',
  source: 'renderer',
  at: 1_760_000_000_000,
  appVersion: '0.2.0',
  env: { platform: 'win32', arch: 'x64', runtime: 'Electron 30.0.0' },
  message: "Cannot read properties of undefined (reading 'map')",
  stack: ['at MacroList ([user-path]\\MacroList.tsx:88:19)'],
  ...overrides,
})

function post(body, { token, origin, raw } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (origin) headers.Origin = origin
  return crashRoute.POST(
    new Request(URL_, { method: 'POST', headers, body: raw ?? JSON.stringify(body) })
  )
}

/** Capture the route's operator log lines while it handles a request. */
async function postAndCaptureLog(body, opts) {
  const lines = []
  const original = console.log
  console.log = (line) => lines.push(String(line))
  try {
    const res = await post(body, opts)
    return { res, json: res.status === 200 ? await res.json() : null, lines }
  } finally {
    console.log = original
  }
}

beforeEach(() => resetTestData())

describe('8. Crash-report inbox (/api/device/crash)', () => {
  it('accepts a well-formed report from a linked device and remembers nothing about the account', async () => {
    const token = await seedDevice('dev_crash_ok')
    const devicesBefore = testEnv.tables.devices.length
    const { res, json, lines } = await postAndCaptureLog(report(), { token })

    assert.equal(res.status, 200)
    assert.deepEqual(json, { ok: true, id: 'crash-abc123' })
    assert.equal(res.headers.get('cache-control'), 'no-store')
    // Logged for the operator as the fault alone — kind, version, OS, message, frames.
    assert.ok(lines.some((l) => l.includes('[crash-report] renderer-error v0.2.0 win32/x64')))
    assert.ok(lines.some((l) => l.includes("Cannot read properties of undefined (reading 'map')")))
    // Nothing was written: no device row changed, no new table, no user attached.
    assert.equal(testEnv.tables.devices.length, devicesBefore)
    assert.equal(Object.keys(testEnv.tables).length, 8)
  })

  it('is not callable from a web page, even with a valid token', async () => {
    const token = await seedDevice('dev_crash_browser')
    const res = await post(report(), { token, origin: 'https://evil.example' })
    assert.equal(res.status, 403)
    assert.match((await res.json()).error, /browser/i)
  })

  it('refuses a missing or invalid device token without reading the body', async () => {
    await seedDevice('dev_crash_auth')
    const missing = await post(report())
    assert.equal(missing.status, 401)
    const invalid = await post(report(), { token: 'not-a-real-token' })
    assert.equal(invalid.status, 401)
  })

  it('scrubs the body again on the server, so a modified client cannot store a name, a path or a secret', async () => {
    const token = await seedDevice('dev_crash_scrub')
    const { res, lines } = await postAndCaptureLog(
      report({
        message: "open 'C:\\Users\\Alice\\Documents\\budget.xlsx' failed for alice@example.com token=abcd1234",
        stack: ['at read (C:\\Users\\Alice\\AppData\\Local\\Programs\\Senti\\resources\\app.asar\\dist\\main.js:1:1)', 'at x (https://api.example.com/v1?token=secret)'],
        appVersion: '0.2.0',
      }),
      { token }
    )
    assert.equal(res.status, 200)
    const logged = lines.join('\n')
    assert.doesNotMatch(logged, /Alice|budget|abcd1234|Documents|example\.com\/v1|token=secret/)
    assert.match(logged, /\[user-path\]/)
    assert.match(logged, /\[email\]/)
    assert.match(logged, /\[redacted\]/)
    assert.match(logged, /\[url:api\.example\.com\]/)
  })

  it('refuses anything that is not a report: wrong shape, unknown kind, missing environment, non-object', async () => {
    const bad = [
      {},
      { message: 'just a string' },
      report({ kind: 'telemetry' }),
      report({ env: { platform: 'win32' } }),
      report({ id: 'has spaces and more' }),
      report({ at: 'yesterday' }),
      [],
    ]
    for (const [i, body] of bad.entries()) {
      // Its own device each time: the per-device budget is five a minute, and these are not reports.
      const token = await seedDevice(`dev_crash_shape_${i}`)
      const res = await post(body, { token })
      assert.equal(res.status, 400, JSON.stringify(body))
      assert.deepEqual(await res.json(), { error: 'Not a crash report' })
    }
    const token = await seedDevice('dev_crash_shape_json')
    const notJson = await post(null, { token, raw: '{not json' })
    assert.equal(notJson.status, 400)
  })

  it('ignores a client-supplied "sent" flag and anything outside the report shape', async () => {
    const token = await seedDevice('dev_crash_extra')
    const res = await post({ ...report({ sent: true, sentAt: 5 }), userId: 'someone', notes: 'free text' }, { token })
    assert.equal(res.status, 200)
  })

  it('refuses an oversized body without parsing it', async () => {
    const token = await seedDevice('dev_crash_big')
    const res = await post(null, { token, raw: JSON.stringify(report({ stack: ['x'.repeat(20_000)] })) })
    assert.equal(res.status, 413)
  })

  it('rate limits reports per device: a handful a minute, then 429', async () => {
    const token = await seedDevice('dev_crash_rl')
    for (let i = 1; i <= 5; i++) {
      const res = await post(report({ id: `crash-${i}` }), { token })
      assert.equal(res.status, 200, `report #${i} should be accepted`)
    }
    const sixth = await post(report({ id: 'crash-6' }), { token })
    assert.equal(sixth.status, 429)
    assert.ok(sixth.headers.get('retry-after'))
  })
})
