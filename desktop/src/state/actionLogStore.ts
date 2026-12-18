import { create } from 'zustand'

/**
 * Recent renderer-handled desktop action attempts on this PC.
 *
 * Records executed, failed, and rejected requests across the action dispatcher
 * and other participating services. Native/background activity may use separate
 * history or have no entry here; this is not a complete system event ledger.
 */

export const ACTION_LOG_LIMIT = 25
const STORAGE_KEY = 'senti:actionLog'

export type ActionAttemptStatus = 'executed' | 'rejected' | 'failed'
export type DesktopActionSource = 'voice' | 'remote' | 'local' | 'macro' | 'quick'

export type ActionRejectionReason =
  | 'not-allowlisted'
  | 'permission-denied'
  | 'user-cancelled'
  | 'path-traversal'
  | 'denied-root'
  | 'blocked-type'
  | 'blocked-target'
  | 'remote-restricted'
  | 'invalid-args'

export interface DesktopActionLogEntry {
  id: string
  ts: number
  action: string
  label: string
  target: string
  source: DesktopActionSource
  status: ActionAttemptStatus
  reason?: ActionRejectionReason
  outcome: string
}

export interface RecordActionAttemptInput {
  action: string
  label: string
  target?: string
  source: DesktopActionSource
  status: ActionAttemptStatus
  reason?: ActionRejectionReason
  outcome: string
  ts?: number
}

interface ActionLogState {
  entries: DesktopActionLogEntry[]
  recordAttempt: (input: RecordActionAttemptInput) => DesktopActionLogEntry
  clearLog: () => void
}

function loadStoredEntries(): DesktopActionLogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (e): e is DesktopActionLogEntry =>
          !!e &&
          typeof e.id === 'string' &&
          typeof e.ts === 'number' &&
          typeof e.action === 'string' &&
          typeof e.label === 'string' &&
          typeof e.outcome === 'string' &&
          (e.status === 'executed' || e.status === 'rejected' || e.status === 'failed')
      )
      .slice(0, ACTION_LOG_LIMIT)
  } catch {
    return []
  }
}

function persistEntries(entries: DesktopActionLogEntry[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, ACTION_LOG_LIMIT)))
  } catch {
    // localStorage unavailable (e.g. headless unit test) — keep in memory
  }
}

let seq = 0

export const useActionLogStore = create<ActionLogState>((set, get) => ({
  entries: loadStoredEntries(),

  recordAttempt: (input) => {
    const ts = typeof input.ts === 'number' ? input.ts : Date.now()
    seq = (seq + 1) % 1_000_000
    const entry: DesktopActionLogEntry = {
      id: `${ts.toString(36)}-${seq.toString(36)}`,
      ts,
      action: String(input.action || '(unknown)').slice(0, 80),
      label: String(input.label || 'Desktop action').slice(0, 80),
      target: String(input.target ?? '').trim().slice(0, 160),
      // Every source is named, or it is not recorded as one: an action the
      // palette ran must never read in this log as if it were asked for by voice.
      source: input.source === 'remote' || input.source === 'local' || input.source === 'macro' || input.source === 'quick' ? input.source : 'voice',
      status: input.status,
      ...(input.reason ? { reason: input.reason } : {}),
      outcome: String(input.outcome || '').slice(0, 240),
    }

    const next = [entry, ...get().entries].slice(0, ACTION_LOG_LIMIT)
    persistEntries(next)
    set({ entries: next })
    return entry
  },

  clearLog: () => {
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      // ignore
    }
    set({ entries: [] })
  },
}))

export function recordActionAttempt(input: RecordActionAttemptInput): DesktopActionLogEntry {
  return useActionLogStore.getState().recordAttempt(input)
}
