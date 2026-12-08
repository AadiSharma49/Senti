import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { askSenti } from '../src/services/assistantService'

const api = vi.fn()
const autonomous = () => askSenti([], 'en-US', undefined, undefined, false, () => true)
const empty = { text: '', audio: null, action: null }
const media = { audio: 'data:audio/wav;base64,AAAA', action: { name: 'get_active_file', args: {} } }

beforeEach(() => {
  api.mockReset()
  vi.stubGlobal('window', { senti: { api } })
})
afterEach(() => vi.unstubAllGlobals())

it('keeps pairing feedback for a voice turn but never returns it as autonomous content', async () => {
  api.mockResolvedValue({ ok: false, status: 401 })
  expect(await autonomous()).toEqual(empty)
  expect(api.mock.lastCall?.[0]).toHaveProperty('proactive', true)
  expect(await askSenti([], 'en-US', undefined, undefined, true)).toEqual({
    ...empty, text: 'This device is not linked to an account yet. Open Settings and paste your pairing token.',
  })
})

it('returns an empty autonomous reply on transport failure; a manual request still rejects', async () => {
  const error = new Error('IPC unavailable')
  api.mockRejectedValue(error)
  expect(await autonomous()).toEqual(empty)
  await expect(askSenti([], 'en-US')).rejects.toBe(error)
})

it.each([undefined, '', '  \n'])('discards textless autonomous replies (%j), including media and actions', async reply => {
  api.mockResolvedValue({ ok: true, data: { ...media, reply } })
  expect(await autonomous()).toEqual(empty)
  expect(await askSenti([], 'en-US')).toEqual({ ...media, text: 'Sorry, I did not catch that.' })
})

it('keeps a successful guarded reply', async () => {
  api.mockResolvedValue({ ok: true, data: { reply: '  Take a break.  ', ...media } })
  expect(await autonomous()).toEqual({ text: 'Take a break.', ...media })
})
