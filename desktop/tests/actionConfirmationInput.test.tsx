import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import ActionConfirmationModal from '../src/components/assistant/ActionConfirmationModal'
import { holdConfirmationInput } from '../src/components/assistant/confirmationInputLease'

vi.mock('../src/state/actionConfirmStore', () => {
  const state = {
    pending: { id: 'example', source: 'remote', label: 'Example', summary: 'Confirm example.' },
    queueLength: 1,
    approveCurrent: vi.fn(),
    denyCurrent: vi.fn(),
  }
  return { useActionConfirmStore: (select: (value: typeof state) => unknown) => select(state) }
})

function deferred() {
  let resolve!: (safe: boolean) => void
  const promise = new Promise<boolean>((done) => { resolve = done })
  return { promise, resolve }
}

describe('action confirmation input lease', () => {
  it('renders Allow disabled before the native suspension is acknowledged', () => {
    const markup = renderToStaticMarkup(<ActionConfirmationModal />)
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*data-testid="action-confirm-allow"/)
    expect(markup).toMatch(/<button type="button" data-testid="action-confirm-deny"/)
  })

  it('requires both the drain acknowledgement and a currently held native lease', async () => {
    const drain = deferred()
    const bridge = {
      beginActionConfirmationInput: vi.fn(() => drain.promise),
      isActionConfirmationInputHeld: vi.fn().mockReturnValue(true),
      endActionConfirmationInput: vi.fn().mockResolvedValue(undefined),
    }
    const lease = holdConfirmationInput(bridge, 'current')
    expect(lease.canApprove()).toBe(false)
    expect(bridge.isActionConfirmationInputHeld).not.toHaveBeenCalled()

    drain.resolve(true)
    await expect(lease.ready).resolves.toBe(true)
    expect(lease.canApprove()).toBe(true)
    expect(bridge.isActionConfirmationInputHeld).toHaveBeenCalledWith('current')

    bridge.isActionConfirmationInputHeld.mockReturnValue(false)
    expect(lease.canApprove()).toBe(false)
  })

  it('releases the old lease immediately and ignores its late success', async () => {
    const older = deferred(), newer = deferred()
    const bridge = {
      beginActionConfirmationInput: vi.fn()
        .mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise),
      isActionConfirmationInputHeld: vi.fn().mockReturnValue(true),
      endActionConfirmationInput: vi.fn().mockResolvedValue(undefined),
    }
    const first = holdConfirmationInput(bridge, 'first')
    first.release()
    expect(bridge.endActionConfirmationInput).toHaveBeenCalledWith('first')

    const second = holdConfirmationInput(bridge, 'second')
    older.resolve(true)
    await expect(first.ready).resolves.toBe(false)
    expect(first.canApprove()).toBe(false)
    expect(second.canApprove()).toBe(false)
    newer.resolve(true)
    await expect(second.ready).resolves.toBe(true)
    expect(second.canApprove()).toBe(true)
    expect(bridge.endActionConfirmationInput).toHaveBeenCalledTimes(1)
  })

  it('fails closed when main refuses, rejects or the bridge is missing', async () => {
    const bridge = {
      beginActionConfirmationInput: vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Unavailable')),
      isActionConfirmationInputHeld: vi.fn().mockReturnValue(true),
      endActionConfirmationInput: vi.fn().mockResolvedValue(undefined),
    }
    for (const lease of [holdConfirmationInput(bridge, 'refused'), holdConfirmationInput(bridge, 'rejected'), holdConfirmationInput(undefined, 'missing')]) {
      await expect(lease.ready).resolves.toBe(false)
      expect(lease.canApprove()).toBe(false)
    }
  })
})
