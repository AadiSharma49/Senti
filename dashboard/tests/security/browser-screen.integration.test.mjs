import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createDomHarness, importDashboard, resetTestData, testEnv } from './harness.mjs'

const { GET } = await importDashboard('app/api/screen/route.ts')
const RemoteView = (await importDashboard('components/RemoteView.tsx')).default

const ORIGIN = 'http://127.0.0.1:3000'
const USER_ID = 'user_browser_screen'
const DEVICE_ID = 'dev_browser_screen'
const SCREEN_PATH = `/api/screen?deviceId=${DEVICE_ID}`
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA=='

const readScreen = () => GET(new Request(`${ORIGIN}${SCREEN_PATH}`, { headers: { origin: ORIGIN } }))

function storeFrame(sharing, updatedAt = new Date()) {
  const row = { deviceId: DEVICE_ID, data: `manual:${JPEG}`, sharing, updatedAt }
  testEnv.tables.screenFrames.push(row)
  return row
}

async function readFrame() {
  const response = await readScreen()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json()
}

describe('Browser screen feed (real /api/screen handler and RemoteView)', () => {
  beforeEach(async () => {
    resetTestData()
    testEnv.clerk.userId = USER_ID
    await testEnv.prisma.device.create({ data: { id: DEVICE_ID, userId: USER_ID } })
  })

  it('returns no frame when the device has never shared', async () => {
    assert.deepEqual(await readFrame(), { frame: null, sharing: false })
  })

  for (const { name, sharing, ageMs, active } of [
    { name: 'fresh active', sharing: true, ageMs: 9_999, active: true },
    { name: 'stopped', sharing: false, ageMs: 0, active: false },
    { name: 'stale', sharing: true, ageMs: 10_000, active: false },
  ]) {
    it(`only returns pixels while sharing is active (${name})`, async (t) => {
      const now = Date.now()
      t.mock.method(Date, 'now', () => now)
      const updatedAt = new Date(now - ageMs)
      storeFrame(sharing, updatedAt)
      assert.deepEqual(await readFrame(), {
        frame: active ? JPEG : null,
        sharing: active,
        updatedAt: updatedAt.toISOString(),
      })
    })
  }

  it('removes the displayed frame when sharing stops, even if an older poll finishes later', async (t) => {
    const dom = await createDomHarness(`${ORIGIN}/dashboard/remote`)
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
    const row = storeFrame(true)
    const poll = () => dom.act(async () => t.mock.timers.tick(1200))
    let releaseOlderPoll
    let olderPollCaptured = false
    const olderPollHeld = new Promise((resolve) => { releaseOlderPoll = resolve })
    const screen = () => dom.container.querySelector('img[alt^="Live screen"]')
    try {
      let reads = 0
      dom.setFetch(async (path) => {
        assert.equal(path, SCREEN_PATH)
        const isOlderPoll = ++reads === 2
        const response = await readScreen()
        if (isOlderPoll) {
          olderPollCaptured = true
          await olderPollHeld
        }
        return response
      })
      await dom.render(dom.React.createElement(RemoteView, {
        initial: [{ id: DEVICE_ID, name: 'Test PC', os: 'Windows', status: 'online', lastSeen: new Date().toISOString() }],
      }))

      await poll()
      assert.equal(screen()?.getAttribute('src'), JPEG)
      await poll() // The server answered while sharing, but the response has not reached the UI.
      assert.equal(olderPollCaptured, true)
      row.sharing = false
      await poll()
      assert.ok(!screen(), 'stopping sharing must clear the displayed frame')

      await dom.act(async () => releaseOlderPoll())
      assert.ok(!screen(), 'an out-of-order response must not restore old pixels')
    } finally {
      releaseOlderPoll()
      await dom.cleanup()
    }
  })
})
