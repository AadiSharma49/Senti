import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemindersList, dueLine } from '../src/components/common/RemindersSection'
import { useReminderStore } from '../src/state/reminderStore'
import { describeMoment, type Reminder } from '../../shared/reminderTypes'

const MINUTE = 60_000
const NOW = new Date(2026, 11, 9, 13, 0, 0).getTime()

const reminders: Reminder[] = [
  { id: 't-1', kind: 'timer', text: '', dueAt: NOW + 6 * MINUTE, createdAt: NOW - 4 * MINUTE, durationMs: 10 * MINUTE },
  { id: 'r-1', kind: 'reminder', text: 'take a break', dueAt: NOW + 19 * MINUTE + 20_000, createdAt: NOW },
  { id: 'r-2', kind: 'reminder', text: 'call Xavier', dueAt: NOW + 2 * 60 * MINUTE, createdAt: NOW },
  { id: 'a-1', kind: 'alarm', text: '', dueAt: NOW + 18 * 60 * MINUTE, createdAt: NOW },
]

const render = (props: Partial<React.ComponentProps<typeof RemindersList>> = {}) =>
  renderToStaticMarkup(<RemindersList reminders={reminders} now={NOW} onCancel={() => {}} {...props} />)

/** The text of every element carrying a data-testid, in document order. */
const textsOf = (html: string, testId: string) =>
  [...html.matchAll(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`, 'g'))].map((m) => m[1])

describe('Settings — Reminders & timers', () => {
  it('lists every pending reminder and timer with what it is and when it is due', () => {
    const html = render()
    expect(html).toContain('Reminders &amp; timers')
    expect(textsOf(html, 'reminder-text')).toEqual(['10 minute timer', 'Take a break', 'Call Xavier', 'Alarm'])
    expect(textsOf(html, 'reminder-due')).toEqual([
      `Timer · in 6 minutes · ${describeMoment(reminders[0].dueAt, NOW)}`,
      `Reminder · in 19 minutes · ${describeMoment(reminders[1].dueAt, NOW)}`,
      `Reminder · in 2 hours · ${describeMoment(reminders[2].dueAt, NOW)}`,
      `Alarm · in 18 hours · ${describeMoment(reminders[3].dueAt, NOW)}`,
    ])
    expect(html).not.toContain('data-testid="reminders-empty"')
  })

  it('gives each one its own Cancel, labelled with what it cancels', () => {
    const html = render()
    expect(html.match(/data-testid="reminder-cancel"/g)).toHaveLength(4)
    expect(html).toContain('aria-label="Cancel timer: 10 minute timer"')
    expect(html).toContain('aria-label="Cancel reminder: Call Xavier"')
    for (const { id } of reminders) expect(html).toContain(`data-reminder-id="${id}"`)
  })

  it('counts a running timer down to the second in its last minute', () => {
    expect(dueLine(reminders[0], NOW + 5 * MINUTE + 15_000)).toMatch(/^in 45 seconds · at /)
    expect(dueLine(reminders[0], reminders[0].dueAt)).toMatch(/^due now · at /)
  })

  it('disables only the Cancel that is in flight', () => {
    const html = render({ cancelling: new Set(['r-1']) })
    expect(html.match(/<button[^>]*disabled=""[^>]*>/g)).toHaveLength(1)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Cancel reminder: Take a break"/)
  })

  it('says how to set one when nothing is pending', () => {
    const html = render({ reminders: [] })
    expect(html).toContain('data-testid="reminders-empty"')
    expect(html).toContain('Nothing pending.')
    expect(html).toContain('remind me to take a break in 20 minutes')
    expect(html).not.toContain('data-testid="reminder-item"')
    expect(html).not.toContain('data-testid="reminder-cancel"')
  })

  it('shows a failed cancel instead of swallowing it', () => {
    const html = render({ error: "Couldn't cancel that one. Try again." })
    expect(html).toMatch(/role="alert"[^>]*>Couldn&#x27;t cancel that one\. Try again\.</)
    expect(render()).not.toContain('role="alert"')
  })

  it('is part of the Settings panel', () => {
    const panel = readFileSync(join(__dirname, '..', 'src', 'components', 'common', 'SettingsPanel.tsx'), 'utf8')
    expect(panel).toContain("import RemindersSection from './RemindersSection'")
    expect(panel).toContain('<RemindersSection />')
  })
})

describe('reminderStore — a mirror of what the main process holds', () => {
  let pending: Reminder[]
  let changed: ((list: Reminder[]) => void) | null
  const reminderCancel = vi.fn()
  const unsubscribe = vi.fn()

  beforeEach(() => {
    pending = [...reminders]
    changed = null
    vi.clearAllMocks()
    // Main's own behaviour: cancelling removes it, and only something still pending can be cancelled.
    reminderCancel.mockImplementation(async (id: string) => {
      const before = pending.length
      pending = pending.filter((r) => r.id !== id)
      return pending.length < before
    })
    vi.stubGlobal('window', {
      senti: {
        reminderList: vi.fn(async () => [...pending]),
        reminderCancel,
        onRemindersChanged: (listener: (list: Reminder[]) => void) => {
          changed = listener
          return unsubscribe
        },
      },
    })
    useReminderStore.setState({ pending: [], loaded: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useReminderStore.setState({ pending: [], loaded: false })
  })

  const ids = () => useReminderStore.getState().pending.map((r) => r.id)

  it('loads what is pending, soonest first, and follows every change main announces', async () => {
    pending = [reminders[2], reminders[0], reminders[3], reminders[1]]
    const stop = useReminderStore.getState().init()
    await vi.waitFor(() => expect(useReminderStore.getState().loaded).toBe(true))
    expect(ids()).toEqual(['t-1', 'r-1', 'r-2', 'a-1'])

    // One fired, or was cancelled from the tray, or was added by voice.
    changed!([reminders[3], reminders[1]])
    expect(ids()).toEqual(['r-1', 'a-1'])

    stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('cancels one by id through main, and drops it from the list', async () => {
    await useReminderStore.getState().refresh()
    expect(await useReminderStore.getState().cancel('r-2')).toBe(true)
    expect(reminderCancel).toHaveBeenCalledWith('r-2')
    expect(ids()).toEqual(['t-1', 'r-1', 'a-1'])
  })

  it('reports one that has already fired as not cancelled, and shows the list as it really is', async () => {
    await useReminderStore.getState().refresh()
    pending = pending.filter((r) => r.id !== 't-1') // the timer went off in the meantime
    expect(await useReminderStore.getState().cancel('t-1')).toBe(false)
    expect(ids()).toEqual(['r-1', 'r-2', 'a-1'])
  })

  it('reports a failed cancel as failed and keeps the reminder listed', async () => {
    await useReminderStore.getState().refresh()
    reminderCancel.mockRejectedValueOnce(new Error('ipc closed'))
    expect(await useReminderStore.getState().cancel('r-1')).toBe(false)
    expect(ids()).toContain('r-1')
  })

  it('is simply empty where there is no desktop bridge', async () => {
    vi.stubGlobal('window', {})
    const stop = useReminderStore.getState().init()
    await useReminderStore.getState().refresh()
    expect(useReminderStore.getState()).toMatchObject({ pending: [], loaded: false })
    expect(await useReminderStore.getState().cancel('r-1')).toBe(false)
    stop()
  })
})
