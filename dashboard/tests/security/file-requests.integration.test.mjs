import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { importDashboard, resetTestData, testEnv } from './harness.mjs'

const { GET, POST, PATCH } = await importDashboard('app/api/device/files/route.ts')
const { hashToken } = await importDashboard('lib/crypto.ts')
const FILES = 'http://127.0.0.1:3000/api/device/files'
const EPOCH = Date.UTC(2026, 11, 10)
const requester = 'requester'
const target = 'target'
const sibling = 'sibling'
const payload = '{"base64":"dGVzdA=="}'

function call(handler, method, as, query = '', body) {
  return handler(new Request(`${FILES}${query}`, {
    method,
    headers: { Authorization: `Bearer synthetic-${as}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

const get = (as, query) => call(GET, 'GET', as, query)
const patch = (as, body) => call(PATCH, 'PATCH', as, '', body)
const collect = (as, id) => get(as, `?id=${id}`)

async function queue() {
  const res = await call(POST, 'POST', requester, '', { deviceId: target, kind: 'read', root: 'documents', relPath: 'example.txt' })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  return (await res.json()).id
}

async function fence() {
  const res = await get(target)
  assert.equal(res.status, 200)
  const { serverTime, requests } = await res.json()
  assert.deepEqual(requests, [])
  assert.equal(serverTime, Date.now())
  return serverTime
}

async function pending(after) {
  const res = await get(target, `?after=${after}`)
  assert.equal(res.status, 200)
  return (await res.json()).requests
}

describe('device file-request lifetime and roles', () => {
  beforeEach(async (t) => {
    resetTestData()
    t.mock.timers.enable({ apis: ['Date'], now: EPOCH })
    t.mock.method(performance, 'now', () => Date.now() - EPOCH)
    for (const id of [requester, target, sibling]) {
      await testEnv.prisma.device.create({ data: { id, userId: 'same-account', tokenHash: hashToken(`synthetic-${id}`) } })
    }
  })

  it('offers only work created strictly after the target fence', async (t) => {
    const before = await queue()
    t.mock.timers.tick(1)
    const after = await fence()
    const boundary = await queue()
    t.mock.timers.tick(1)
    const later = await queue()

    const jobs = await pending(after)
    assert.deepEqual(jobs.map((job) => job.id), [later])
    assert.equal(jobs[0].createdAt, EPOCH + 2)
    assert.equal(jobs[0].expiresAt, EPOCH + 45_002)
    assert.equal((await patch(target, { id: before, after, payload })).status, 404)
    assert.equal((await patch(target, { id: boundary, after, payload })).status, 404)
    assert.equal((await patch(target, { id: later, payload })).status, 400)
    assert.equal((await patch(target, { id: later, after, payload })).status, 200)
  })

  it('binds status and one-time results to the requesting device, and only accepts the target response', async (t) => {
    const after = await fence()
    t.mock.timers.tick(1)
    const id = await queue()
    assert.equal(testEnv.tables.fileRequests[0].requesterDeviceId, requester)

    assert.equal((await collect(sibling, id)).status, 404)
    assert.equal((await collect(target, id)).status, 404)
    assert.deepEqual(await (await collect(requester, id)).json(), { state: 'pending', payload: null, error: null })
    assert.equal((await patch(sibling, { id, after, payload })).status, 404)
    assert.equal((await patch(target, { id, after, payload })).status, 200)
    assert.equal((await patch(target, { id, after, payload })).status, 404)
    assert.equal((await collect(sibling, id)).status, 404)
    assert.equal((await collect(target, id)).status, 404)

    const reads = await Promise.all([collect(requester, id), collect(requester, id)])
    assert.deepEqual(reads.map((res) => res.status).sort(), [200, 404])
    const result = reads.find((res) => res.ok)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await result.json(), { state: 'done', payload, error: null })
    assert.equal(testEnv.tables.fileRequests.length, 0)
  })

  it('never offers expired work or accepts or exposes results at the expiry boundary', async (t) => {
    const after = await fence()
    t.mock.timers.tick(1)
    const open = await queue()
    const answered = await queue()
    t.mock.timers.tick(44_999)
    assert.deepEqual((await pending(after)).map((job) => job.id), [open, answered])
    assert.equal((await patch(target, { id: answered, after, payload })).status, 200)

    t.mock.timers.tick(1)
    assert.deepEqual(await pending(after), [])
    assert.equal((await patch(target, { id: open, after, payload })).status, 404)
    assert.equal((await collect(requester, open)).status, 404)
    const expired = await collect(requester, answered)
    assert.equal(expired.status, 404)
    assert.equal(expired.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await expired.json(), { error: 'Not found' })
    assert.equal(testEnv.tables.fileRequests[0].payload, null)
  })
})
