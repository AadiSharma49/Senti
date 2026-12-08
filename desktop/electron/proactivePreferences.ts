import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  DEFAULT_QUIET_HOURS, isProactivePolicy, isQuietHours, validatedLog,
  type ProactiveLogEntry, type ProactivePolicy,
} from '../../shared/proactiveTypes'

type Data = { policy: ProactivePolicy | null; entries: ProactiveLogEntry[] | null }
const disabled: ProactivePolicy = { enabled: false, quietHours: DEFAULT_QUIET_HOURS }

function cleanPolicy(value: unknown): ProactivePolicy | null {
  if (!isProactivePolicy(value)) return null
  const { enabled, start, end } = value.quietHours
  return { enabled: value.enabled, quietHours: { enabled, start, end } }
}

/** Synchronous read/modify/replace in the single main process. Neither field depends on renderer origin. */
export function proactivePreferences(filePath: () => string) {
  // If an edit could not be persisted, don't let an older opt-in authorize queued work.
  let policyWriteFailed = false
  const markerPath = () => filePath() + '.policy-blocked'

  function policyBlocked(): boolean {
    if (policyWriteFailed) return true
    try { lstatSync(markerPath()); return true }
    catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOENT' }
  }

  function load(): Data {
    let raw: string
    try { raw = readFileSync(filePath(), 'utf8') }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { policy: null, entries: null }
      throw err
    }
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid proactive preferences')
    // Only explicit null (or a missing file) invites migration from renderer storage.
    return {
      policy: data.policy === null ? null : cleanPolicy(data.policy) ?? disabled,
      entries: data.entries === null ? null : validatedLog(data.entries),
    }
  }

  function read(): Data & { policySaveFailed?: true } {
    let data: Data
    try { data = load() } catch { data = { policy: disabled, entries: [] } }
    return policyBlocked() ? { ...data, policy: disabled, policySaveFailed: true } : data
  }

  function save(patch: Partial<Data>): boolean {
    try {
      const data = { ...load(), ...patch } // Do not overwrite an unreadable file with fallback data.
      const file = filePath()
      const tmp = file + '.tmp'
      mkdirSync(dirname(file), { recursive: true })
      try {
        writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
        renameSync(tmp, file)
      } catch (err) {
        try { unlinkSync(tmp) } catch { /* no temporary file */ }
        throw err
      }
      return true
    } catch { return false }
  }

  return {
    read,
    savePolicy(value: unknown): boolean {
      const policy = cleanPolicy(value)
      if (!policy) return false
      policyWriteFailed = true
      try {
        // Block the previous policy *before* trying the atomic replace. A failed
        // or interrupted write then needs no second disk write to stay off on restart.
        const marker = markerPath()
        mkdirSync(dirname(marker), { recursive: true })
        try { writeFileSync(marker, '', { mode: 0o600, flag: 'wx' }) }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
        if (!save({ policy })) return false
        unlinkSync(marker)
        policyWriteFailed = false
        return true
      } catch { return false } // Storage may not even admit the marker; keep the session latch.
    },
    saveLog(value: unknown): boolean {
      if (!Array.isArray(value)) return false
      const entries = validatedLog(value)
      return entries.length === value.length && save({ entries })
    },
    allowsProactiveAction(): boolean {
      const { policy } = read()
      return policy?.enabled === true && !isQuietHours(policy.quietHours)
    },
  }
}
