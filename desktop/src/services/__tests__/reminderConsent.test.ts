import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Reminder, ReminderRequest } from '../../../../shared/reminderTypes'
import { setActionConfirmer, type ActionConfirmationRequest } from '../../state/actionConfirmStore'
import { useActionLogStore } from '../../state/actionLogStore'
import { useSettingsStore } from '../../state/settingsStore'
import { parseReminderCommand } from '../reminderParse'
import { answerReminderCommand, scheduleFromModel } from '../reminders'

const NOW = new Date(2026, 11, 9, 13).getTime()
const DURATION = 20 * 60_000
const TASK = 'sealed appointment'
const REMINDER: Reminder = {
  id: 'private-reminder-id', kind: 'reminder', text: TASK, dueAt: NOW + DURATION, createdAt: NOW,
}
const MODEL_ARGS = { task: TASK, when: 'in 20 minutes' }
const SET_PHRASE = `remind me to ${TASK} in 20 minutes`
const CANCELLED = 'Cancelled — I did not run that action.'

function local(phrase: string, now = NOW) {
  const command = parseReminderCommand(phrase)
  if (!command) throw new Error(`Not a reminder command: ${phrase}`)
  return answerReminderCommand(command, now)
}

function createBridge() {
  return {
    reminderAdd: vi.fn(async (request: ReminderRequest) => ({
      ok: true, reminder: { ...REMINDER, ...request },
    })),
    reminderList: vi.fn(async () => [REMINDER]),
    reminderCancel: vi.fn(async (_id: string) => true),
  }
}

describe('reminder action consent and audit', () => {
  let bridge: ReturnType<typeof createBridge>
  let storage: Map<string, string>
  const entries = () => useActionLogStore.getState().entries
  const persisted = () => storage.get('senti:actionLog') ?? ''

  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    bridge = createBridge()
    vi.stubGlobal('window', { senti: bridge })
    useActionLogStore.getState().clearLog()
    useSettingsStore.setState({ confirmActions: true })
  })

  afterEach(() => {
    setActionConfirmer(null)
    useSettingsStore.setState({ confirmActions: false })
    useActionLogStore.getState().clearLog()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    ['local creation', 'set_reminder', () => local(SET_PHRASE)],
    ['model creation', 'set_reminder', async () => (await scheduleFromModel(MODEL_ARGS, NOW)).text],
    ['listing', 'list_reminders', () => local('list my reminders')],
    ['cancel lookup', 'cancel_reminder', () => local('cancel the reminder about sealed')],
    ['batch cancellation', 'cancel_reminder', () => local('cancel all reminders')],
  ] as const)('denying %s never touches reminder IPC', async (_path, action, run) => {
    const confirm = vi.fn(() => false)
    setActionConfirmer(confirm)

    expect(await run()).toBe(CANCELLED)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(bridge.reminderAdd).not.toHaveBeenCalled()
    expect(bridge.reminderList).not.toHaveBeenCalled()
    expect(bridge.reminderCancel).not.toHaveBeenCalled()
    expect(entries()).toMatchObject([{ action, target: 'Reminders', status: 'rejected', reason: 'user-cancelled' }])
    expect(persisted()).not.toMatch(/sealed|20 minutes/i)
  })

  it('shares one creation gate and redacted success audit between local and model paths', async () => {
    const confirm = vi.fn((_request: ActionConfirmationRequest) => true)
    setActionConfirmer(confirm)

    expect(await local(SET_PHRASE)).toBe(`Okay — I'll remind you to ${TASK} in 20 minutes.`)
    expect(await scheduleFromModel(MODEL_ARGS, NOW, 'remote')).toEqual({
      ok: true, text: `Okay — I'll remind you in 20 minutes: ${TASK}.`,
    })
    expect(confirm.mock.calls.map(([request]) => request)).toMatchObject([
      { action: 'set_reminder', target: TASK, summary: 'Set a reminder in 20 minutes.', source: 'voice' },
      { action: 'set_reminder', target: TASK, summary: 'Set a reminder in 20 minutes.', source: 'remote' },
    ])
    expect(bridge.reminderAdd.mock.calls).toEqual(Array.from({ length: 2 }, () => [{
      kind: 'reminder', text: TASK, dueAt: NOW + DURATION, durationMs: DURATION,
    }]))
    expect(entries()).toMatchObject([
      { action: 'set_reminder', target: 'Reminders', source: 'remote', status: 'executed' },
      { action: 'set_reminder', target: 'Reminders', source: 'voice', status: 'executed' },
    ])
    expect(persisted()).not.toMatch(/sealed|20 minutes/i)
  })

  it('allows a cancel lookup but does not cancel when the exact match is denied', async () => {
    const confirm = vi.fn((_request: ActionConfirmationRequest) => false).mockReturnValueOnce(true)
    setActionConfirmer(confirm)

    expect(await local('cancel the reminder about sealed')).toBe(CANCELLED)
    expect(confirm.mock.calls.map(([request]) => request)).toMatchObject([
      { action: 'cancel_reminder', summary: 'Look up pending reminders to find a match for cancellation.' },
      { action: 'cancel_reminder', summary: 'Cancel this pending reminder.', target: expect.stringMatching(/sealed appointment.*at/i) },
    ])
    expect(bridge.reminderList).toHaveBeenCalledTimes(1)
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(bridge.reminderList.mock.invocationCallOrder[0])
    expect(confirm.mock.invocationCallOrder[1]).toBeGreaterThan(bridge.reminderList.mock.invocationCallOrder[0])
    expect(bridge.reminderCancel).not.toHaveBeenCalled()
    expect(entries()).toMatchObject([{ action: 'cancel_reminder', target: 'Reminders', status: 'rejected', reason: 'user-cancelled' }])
    expect(persisted()).not.toMatch(/sealed|private-reminder-id/i)
  })

  it('shows the batch scope before lookup and only cancels reminders in that scope', async () => {
    bridge.reminderList.mockResolvedValue([
      REMINDER,
      { ...REMINDER, id: 'private-second-id', text: 'second private task' },
      { ...REMINDER, id: 'keep-timer', kind: 'timer' },
    ])
    const confirm = vi.fn((_request: ActionConfirmationRequest) => true)
    setActionConfirmer(confirm)

    expect(await local('cancel all reminders')).toBe('Okay — cancelled all 2 reminders.')
    expect(confirm.mock.calls.map(([request]) => request)).toMatchObject([
      { action: 'cancel_reminder', summary: 'Cancel all pending reminders.' },
    ])
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(bridge.reminderList.mock.invocationCallOrder[0])
    expect(bridge.reminderCancel.mock.calls).toEqual([[REMINDER.id], ['private-second-id']])
    expect(entries()).toMatchObject([{ action: 'cancel_reminder', target: 'Reminders', status: 'executed' }])
    expect(persisted()).not.toMatch(/sealed|private-second-id|second private task/i)
  })

  it.each([
    ['a reminder is no longer pending', () => bridge.reminderCancel.mockResolvedValueOnce(false)],
    ['the lookup succeeds but cancellation IPC fails', () => bridge.reminderCancel.mockRejectedValueOnce(new Error('private error'))],
  ])('reports a partial batch honestly when %s', async (_case, failSecond) => {
    bridge.reminderList.mockResolvedValue([REMINDER, { ...REMINDER, id: 'private-second-id' }])
    bridge.reminderCancel.mockResolvedValueOnce(true)
    failSecond()
    setActionConfirmer(() => true)

    expect(await local('cancel all reminders')).toBe("I cancelled 1 of 2. I couldn't confirm the rest.")
    expect(bridge.reminderCancel.mock.calls).toEqual([[REMINDER.id], ['private-second-id']])
    expect(entries()).toMatchObject([{
      action: 'cancel_reminder', status: 'failed', outcome: 'Cancelled 1 of 2 pending items; 1 not confirmed.',
    }])
    expect(persisted()).not.toMatch(/sealed|private-second-id|private error/i)
  })

  it('returns list and cancellation details without a prompt when confirmation is off, but does not persist those details', async () => {
    useSettingsStore.setState({ confirmActions: false })
    const confirm = vi.fn(() => false)
    setActionConfirmer(confirm)

    expect(await local('list my reminders')).toMatch(/You have one reminder: Sealed appointment at /)
    expect(await local('cancel the reminder about sealed')).toBe(`Okay — cancelled your “${TASK}” reminder.`)
    expect(confirm).not.toHaveBeenCalled()
    expect(bridge.reminderCancel.mock.calls).toEqual([[REMINDER.id]])
    expect(entries()).toMatchObject([
      { action: 'cancel_reminder', target: 'Reminders', status: 'executed' },
      { action: 'list_reminders', target: 'Reminders', status: 'executed' },
    ])
    expect(persisted()).not.toMatch(/sealed|private-reminder-id|1:20/i)
  })

  it('does not prompt when either parser cannot provide a usable time', async () => {
    const confirm = vi.fn(() => true)
    setActionConfirmer(confirm)

    expect(await local(`remind me to ${TASK}`)).toMatch(/didn't catch when/)
    expect(await scheduleFromModel({ task: TASK, when: 'sometime soon' }, NOW)).toMatchObject({
      ok: false, text: expect.stringMatching(/didn't catch when/),
    })
    expect(confirm).not.toHaveBeenCalled()
    expect(bridge.reminderAdd).not.toHaveBeenCalled()
    expect(persisted()).not.toMatch(/sealed|sometime soon/i)
  })

  it('starts a relative timer after approval rather than using up its duration in the prompt', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    setActionConfirmer(() => {
      vi.setSystemTime(NOW + 10_000)
      return true
    })

    expect(await scheduleFromModel({ kind: 'timer', when: 'in 5 seconds' })).toEqual({
      ok: true, text: 'Timer set for 5 seconds.',
    })
    expect(bridge.reminderAdd.mock.calls).toEqual([[{
      kind: 'timer', text: '', dueAt: NOW + 15_000, durationMs: 5000,
    }]])
  })
})
