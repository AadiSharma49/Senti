import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rateLimit, clientIp } from '../ratelimit.ts'

describe('rateLimit', () => {
  it('allows up to `limit` hits and rejects hit `limit + 1` with retryAfter', () => {
    const key = `test:pin:${randomUUID()}`
    const budget = { limit: 5, windowMs: 60_000 }

    for (let i = 1; i <= 5; i++) {
      const r = rateLimit(key, budget)
      assert.equal(r.ok, true)
      assert.equal(r.remaining, 5 - i)
    }

    const blocked = rateLimit(key, budget)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.remaining, 0)
    assert.ok(blocked.retryAfter >= 1 && blocked.retryAfter <= 60)
  })

  it('isolates distinct route/method buckets (e.g. write vs read)', () => {
    const id = randomUUID()
    const writeKey = `link:write:ip:${id}`
    const readKey = `link:read:ip:${id}`

    for (let i = 0; i < 10; i++) {
      assert.equal(rateLimit(writeKey, { limit: 10, windowMs: 60_000 }).ok, true)
    }
    assert.equal(rateLimit(writeKey, { limit: 10, windowMs: 60_000 }).ok, false)

    // Exhausting write must not block read.
    const readRes = rateLimit(readKey, { limit: 30, windowMs: 60_000 })
    assert.equal(readRes.ok, true)
    assert.equal(readRes.remaining, 29)
  })

  it('resets once windowMs elapses', async () => {
    const key = `test:expiry:${randomUUID()}`
    const budget = { limit: 2, windowMs: 40 }

    assert.equal(rateLimit(key, budget).ok, true)
    assert.equal(rateLimit(key, budget).ok, true)
    assert.equal(rateLimit(key, budget).ok, false)

    await new Promise((r) => setTimeout(r, 55))
    const fresh = rateLimit(key, budget)
    assert.equal(fresh.ok, true)
    assert.equal(fresh.remaining, 1)
  })
})

describe('clientIp', () => {
  it('extracts first X-Forwarded-For entry, falls back to X-Real-IP, then unknown', () => {
    const fwd = new Request('http://127.0.0.1/api/device/link', {
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    })
    assert.equal(clientIp(fwd), '203.0.113.9')

    const real = new Request('http://127.0.0.1/api/device/remote/pin', {
      headers: { 'x-real-ip': '198.51.100.4' },
    })
    assert.equal(clientIp(real), '198.51.100.4')

    const bare = new Request('http://127.0.0.1/api/device/remote/pin')
    assert.equal(clientIp(bare), 'unknown')
  })
})
