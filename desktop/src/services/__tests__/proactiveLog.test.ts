import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const memoryForget = vi.fn()

async function loadStore() {
  vi.resetModules()
  return (await import('../../state/proactiveLogStore')).useProactiveLogStore
}

beforeEach(() => {
  const items = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  }
  memoryForget.mockReset()
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('window', { localStorage, senti: { memoryForget } })
  vi.stubGlobal('crypto', { randomUUID })
})

afterEach(() => vi.unstubAllGlobals())

describe('useProactiveLogStore', () => {
  it('keeps the latest 25 entries across a reload', async () => {
    const store = await loadStore()
    for (let i = 1; i <= 30; i++) {
      store.getState().record(`message ${i}`, `reason ${i}`, `memory-${i}`)
    }
    const entries = store.getState().entries
    expect(entries.map(entry => entry.text)).toEqual(
      Array.from({ length: 25 }, (_, i) => `message ${30 - i}`),
    )
    expect((await loadStore()).getState().entries).toEqual(entries)
  })

  it('dismisses only the selected row, even when the text matches', async () => {
    const store = await loadStore()
    store.getState().record('Same message', 'Same reason', 'memory-a')
    store.getState().record('Same message', 'Same reason', 'memory-b')
    const [keep, target] = store.getState().entries
    store.getState().dismiss(target.id)
    expect(store.getState().entries).toEqual([keep])
    expect(memoryForget).not.toHaveBeenCalled()
  })

  it('undo forgets the selected memory by its exact ID and removes only its row', async () => {
    const store = await loadStore()
    store.getState().record('Same message', 'Same reason', 'memory-10')
    store.getState().record('Same message', 'Same reason', 'memory-100')
    const [keep, target] = store.getState().entries
    memoryForget.mockResolvedValue([{ id: 'memory-100' }])

    expect(await store.getState().undo(target.id)).toBe(true)
    expect(memoryForget.mock.calls).toEqual([['memory-10']])
    expect(store.getState().entries).toEqual([keep])
  })

  it.each(['memory still present', 'IPC rejected'])('keeps the row when undo fails: %s', async failure => {
    const store = await loadStore()
    store.getState().record('Message', 'Reason', 'memory-10')
    const entries = [...store.getState().entries]
    if (failure === 'IPC rejected') memoryForget.mockRejectedValue(new Error('IPC unavailable'))
    else memoryForget.mockResolvedValue([{ id: 'memory-100' }, { id: 'memory-10' }])

    expect(await store.getState().undo(entries[0].id)).toBe(false)
    expect(memoryForget.mock.calls).toEqual([['memory-10']])
    expect(store.getState().entries).toEqual(entries)
    expect((await loadStore()).getState().entries).toEqual(entries)
  })
})
