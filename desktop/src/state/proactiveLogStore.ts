import { create } from 'zustand'
import { PROACTIVE_LOG_LIMIT, validatedLog, type ProactiveLogEntry } from '../../../shared/proactiveTypes'

export { PROACTIVE_LOG_LIMIT } from '../../../shared/proactiveTypes'
export type { ProactiveLogEntry } from '../../../shared/proactiveTypes'

const STORAGE_KEY = 'senti:proactiveLog'

interface ProactiveLogState {
  entries: ProactiveLogEntry[]
  refresh: () => void
  record: (text: string, reason: string, memoryId?: string) => void
  dismiss: (id: string) => void
  forgetLoggedMemories: (ids: string[]) => void
  undo: (id: string) => Promise<boolean>
}

function readEntries(): ProactiveLogEntry[] {
  const bridge = globalThis.window?.senti
  const readLegacy = () => validatedLog(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]'))
  if (!bridge?.readProactiveData) return readLegacy()

  const { entries } = bridge.readProactiveData()
  let result: ProactiveLogEntry[]
  if (entries === null) {
    result = readLegacy()
    if (!bridge.saveProactiveLog(result)) throw new Error('Unable to migrate proactive history')
  } else {
    if (!Array.isArray(entries)) throw new Error('Invalid desktop proactive history')
    result = validatedLog(entries)
  }
  // Once native storage owns the history, don't leave another readable copy.
  try { localStorage.removeItem(STORAGE_KEY) } catch {}
  return result
}

function loadStoredEntries(): ProactiveLogEntry[] {
  try { return readEntries() } catch { return [] }
}

export const useProactiveLogStore = create<ProactiveLogState>((set, get) => {
  function updateEntries(change: (rows: ProactiveLogEntry[]) => ProactiveLogEntry[]): boolean {
    try {
      const bridge = globalThis.window?.senti
      // Start from the authoritative list: another renderer may have forgotten a fact.
      const native = typeof bridge?.readProactiveData === 'function'
      const entries = change(native ? readEntries() : get().entries)
      if (native) {
        if (!bridge.saveProactiveLog(entries)) return false
      } else {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(entries)) } catch {}
      }
      set({ entries })
      return true
    } catch {
      // Never fall back to an old origin's history or overwrite an unreadable list.
      return false
    }
  }

  return {
    entries: loadStoredEntries(),
    refresh: () => { set({ entries: loadStoredEntries() }) },

    record: (text, reason, memoryId) => {
      if (typeof text !== 'string' || typeof reason !== 'string') return
      const entry: ProactiveLogEntry = {
        id: crypto.randomUUID(), at: Date.now(), text, reason,
        ...(typeof memoryId === 'string' && memoryId.trim() ? { memoryId } : {}),
      }
      updateEntries(rows => [entry, ...rows].slice(0, PROACTIVE_LOG_LIMIT))
    },

    dismiss: id => { updateEntries(rows => rows.filter(row => row.id !== id)) },

    forgetLoggedMemories: ids => {
      const forgotten = new Set(ids)
      if (forgotten.size) updateEntries(rows => rows.filter(row => !row.memoryId || !forgotten.has(row.memoryId)))
    },

    undo: async id => {
      const memoryId = get().entries.find(entry => entry.id === id)?.memoryId
      if (!memoryId) return false
      try {
        const remaining = await window.senti?.memoryForget?.(memoryId)
        if (!Array.isArray(remaining) || !remaining.every(m => typeof m?.id === 'string' && m.id !== memoryId)) return false
        return updateEntries(rows => rows.filter(row => row.id !== id))
      } catch {
        return false
      }
    },
  }
})
