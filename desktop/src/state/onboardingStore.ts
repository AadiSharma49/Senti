import { create } from 'zustand'
import { AudioCapture } from '../services/audioCapture'
import {
  DEFAULT_ONBOARDING_PROGRESS,
  clearOnboardingProgress,
  loadOnboardingProgress,
  saveOnboardingProgress,
  type OnboardingProgress,
  type OnboardingStepKey,
} from '../services/onboarding'
import { useSettingsStore } from './settingsStore'

/**
 * onboardingStore — where the first-run walkthrough is, and what the user
 * explicitly agreed to in it.
 *
 * Every move is persisted, so closing Sentinel mid-flow resumes on the same
 * step. Consent is recorded per step and never inferred: skipping a step
 * grants nothing, and `restart()` ("Redo onboarding" in the Control Center)
 * clears it again so each step has to be consented to afresh.
 */
export interface OnboardingState {
  progress: OnboardingProgress
  /** Move to a step (and remember it for the next launch). */
  goTo: (step: OnboardingStepKey) => void
  /** Record the user's explicit consent for the capability a step owns. */
  consent: (step: OnboardingStepKey) => void
  /** Record that a step was skipped. Skipping never grants anything. */
  skip: (step: OnboardingStepKey) => void
  /** Finish the walkthrough and let Sentinel start acting. */
  finish: () => void
  /** "Redo onboarding": suspend everything and walk through it again. */
  restart: () => void
}

/**
 * Leave the microphone shut: voice listening is off, and Sentinel will not
 * ask again on its own. The user can still turn it back on in the Control
 * Center, where the microphone choice is waiting for them.
 */
function silenceMicrophone(): void {
  const settings = useSettingsStore.getState()
  if (settings.permissions.alwaysListening) settings.setPermissions({ alwaysListening: false })
  AudioCapture.markMicPrompted()
}

export const useOnboardingStore = create<OnboardingState>((set, get) => {
  const commit = (progress: OnboardingProgress) => {
    saveOnboardingProgress(progress)
    set({ progress })
  }

  return {
    progress: loadOnboardingProgress(),

    goTo: (step) => commit({ ...get().progress, step }),

    consent: (step) => {
      // Consent given inside the microphone step IS the explicit permission
      // flow for the microphone, so the OS gate may open from here.
      if (step === 'microphone') useSettingsStore.getState().markPermissionsReviewed()
      commit({
        ...get().progress,
        consented: { ...get().progress.consented, [step]: true },
        // Consenting after a skip is a change of mind, not a second skip.
        skipped: get().progress.skipped.filter((key) => key !== step),
      })
    },

    skip: (step) => {
      const { consented } = get().progress
      const remaining = { ...consented }
      delete remaining[step]
      // Skipping the microphone step is a decision to leave the mic shut,
      // rather than silently starting to listen on the Windows default.
      if (step === 'microphone') silenceMicrophone()
      commit({
        ...get().progress,
        skipped: [...new Set([...get().progress.skipped, step])],
        consented: remaining,
      })
    },

    finish: () => {
      const { progress } = get()
      const settings = useSettingsStore.getState()
      // Skipping the permissions step is a decision to leave every OS capture
      // shut: the microphone gate stays closed until an explicit toggle in the
      // Control Center (which counts as reviewing permissions).
      if (!progress.skipped.includes('permissions')) settings.markPermissionsReviewed()
      // The microphone is only ever opened after an explicit consent inside
      // its own step — skipping it, or never reaching it, leaves voice off.
      if (progress.consented.microphone !== true) silenceMicrophone()
      settings.setSetupCompleted(true)
      commit({ ...progress, step: 'finish', completed: true })
    },

    restart: () => {
      // Suspend every automatic capability until each step is consented to
      // again: listening, proactive nudges, clipboard sync and screen
      // watching all wait on setup completion.
      useSettingsStore.getState().resetConfiguration()
      clearOnboardingProgress()
      commit({ ...DEFAULT_ONBOARDING_PROGRESS, consented: {}, skipped: [] })
    },
  }
})
