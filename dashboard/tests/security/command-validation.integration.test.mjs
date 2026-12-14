import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { importDashboard, resetTestData, testEnv } from './harness.mjs'

const { hashToken, newDeviceToken } = await importDashboard('lib/crypto.ts')
const commands = await importDashboard('app/api/commands/route.ts')
const peers = await importDashboard('app/api/device/peers/route.ts')

const ORIGIN = 'http://127.0.0.1:3000'
const USER_ID = 'user_command_validation'
const TARGET_ID = 'dev_command_target'

for (const [path, route] of [['/api/commands', commands], ['/api/device/peers', peers]]) {
  describe(`POST ${path} command validation`, () => {
    let token
    beforeEach(async () => {
      resetTestData()
      testEnv.clerk.userId = USER_ID
      token = newDeviceToken()
      await testEnv.prisma.device.create({ data: { id: TARGET_ID, userId: USER_ID } })
      await testEnv.prisma.device.create({
        data: { id: 'dev_command_sender', userId: USER_ID, tokenHash: hashToken(token) },
      })
    })

    function enqueue(command) {
      return route.POST(new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: path === '/api/commands' ? { origin: ORIGIN } : { authorization: `Bearer ${token}` },
        body: JSON.stringify({ deviceId: TARGET_ID, ...command }),
      }))
    }

    it('rejects malformed known fields instead of queueing a fallback command', async () => {
      for (const command of [
        { action: 'screen_share', on: 'yes' },
        { action: 'screen_share', on: null },
        { action: 'screen_share' },
        { action: 'open_folder', root: 'documents', path: [] },
        { action: 'open_file', query: 'resume', root: 'not_a_root' },
        { action: 'reveal_in_explorer', name: 'resume.pdf', query: '' },
      ]) {
        const res = await enqueue(command)
        assert.equal(res.status, 400, JSON.stringify(command))
        assert.equal(res.headers.get('cache-control'), 'no-store')
        assert.deepEqual(await res.json(), { error: 'Bad request' })
      }
      assert.equal(testEnv.tables.deviceCommands.length, 0)
    })

    it('stores normalized args for valid commands, including explicit off and intentional omissions', async () => {
      const valid = [
        [{ action: 'screen_share', on: 'false' }, { on: false }],
        [{ action: 'screen_share', on: true }, { on: true }],
        [{ action: 'open_folder', root: ' Documents ', path: ' Reports/2026 ' }, { root: 'documents', path: 'Reports/2026' }],
        [{ action: 'lock_workstation' }, {}],
      ]
      for (const [command, args] of valid) {
        const res = await enqueue(command)
        assert.equal(res.status, 200)
        const queued = testEnv.tables.deviceCommands.at(-1)
        assert.deepEqual(await res.json(), { id: queued.id, queued: true })
        assert.equal(queued.deviceId, TARGET_ID)
        assert.equal(queued.action, command.action)
        assert.deepEqual(JSON.parse(queued.args), args)
      }
      assert.equal(testEnv.tables.deviceCommands.length, valid.length)
    })
  })
}
