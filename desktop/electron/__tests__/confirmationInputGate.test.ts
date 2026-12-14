import { describe, expect, it, vi } from 'vitest'
import { ConfirmationInputGate } from '../confirmationInputGate'

function deferred() {
  let resolve!: (safe: boolean) => void
  const promise = new Promise<boolean>((done) => { resolve = done })
  return { promise, resolve }
}

describe('confirmation input gate', () => {
  it('blocks immediately and acknowledges only after the injector drains', async () => {
    const drain = deferred()
    const gate = new ConfirmationInputGate(() => drain.promise)
    const ready = gate.acquire(1, 'prompt')
    expect(gate.blocked).toBe(true)
    expect(gate.isHeld(1, 'prompt')).toBe(false)

    drain.resolve(true)
    await expect(ready).resolves.toBe(true)
    expect(gate.isHeld(1, 'prompt')).toBe(true)
    gate.release(2, 'prompt')
    expect(gate.blocked).toBe(true)
    gate.release(1, 'prompt')
    expect(gate.blocked).toBe(false)
  })

  it('does not count a failed drain as ready or release the block early', async () => {
    const gate = new ConfirmationInputGate(vi.fn().mockResolvedValue(false))
    await expect(gate.acquire(1, 'prompt')).resolves.toBe(false)
    expect(gate.isHeld(1, 'prompt')).toBe(false)
    expect(gate.blocked).toBe(true)
    gate.releaseOwner(1)
    expect(gate.blocked).toBe(false)
  })

  it('does not let an old release or late drain acknowledge a successor', async () => {
    const older = deferred(), newer = deferred()
    const gate = new ConfirmationInputGate(vi.fn()
      .mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise))
    const first = gate.acquire(1, 'first')
    gate.releaseOwner(1)
    const second = gate.acquire(1, 'second')
    older.resolve(true)
    await expect(first).resolves.toBe(false)
    gate.release(1, 'first')
    expect(gate.blocked).toBe(true)
    expect(gate.isHeld(1, 'second')).toBe(false)
    newer.resolve(true)
    await expect(second).resolves.toBe(true)
    expect(gate.isHeld(1, 'second')).toBe(true)
  })
})
