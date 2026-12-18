import { create } from 'zustand'
import { DEFAULT_QUIET_HOURS, isProactivePolicy, isQuietHours, isWallTime, type ProactivePolicy, type QuietHours } from '../../../shared/proactiveTypes'
import { describeFocus, NO_FOCUS, validFocusState, type FocusState } from '../../../shared/focusTypes'

export { isQuietHours } from '../../../shared/proactiveTypes'
export { describeFocus } from '../../../shared/focusTypes'
export type { QuietHours } from '../../../shared/proactiveTypes'
export type { FocusReason, FocusState } from '../../../shared/focusTypes'

export const DEFAULT_DAILY_BRIEFING_TIME = '09:00'

export interface DailyBriefingSettings {
  /** Off by default until explicitly turned on in Settings. */
  enabled: boolean
  /** Local wall time (`HH:MM`) when the daily briefing may run. */
  time: string
  /** Local calendar date (`YYYY-MM-DD`) explicitly skipped by the user, if any. */
  skippedDate: string | null
  /** Local calendar date (`YYYY-MM-DD`) already evaluated (delivered or silently skipped). */
  lastRunDate: string | null
  /** Local calendar date (`YYYY-MM-DD`) on which a briefing was actually delivered. */
  lastDeliveredDate: string | null
}

export const DEFAULT_DAILY_BRIEFING: DailyBriefingSettings = {
  enabled: false,
  time: DEFAULT_DAILY_BRIEFING_TIME,
  skippedDate: null,
  lastRunDate: null,
  lastDeliveredDate: null,
}

export function localDateKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

export function localWallTime(now = new Date()): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

/**
 * The proactive policy as every renderer service applies it: opted in, outside
 * quiet hours, and not in focus mode. Focus mode layers on top of the schedule
 * rather than replacing it — either one is enough to hold every automatic action.
 */
export function proactivePolicyAllows(
  { permissions, quietHours, focusMode }: Pick<SettingsState, 'permissions' | 'quietHours' | 'focusMode'>,
  now = new Date(),
): boolean {
  return permissions.proactive && !isQuietHours(quietHours, now) && focusMode.reason === null
}

/** Every reason proactive assistance is being held right now, in the order Settings lists them. */
export type ProactivePauseKind = 'off' | 'quiet' | 'focus'

export interface ProactivePauseReason {
  kind: ProactivePauseKind
  /** One or two words: "Switched off", "Quiet hours", "Focus mode". */
  label: string
  /** The rest of the sentence, specific to this moment. */
  detail: string
}

export const FOCUS_MODE_NOTICE =
  'Focus mode is detected automatically — a fullscreen app, a video call or a presentation in front. ' +
  'Proactive assistance resumes on its own as soon as it ends.'

/**
 * Why Sentinel is not acting on its own right now. Each condition is reported
 * separately, because more than one can hold at once and "paused" alone does
 * not tell you which to change: the switch, the schedule, or what is on screen.
 * An empty list means proactive assistance is live.
 */
export function proactivePauseReasons(
  { permissions, quietHours, focusMode }: Pick<SettingsState, 'permissions' | 'quietHours' | 'focusMode'>,
  now = new Date(),
): ProactivePauseReason[] {
  const reasons: ProactivePauseReason[] = []
  if (!permissions.proactive) {
    reasons.push({ kind: 'off', label: 'Switched off', detail: '“Let Sentinel talk to me first” is off.' })
  }
  if (isQuietHours(quietHours, now)) {
    reasons.push({
      kind: 'quiet',
      label: 'Quiet hours',
      detail: quietHours.start === quietHours.end
        ? 'Scheduled for the whole day.'
        : `Scheduled ${quietHours.start}–${quietHours.end}; resumes at ${quietHours.end} (local time).`,
    })
  }
  if (focusMode.reason !== null) {
    reasons.push({ kind: 'focus', label: 'Focus mode', detail: describeFocus(focusMode) })
  }
  return reasons
}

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
    remoteFiles: boolean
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
  /** Require interactive confirmation on the desktop before executing actions. */
  confirmActions: boolean
  /**
   * Keep a local, searchable history of conversations on this PC. Private
   * turns are never logged either way; this decides whether the rest is.
   */
  conversationHistory: boolean

  /**
   * Offer to send a crash report after it has been reviewed. Off by
   * default, and no report is ever sent without the review step even when
   * on. Reports are still kept locally when this is off.
   */
  crashReporting: boolean

  quietHours: QuietHours
  proactivePolicySaveFailed: boolean
  dailyBriefing: DailyBriefingSettings
  /**
   * Focus mode as the main process last reported it — a fullscreen app, a
   * call or a presentation in front. Never persisted and never set by hand:
   * it is observed, and it ends when the window does.
   */
  focusMode: FocusState
  setQuietHours: (patch: Partial<QuietHours>) => void
  setDailyBriefing: (patch: Partial<DailyBriefingSettings>) => void
  skipDailyBriefingToday: (now?: Date) => void
  resumeDailyBriefingToday: () => void
  recordDailyBriefingRun: (dateKey: string, delivered: boolean) => void
  setFocusMode: (state: FocusState) => void
  setPermissions: (p: Partial<SettingsState['permissions']>) => void
  setShowWork: (on: boolean) => void
  setConfirmActions: (on: boolean) => void
  setConversationHistory: (on: boolean) => void
  setCrashReporting: (on: boolean) => void
  /** Re-read the policy main owns, after main changed it (a restore). */
  refreshFromMain: () => void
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

export const QUIET_HOURS_KEY = 'senti:quietHours'
export const POLICY_KEY = 'senti:proactivePolicy'
export const DAILY_BRIEFING_KEY = 'senti:dailyBriefing'
export const SHOW_WORK_KEY = 'senti:showWork'
export const CONFIRM_ACTIONS_KEY = 'senti:confirmActions'
export const CONVERSATION_HISTORY_KEY = 'senti:conversationHistory'
/**
 * Whether the Send button appears on crash reports at all. Off by default;
 * the local list of reports is kept either way. Only an explicit `true`
 * ever counts — anything else (missing, damaged, a legacy value) is off.
 */
export const CRASH_REPORTING_KEY = 'senti:crashReporting'
const CLOSED_POLICY: ProactivePolicy = { enabled: false, quietHours: DEFAULT_QUIET_HOURS }

const isDateKey = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)

function sanitizeDailyBriefing(raw: unknown, fallbackTime = DEFAULT_DAILY_BRIEFING_TIME): DailyBriefingSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_DAILY_BRIEFING, time: fallbackTime }
  }
  const obj = raw as Record<string, unknown>
  return {
    enabled: obj.enabled === true,
    time: isWallTime(obj.time) ? obj.time : fallbackTime,
    skippedDate: isDateKey(obj.skippedDate) ? obj.skippedDate : null,
    lastRunDate: isDateKey(obj.lastRunDate) ? obj.lastRunDate : null,
    lastDeliveredDate: isDateKey(obj.lastDeliveredDate) ? obj.lastDeliveredDate : null,
  }
}

export function loadDailyBriefing(): DailyBriefingSettings {
  return sanitizeDailyBriefing(safe<unknown>(DAILY_BRIEFING_KEY, null))
}

const mergeQuietHours = (base: QuietHours, patch: Partial<QuietHours> | null): QuietHours => ({
  enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : base.enabled,
  start: isWallTime(patch?.start) ? patch.start : base.start,
  end: isWallTime(patch?.end) ? patch.end : base.end,
})

export const PERMISSIONS_KEY = 'senti:permissions'
/**
 * Tracks an explicit opt-in to clipboard sync after it was changed to
 * default-off. Older builds persisted the entire `permissions` object whenever
 * ANY toggle changed, so a stored `clipboardSync: true` without this marker
 * reflects the old default rather than a deliberate choice.
 */
export const CLIPBOARD_OPT_IN_KEY = 'senti:clipboardSyncOptIn'

export const DEFAULT_PERMISSIONS: SettingsState['permissions'] = {
  openApps: true,
  closeApps: false,
  cleanup: false,
  files: true,
  remoteFiles: false,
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
    // A legacy local-files grant (or a malformed saved value) is not remote consent.
    remoteFiles: stored?.remoteFiles === true,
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
  showWork: safe<boolean>(SHOW_WORK_KEY, true),
  confirmActions: safe<boolean>(CONFIRM_ACTIONS_KEY, false),
  conversationHistory: safe<boolean>(CONVERSATION_HISTORY_KEY, true),
  crashReporting: safe<boolean>(CRASH_REPORTING_KEY, false) === true,

  quietHours: initialPolicy.policy.quietHours,
  proactivePolicySaveFailed: initialPolicy.saveFailed,
  dailyBriefing: loadDailyBriefing(),
  focusMode: { ...NO_FOCUS },

  setQuietHours: (patch) => {
    const { policy, saveFailed } = updatePolicy(get(), undefined, patch)
    set({
      quietHours: policy.quietHours,
      permissions: { ...get().permissions, proactive: policy.enabled },
      proactivePolicySaveFailed: saveFailed,
    })
  },

  setDailyBriefing: (patch) => {
    const current = get().dailyBriefing
    const today = localDateKey()
    const timeChanged = isWallTime(patch.time) && patch.time !== current.time
    // If an earlier slot today skipped silently (nothing to report) and the user
    // moves the schedule, allow the new time to evaluate; never allow two deliveries.
    const reopenSlot =
      timeChanged &&
      !('lastRunDate' in patch) &&
      current.lastRunDate === today &&
      current.lastDeliveredDate !== today
    const next = sanitizeDailyBriefing(
      {
        ...current,
        ...patch,
        ...(reopenSlot ? { lastRunDate: null } : {}),
      },
      current.time,
    )
    persist(DAILY_BRIEFING_KEY, next)
    set({ dailyBriefing: next })
  },

  skipDailyBriefingToday: (now = new Date()) => {
    const next: DailyBriefingSettings = { ...get().dailyBriefing, skippedDate: localDateKey(now) }
    persist(DAILY_BRIEFING_KEY, next)
    set({ dailyBriefing: next })
  },

  resumeDailyBriefingToday: () => {
    const next: DailyBriefingSettings = { ...get().dailyBriefing, skippedDate: null }
    persist(DAILY_BRIEFING_KEY, next)
    set({ dailyBriefing: next })
  },

  recordDailyBriefingRun: (dateKey, delivered) => {
    if (!isDateKey(dateKey)) return
    const current = get().dailyBriefing
    const next: DailyBriefingSettings = {
      ...current,
      lastRunDate: dateKey,
      lastDeliveredDate: delivered ? dateKey : current.lastDeliveredDate,
    }
    persist(DAILY_BRIEFING_KEY, next)
    set({ dailyBriefing: next })
  },

  setShowWork: (on) => {
    persist(SHOW_WORK_KEY, on)
    set({ showWork: on })
  },

  setFocusMode: (state) => {
    const next = validFocusState(state)
    // Only a real change notifies subscribers, so services re-evaluate exactly when something happened.
    if (next.reason === get().focusMode.reason && next.app === get().focusMode.app) return
    set({ focusMode: next })
  },

  setConfirmActions: (on) => {
    persist(CONFIRM_ACTIONS_KEY, on)
    set({ confirmActions: on })
  },

  setConversationHistory: (on) => {
    persist(CONVERSATION_HISTORY_KEY, on)
    set({ conversationHistory: on })
  },

  setCrashReporting: (on) => {
    persist(CRASH_REPORTING_KEY, on === true)
    set({ crashReporting: on === true })
  },

  // The proactive switch and quiet hours live in main, so a restore (which
  // main applies) is followed by this — the store must not keep showing the
  // policy it had before.
  refreshFromMain: () => {
    const { policy, saveFailed } = loadPolicy()
    set({
      quietHours: policy.quietHours,
      proactivePolicySaveFailed: saveFailed,
      permissions: { ...get().permissions, proactive: policy.enabled },
    })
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
