import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { askSenti } from '../src/services/assistantService'
import { noteNetwork } from '../src/services/connectivity'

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

it('stops waiting for a canceled voice request and discards its late action', async () => {
  const controller = new AbortController()
  let answer!: (value: unknown) => void
  let started!: () => void
  const posted = new Promise<void>(resolve => { started = resolve })
  api.mockImplementationOnce(() => {
    started()
    return new Promise(resolve => { answer = resolve })
  })
  const reply = askSenti([], 'en-US', null, undefined, true, undefined, null, null, controller.signal)
  await posted
  expect(api.mock.lastCall?.[0]).not.toHaveProperty('proactive')

  controller.abort()
  expect(await reply).toEqual(empty)
  answer({ ok: true, status: 200, data: { ...media, reply: 'Late answer' } })
})

it('does not accept external audio for a private reply, even from an older server', async () => {
  api.mockResolvedValue({ ok: true, data: { reply: 'Private result.', audio: media.audio } })

  expect(await askSenti([], 'en-US', 'Private PC vitals')).toEqual({
    text: 'Private result.', audio: null, action: null, localOnly: true,
  })
})

it('does not post after its async offline recheck succeeds for a stopped turn', async () => {
  const controller = new AbortController()
  let answer!: (value: unknown) => void
  let started!: () => void
  const probing = new Promise<void>(resolve => { started = resolve })
  noteNetwork('unreachable')
  api.mockImplementationOnce(() => {
    started()
    return new Promise(resolve => { answer = resolve })
  })
  const reply = askSenti([], 'en-US', 'Private PC vitals', undefined, true, undefined, null, null, controller.signal)
  await probing
  controller.abort()
  answer({ status: 200 })

  expect(await reply).toEqual(empty)
  expect(api.mock.calls.map(([request]) => request.path)).toEqual(['/api/device/ping'])
})
