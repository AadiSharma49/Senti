import { micCaptureAllowed, type ConsentState } from './permissionCatalog'

/**
 * onboarding — the first-run walkthrough's pure logic.
 *
 * Sentinel already had a setup wizard; this is the lightweight, resumable
 * version of it. Three rules are enforced here rather than in the UI, so they
 * can be tested without a browser:
 *
 *  1. Every step can be skipped, and skipping a step never grants anything.
 *  2. Progress is persisted on every move, so closing Sentinel mid-flow
 *     resumes on the same step instead of starting over.
 *  3. Nothing that touches the OS (microphone, screen, clipboard) may start
 *     before the user explicitly consents inside the step that owns it.
 *     `micProbeAllowed` is that gate for the microphone; the screen and
 *     clipboard are gated by the existing permission switches plus
 *     `setupCompleted`, which stays false for the whole run.
 */

export type OnboardingStepKey =
  | 'account'
  | 'permissions'
  | 'features'
  | 'voice'
  | 'microphone'
  | 'quiet-hours'
  | 'review'
  | 'finish'

export interface OnboardingStepInfo {
  key: OnboardingStepKey
  label: string
  title: string
}

/** Every step, in order. The microphone step is dropped when voice is off. */
export const ONBOARDING_STEPS: readonly OnboardingStepInfo[] = [
  { key: 'account', label: 'Account', title: 'Your Account' },
  { key: 'permissions', label: 'Permissions', title: 'What Sentinel may do' },
  { key: 'features', label: 'Features', title: 'Optional features' },
  { key: 'voice', label: 'Voice', title: 'Voice & language' },
  { key: 'microphone', label: 'Microphone', title: 'Your Microphone' },
  { key: 'quiet-hours', label: 'Quiet hours', title: 'Quiet hours & focus mode' },
  { key: 'review', label: 'Review', title: 'Review' },
  { key: 'finish', label: 'Finish', title: 'Complete' },
]

export const ONBOARDING_KEY = 'senti:onboarding'
export const ONBOARDING_VERSION = 1

export interface OnboardingProgress {
  version: number
  /** Where the user left off — the step to resume on. */
  step: OnboardingStepKey
  /** Steps the user explicitly consented to during this run. */
  consented: Partial<Record<OnboardingStepKey, true>>
  /** Steps the user skipped. Skipping never grants anything. */
  skipped: OnboardingStepKey[]
  completed: boolean
}

export const DEFAULT_ONBOARDING_PROGRESS: OnboardingProgress = {
  version: ONBOARDING_VERSION,
  step: 'account',
  consented: {},
  skipped: [],
  completed: false,
}

const STEP_KEYS: ReadonlySet<string> = new Set(ONBOARDING_STEPS.map((s) => s.key))

const isStepKey = (value: unknown): value is OnboardingStepKey =>
  typeof value === 'string' && STEP_KEYS.has(value)

function sanitizeProgress(raw: unknown): OnboardingProgress {
  const fallback = (): OnboardingProgress => ({
    ...DEFAULT_ONBOARDING_PROGRESS,
    consented: {},
    skipped: [],
  })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback()
  const obj = raw as Record<string, unknown>
  // A record from another version is not partially trusted: start clean.
  if (obj.version !== ONBOARDING_VERSION) return fallback()

  const consented: Partial<Record<OnboardingStepKey, true>> = {}
  if (obj.consented && typeof obj.consented === 'object' && !Array.isArray(obj.consented)) {
    for (const [key, value] of Object.entries(obj.consented as Record<string, unknown>)) {
      if (value === true && isStepKey(key)) consented[key] = true
    }
  }
  const skipped = Array.isArray(obj.skipped)
    ? [...new Set(obj.skipped.filter(isStepKey))]
    : []

  return {
    version: ONBOARDING_VERSION,
    step: isStepKey(obj.step) ? obj.step : 'account',
    consented,
    skipped,
    completed: obj.completed === true,
  }
}

export function loadOnboardingProgress(): OnboardingProgress {
  try {
    const raw = localStorage.getItem(ONBOARDING_KEY)
    if (!raw) return sanitizeProgress(null)
    return sanitizeProgress(JSON.parse(raw))
  } catch {
    return sanitizeProgress(null)
  }
}

export function saveOnboardingProgress(progress: OnboardingProgress): void {
  try {
    localStorage.setItem(ONBOARDING_KEY, JSON.stringify(progress))
  } catch {
    // Storage unavailable — the walkthrough still works for this session.
  }
}

export function clearOnboardingProgress(): void {
  try {
    localStorage.removeItem(ONBOARDING_KEY)
  } catch {
    // ignore
  }
}

/** The steps actually shown: the microphone step only exists while voice is on. */
export function onboardingStepOrder(voiceOn: boolean): OnboardingStepInfo[] {
  return ONBOARDING_STEPS.filter((step) => voiceOn || step.key !== 'microphone')
}

export function onboardingStepIndex(order: readonly OnboardingStepInfo[], key: OnboardingStepKey): number {
  const index = order.findIndex((step) => step.key === key)
  return index >= 0 ? index : 0
}

export function nextOnboardingStep(
  order: readonly OnboardingStepInfo[],
  key: OnboardingStepKey,
): OnboardingStepKey {
  const index = onboardingStepIndex(order, key)
  return order[Math.min(index + 1, order.length - 1)].key
}

export function previousOnboardingStep(
  order: readonly OnboardingStepInfo[],
  key: OnboardingStepKey,
): OnboardingStepKey {
  const index = onboardingStepIndex(order, key)
  return order[Math.max(index - 1, 0)].key
}

/**
 * May the microphone probe open a device? Only after the user explicitly
 * consented inside the microphone step, and only while the existing voice
 * permission gate (`micCaptureAllowed`) is satisfied. Both must hold: a stored
 * consent from an earlier run is not enough on its own, because "Redo
 * onboarding" clears it, and a granted permission is not enough on its own,
 * because the mic must not open before the step that explains it.
 */
export function micProbeAllowed(progress: OnboardingProgress, consent: ConsentState): boolean {
  return progress.consented.microphone === true && micCaptureAllowed(consent)
}
