import React from 'react'
import MicPicker from '../common/MicPicker'
import { micProbeAllowed } from '../../services/onboarding'
import { useOnboardingStore } from '../../state/onboardingStore'
import { useSettingsStore } from '../../state/settingsStore'

/**
 * The onboarding microphone step.
 *
 * The device picker opens a microphone the moment it mounts, so it is not
 * mounted until the user has explicitly consented here — and only while the
 * existing voice gate allows capture at all. Reusing `MicPicker` keeps the
 * probe honest: it lists real inputs, opens exactly the selected one, shows a
 * live meter, and saves nothing until the user confirms.
 */
interface MicrophoneStepProps {
  /** Called after the choice is saved. */
  onChosen?: (label: string) => void
}

export default function MicrophoneStep({ onChosen }: MicrophoneStepProps) {
  const permissions = useSettingsStore((s) => s.permissions)
  const permissionsReviewed = useSettingsStore((s) => s.permissionsReviewed)
  const setupCompleted = useSettingsStore((s) => s.setupCompleted)
  const progress = useOnboardingStore((s) => s.progress)
  const consent = useOnboardingStore((s) => s.consent)

  const voiceOn = permissions.alwaysListening
  const consented = progress.consented.microphone === true
  const probeAllowed = micProbeAllowed(progress, { permissions, permissionsReviewed, setupCompleted })

  const grant = () => {
    // Consent given here is the explicit permission flow for the microphone.
    consent('microphone')
  }

  if (!voiceOn) {
    return (
      <div className="ds-well p-4 text-xs leading-relaxed text-secondary" data-testid="mic-step-off">
        Voice is off, so Sentinel will not open a microphone. Turn on “Talk to Sentinel anywhere” in
        the permissions step if you want to choose and test one.
      </div>
    )
  }

  if (!consented) {
    return (
      <div className="grid gap-4" data-testid="mic-step-consent">
        <p className="text-sm leading-relaxed text-secondary">
          Windows’ default input is often a webcam or a headset you are not wearing, and the only
          symptom is that Sentinel “can’t hear you”. So it asks once, and tests what you pick.
        </p>
        <p className="text-xs leading-relaxed text-muted">
          Nothing is opened yet. Pressing the button below is your consent for Sentinel to open a
          microphone on this PC so you can hear yourself on the meter. Audio stays on this machine.
        </p>
        <button
          type="button"
          onClick={grant}
          className="ds-btn ds-btn-primary ds-btn-lg justify-self-start"
        >
          Turn on the microphone and choose a device
        </button>
        <p className="text-xs leading-relaxed text-muted">
          Prefer not to? Skip this step — Sentinel will keep the microphone off until you turn it on
          in the Control Center.
        </p>
      </div>
    )
  }

  if (!probeAllowed) {
    return (
      <div className="ds-well p-4 text-xs leading-relaxed text-secondary" data-testid="mic-step-blocked">
        The microphone stays closed until the voice permission is granted. Turn on “Talk to Sentinel
        anywhere” in the permissions step, then come back here.
      </div>
    )
  }

  return (
    <div className="grid gap-4" data-testid="mic-step-picker">
      <p className="text-sm leading-relaxed text-secondary">
        Pick a microphone and say something to check it hears you. Nothing is saved until you
        confirm.
      </p>
      <MicPicker onChosen={onChosen} />
    </div>
  )
}
