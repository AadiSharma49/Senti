import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { importDashboard, resetTestData, testEnv } from './harness.mjs'

const relay = await importDashboard('app/api/device/remote/screen/route.ts')
const manual = await importDashboard('app/api/device/screen/route.ts')
const sibling = await importDashboard('app/api/device/peers/screen/route.ts')
const browser = await importDashboard('app/api/screen/route.ts')
const signal = await importDashboard('app/api/device/remote/signal/route.ts')
const { hashToken, newDeviceToken } = await importDashboard('lib/crypto.ts')
const { SESSION_STALE_MS } = await importDashboard('lib/remote.ts')

const ORIGIN = 'http://127.0.0.1:3000'
const ACCOUNT = 'user_screen_relay'
const HOST = 'dev_relay_host'
const VIEWER = 'dev_relay_viewer'
const PEER = 'dev_relay_peer'
const OTHER = 'dev_relay_other'
const SESSION = 'session_screen_relay'
const REMOTE_JPEG = 'data:image/jpeg;base64,/9j/Qg=='
const MANUAL_JPEG = 'data:image/jpeg;base64,/9j/QQ=='

let tokens
const deviceRequest = (path, id, method = 'GET', body) => new Request(`${ORIGIN}/api/device/${path}`, {
  method,
  headers: { authorization: `Bearer ${tokens[id]}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})
const relayRequest = (id, method = 'GET', body, session = SESSION) => deviceRequest(`remote/screen?id=${session}`, id, method, body)
const publish = (id = HOST, data = REMOTE_JPEG) => relay.POST(relayRequest(id, 'POST', { data }))
const manualPost = (body) => manual.POST(deviceRequest('screen', HOST, 'POST', body))
const chromeFeed = () => browser.GET(new Request(`${ORIGIN}/api/screen?deviceId=${HOST}`, { headers: { origin: ORIGIN } }))
const peerFeed = () => sibling.GET(deviceRequest(`peers/screen?deviceId=${HOST}`, PEER))
const readRelay = async (id = VIEWER, session) => {
  const response = await relay.GET(relayRequest(id, 'GET', undefined, session))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return (await response.json()).frame
}

async function assertManualFeeds(expected) {
  for (const read of [chromeFeed, peerFeed]) {
    const response = await read()
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.sharing, expected !== null)
    assert.equal(data.frame, expected)
  }
}

function createSession(data = {}) {
  return testEnv.prisma.remoteSession.create({ data: {
    id: SESSION, userId: ACCOUNT, viewerDeviceId: VIEWER, targetDeviceId: HOST, state: 'active', ...data,
  } })
}

beforeEach(async () => {
  resetTestData()
  testEnv.clerk.userId = ACCOUNT
  tokens = Object.fromEntries([HOST, VIEWER, PEER, OTHER].map(id => [id, newDeviceToken()]))
  for (const id of Object.keys(tokens)) {
    await testEnv.prisma.device.create({ data: { id, userId: id === OTHER ? 'user_other' : ACCOUNT, tokenHash: hashToken(tokens[id]), linked: true } })
  }
})

describe('session-only JPEG relay vs the account-wide manual feeds', () => {
  it('keeps remote-only pixels out of both account feeds and out of the signaling mailbox', async () => {
    await createSession()
    assert.equal((await publish()).status, 200)
    assert.equal(await readRelay(), REMOTE_JPEG)
    for (const id of [HOST, PEER, OTHER]) assert.equal(await readRelay(id), null)
    assert.deepEqual(await (await signal.GET(deviceRequest(`remote/signal?id=${SESSION}`, VIEWER))).json(), { signals: [] })
    await assertManualFeeds(null)

    assert.equal((await manualPost({ data: MANUAL_JPEG, scope: 'manual' })).status, 200)
    assert.equal((await publish()).status, 200)
    assert.equal(testEnv.tables.remoteSignals.length, 1)
    await assertManualFeeds(MANUAL_JPEG)
    assert.equal(await readRelay(), REMOTE_JPEG)

    await manual.DELETE(deviceRequest('screen', HOST, 'DELETE'))
    await assertManualFeeds(null)
    assert.equal(await readRelay(), REMOTE_JPEG)
  })

  it('fails closed for unscoped legacy writes and legacy rows, whose consent scope is unknown', async () => {
    testEnv.tables.screenFrames.push({ deviceId: HOST, data: REMOTE_JPEG, sharing: true, updatedAt: new Date() })
    await assertManualFeeds(null)
    assert.equal((await manualPost({ data: REMOTE_JPEG, sharing: true })).status, 400)
    assert.equal((await manualPost({ data: REMOTE_JPEG, scope: 'remote' })).status, 400)
    assert.equal(testEnv.tables.screenFrames.length, 1)
    await assertManualFeeds(null)
  })

  it('requires the target to publish and the correct live session to read, and expires old frames', async () => {
    await createSession({ state: 'pending' })
    assert.equal((await publish()).status, 403)
    const changeSession = (data) => testEnv.prisma.remoteSession.update({ where: { id: SESSION }, data })
    await changeSession({ state: 'active' })
    assert.equal((await publish(VIEWER)).status, 403)
    assert.equal((await publish(PEER)).status, 403)
    assert.equal((await publish()).status, 200)
    await createSession({ id: 'session_screen_new' })
    assert.equal(await readRelay(VIEWER, 'session_screen_new'), null)
    const row = testEnv.tables.remoteSignals[0]
    row.createdAt = new Date(Date.now() - 5000)
    assert.equal(await readRelay(), null)
    await publish()
    await changeSession({ heartbeatAt: new Date(Date.now() - SESSION_STALE_MS - 100) })
    assert.equal(await readRelay(), null)
    assert.equal((await publish()).status, 403)
    await changeSession({ state: 'ended', heartbeatAt: new Date() })
    assert.equal(await readRelay(), null)
    assert.equal((await publish()).status, 403)
    await relay.DELETE(relayRequest(PEER, 'DELETE'))
    assert.equal(testEnv.tables.remoteSignals.length, 1)
    await relay.DELETE(relayRequest(HOST, 'DELETE'))
    assert.equal(testEnv.tables.remoteSignals.length, 0)
  })
})
