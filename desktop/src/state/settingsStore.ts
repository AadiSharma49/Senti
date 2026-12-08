import { create } from 'zustand'
import { DEFAULT_QUIET_HOURS, isProactivePolicy, isWallTime, type ProactivePolicy, type QuietHours } from '../../../shared/proactiveTypes'

export { isQuietHours } from '../../../shared/proactiveTypes'
export type { QuietHours } from '../../../shared/proactiveTypes'

export interface SettingsState {
  setupCompleted: boolean

  /**
   * True once the user has been through the explicit permission flow — the
   * onboarding permissions step, or any toggle in the Control Center. OS-level
   * captures (microphone) stay gated until then, so a fresh install can never
   * trigger a permission prompt the user hasn't seen the explanation for.
   */
  permissionsReviewed: boolean

  permissions: {
    openApps: boolean
    closeApps: boolean
    cleanup: boolean
    files: boolean
    codeBridge: boolean
    seeScreen: boolean
    watchScreen: boolean
    screenShare: boolean
    clipboardSync: boolean
    remoteControl: boolean
    proactive: boolean
    systemControl: boolean
    alwaysListening: boolean
  }

  showWork: boolean
  /** Require interactive confirmation on the desktop before executing state-changing actions. */
  confirmActions: boolean

  quietHours: QuietHours
  proactivePolicySaveFailed: boolean
  setQuietHours: (patch: Partial<QuietHours>) => void
  setPermissions: (p: Partial<SettingsState['permissions']>) => void
  setShowWork: (on: boolean) => void
  setConfirmActions: (on: boolean) => void
  setSetupCompleted: (completed: boolean) => void
  markPermissionsReviewed: () => void
  resetConfiguration: () => void
}

const safe = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const persist = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

const loadSetupCompleted = (): boolean => {
  try {
    const fromMain = window.senti?.setupCompletedAtBoot
    if (typeof fromMain === 'boolean') return fromMain
  } catch {
    // not in Electron — fall through
  }
  return safe('senti:setupCompleted', false)
}

const QUIET_HOURS_KEY = 'senti:quietHours'
const POLICY_KEY = 'senti:proactivePolicy'
const CLOSED_POLICY: ProactivePolicy = { enabled: false, quietHours: DEFAULT_QUIET_HOURS }

const mergeQuietHours = (base: QuietHours, patch: Partial<QuietHours> | null): QuietHours => ({
  enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : base.enabled,
  start: isWallTime(patch?.start) ? patch.start : base.start,
  end: isWallTime(patch?.end) ? patch.end : base.end,
})

const PERMISSIONS_KEY = 'senti:permissions'
/**
 * Tracks an explicit opt-in to clipboard sync after it was changed to
 * default-off. Older builds persisted the entire `permissions` object whenever
 * ANY toggle changed, so a stored `clipboardSync: true` without this marker
 * reflects the old default rather than a deliberate choice.
 */
const CLIPBOARD_OPT_IN_KEY = 'senti:clipboardSyncOptIn'

export const DEFAULT_PERMISSIONS: SettingsState['permissions'] = {
  openApps: true,
  closeApps: false,
  cleanup: false,
  files: true,
  codeBridge: false,
  seeScreen: true,
  watchScreen: false,
  screenShare: true,
  clipboardSync: false,
  remoteControl: false,
  proactive: true,
  systemControl: true,
  alwaysListening: true,
}

function readLocalPolicy(): ProactivePolicy {
  const readObject = (key: string): Record<string, unknown> => {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${key}`)
    return value as Record<string, unknown>
  }
  const raw = localStorage.getItem(POLICY_KEY)
  const policy: unknown = raw !== null ? JSON.parse(raw) : {
    enabled: { proactive: DEFAULT_PERMISSIONS.proactive, ...readObject(PERMISSIONS_KEY) }.proactive,
    quietHours: { ...DEFAULT_QUIET_HOURS, ...readObject(QUIET_HOURS_KEY) },
  }
  if (!isProactivePolicy(policy)) throw new Error('Invalid local proactive policy')
  return policy
}

type PolicyResult = { policy: ProactivePolicy; saveFailed: boolean }
const failedPolicy: PolicyResult = { policy: CLOSED_POLICY, saveFailed: true }

function readPolicy(): PolicyResult {
  const bridge = globalThis.window?.senti
  if (!bridge?.readProactiveData) return { policy: readLocalPolicy(), saveFailed: false }
  const data = bridge.readProactiveData()
  if ('policySaveFailed' in data && data.policySaveFailed === true) return failedPolicy
  const { policy } = data
  if (isProactivePolicy(policy)) return { policy, saveFailed: false }
  // Only an explicit null means a first run. Never replace an unreadable policy.
  if (policy !== null) throw new Error('Invalid desktop proactive policy')
  const legacy = readLocalPolicy()
  return bridge.saveProactivePolicy(legacy) ? { policy: legacy, saveFailed: false } : failedPolicy
}

function loadPolicy(): PolicyResult {
  try { return readPolicy() } catch { return failedPolicy }
}

function updatePolicy(current: SettingsState, enabled?: boolean, quietPatch?: Partial<QuietHours>): PolicyResult {
  try {
    const bridge = globalThis.window?.senti
    // Preserve the other half of the latest desktop policy, even across renderers.
    const native = typeof bridge?.readProactiveData === 'function'
    const base = native ? readPolicy().policy : { enabled: current.permissions.proactive, quietHours: current.quietHours }
    const next = { enabled: enabled ?? base.enabled, quietHours: mergeQuietHours(base.quietHours, quietPatch ?? null) }
    if (native) {
      if (!bridge.saveProactivePolicy(next)) return failedPolicy
    } else {
      localStorage.setItem(POLICY_KEY, JSON.stringify(next))
    }
    return { policy: next, saveFailed: false }
  } catch {
    return failedPolicy
  }
}

export const loadPermissions = (policy = loadPolicy().policy): SettingsState['permissions'] => {
  const stored = safe<Partial<SettingsState['permissions']>>(PERMISSIONS_KEY, {})
  const merged: SettingsState['permissions'] = {
    ...DEFAULT_PERMISSIONS,
    ...stored,
    proactive: policy.enabled,
  }

  // Require explicit opt-in for clipboard sync so upgraded installs that only
  // inherited the old `true` default do not keep uploading copied text.
  let optedIn = false
  try {
    optedIn = localStorage.getItem(CLIPBOARD_OPT_IN_KEY) === '1'
  } catch {
    optedIn = false
  }
  if (merged.clipboardSync && !optedIn) {
    merged.clipboardSync = false
    if (stored.clipboardSync === true) {
      persist(PERMISSIONS_KEY, { ...stored, clipboardSync: false })
    }
  }

  return merged
}

const initialPolicy = loadPolicy()

export const useSettingsStore = create<SettingsState>((set, get) => ({
  permissions: loadPermissions(initialPolicy.policy),

  setupCompleted: loadSetupCompleted(),
  permissionsReviewed: safe<boolean>('senti:permissionsReviewed', false),
  showWork: safe<boolean>('senti:showWork', true),
  confirmActions: safe<boolean>('senti:confirmActions', false),

  quietHours: initialPolicy.policy.quietHours,
  proactivePolicySaveFailed: initialPolicy.saveFailed,

  setQuietHours: (patch) => {
    const { policy, saveFailed } = updatePolicy(get(), undefined, patch)
    set({
      quietHours: policy.quietHours,
      permissions: { ...get().permissions, proactive: policy.enabled },
      proactivePolicySaveFailed: saveFailed,
    })
  },

  setShowWork: (on) => {
    persist('senti:showWork', on)
    set({ showWork: on })
  },

  setConfirmActions: (on) => {
    persist('senti:confirmActions', on)
    set({ confirmActions: on })
  },

  setPermissions: (p) => {
    const { proactive, ...other } = p
    const result = typeof proactive === 'boolean' ? updatePolicy(get(), proactive) : null
    const next = { ...get().permissions, ...other, proactive: result?.policy.enabled ?? get().permissions.proactive }
    if ('clipboardSync' in p) {
      try {
        if (p.clipboardSync) localStorage.setItem(CLIPBOARD_OPT_IN_KEY, '1')
        else localStorage.removeItem(CLIPBOARD_OPT_IN_KEY)
      } catch {}
    }
    // Persist only the requested non-policy changes. An unrelated toggle must
    // never copy a stale master switch back into either persistence layer.
    if (Object.keys(other).length) {
      persist(PERMISSIONS_KEY, { ...safe(PERMISSIONS_KEY, {}), ...other })
    }
    set({
      permissions: next,
      ...(result ? { quietHours: result.policy.quietHours, proactivePolicySaveFailed: result.saveFailed } : {}),
    })
  },

  setSetupCompleted: (completed) => {
    persist('senti:setupCompleted', completed)
    try {
      void window.senti?.persistSetupCompleted?.(completed)
    } catch {}
    set({ setupCompleted: completed })
  },

  markPermissionsReviewed: () => {
    persist('senti:permissionsReviewed', true)
    set({ permissionsReviewed: true })
  },

  resetConfiguration: () => {
    try {
      localStorage.removeItem('senti:setupCompleted')
      localStorage.removeItem('senti:permissionsReviewed')
    } catch {
      // ignore storage errors
    }
    try {
      void window.senti?.persistSetupCompleted?.(false)
    } catch {}

    set({
      setupCompleted: false,
      permissionsReviewed: false,
    })
  },
}))
