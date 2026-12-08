export interface QuietHours {
  enabled: boolean
  start: string
  end: string
}

export interface ProactivePolicy {
  enabled: boolean
  quietHours: QuietHours
}

export interface ProactiveLogEntry {
  id: string
  at: number
  text: string
  reason: string
  memoryId?: string
}

export const DEFAULT_QUIET_HOURS: QuietHours = { enabled: false, start: '22:00', end: '07:00' }
export const PROACTIVE_LOG_LIMIT = 25

export const isWallTime = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)

/** Local wall time, inclusive of start and exclusive of end; equal bounds cover the whole day. */
export function isQuietHours(q: QuietHours, now = new Date()): boolean {
  if (!q.enabled || !isWallTime(q.start) || !isWallTime(q.end)) return false
  if (q.start === q.end) return true
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  return q.start < q.end ? time >= q.start && time < q.end : time >= q.start || time < q.end
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isProactivePolicy(value: unknown): value is ProactivePolicy {
  if (!isRecord(value) || typeof value.enabled !== 'boolean') return false
  const q = value.quietHours
  return isRecord(q) && typeof q.enabled === 'boolean' && isWallTime(q.start) && isWallTime(q.end)
}

export function validatedLog(value: unknown): ProactiveLogEntry[] {
  try {
    if (!Array.isArray(value)) return []
    const entries: ProactiveLogEntry[] = []
    const seen = new Set<string>()
    for (const row of value) {
      if (!isRecord(row)) continue
      const { id, at, text, reason, memoryId } = row
      if (typeof id !== 'string' || !id.trim() || seen.has(id) ||
          typeof at !== 'number' || !Number.isFinite(at) || typeof text !== 'string' || typeof reason !== 'string' ||
          (memoryId !== undefined && (typeof memoryId !== 'string' || !memoryId.trim()))) continue
      // Rebuild from display fields only; never carry through raw window metadata.
      entries.push({ id, at, text, reason, ...(memoryId ? { memoryId } : {}) })
      seen.add(id)
    }
    return entries.sort((a, b) => b.at - a.at).slice(0, PROACTIVE_LOG_LIMIT)
  } catch {
    return []
  }
}
