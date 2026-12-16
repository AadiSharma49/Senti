import React, { useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useSettingsStore } from '../../state/settingsStore'
import { useOnboardingStore } from '../../state/onboardingStore'
import { onboardingStepOrder, type OnboardingStepKey } from '../../services/onboarding'
import AccountStep from './AccountStep'
import PermissionsStep from './PermissionsStep'
import FeaturesStep from './FeaturesStep'
import VoiceStep from './VoiceStep'
import MicrophoneStep from './MicrophoneStep'
import QuietHoursStep from './QuietHoursStep'
import { useDeviceStore } from '../../state/deviceStore'
import { AudioCapture } from '../../services/audioCapture'
import { PERMISSION_CATALOG } from '../../services/permissionCatalog'
import { LANGUAGES, savedLang } from '../../services/greetingService'

/**
 * First-run onboarding. Account first (the pairing token is what makes Sentinel
 * able to think at all), then ONE explicit permissions walkthrough covering
 * every capability — the same list the Control Center shows later — then the
 * optional features, the reply language, the microphone choice when voice is
 * on, quiet hours and focus mode, review, done.
 *
 * Every step can be skipped, and skipping never grants anything. Progress is
 * persisted on every move, so closing Sentinel mid-flow resumes on the same
 * step. Nothing that touches the OS (microphone, screen, clipboard) starts
 * before the step that owns it has been explicitly consented to.
 */
export default function SetupWizard({ initialStep }: { initialStep?: OnboardingStepKey }) {
  const setSetupCompleted = useSettingsStore((s) => s.setSetupCompleted)
  const markPermissionsReviewed = useSettingsStore((s) => s.markPermissionsReviewed)
  const permissions = useSettingsStore((s) => s.permissions)
  const dailyBriefing = useSettingsStore((s) => s.dailyBriefing)
  const quietHours = useSettingsStore((s) => s.quietHours)
  const voiceOn = permissions.alwaysListening
  const deviceLinked = useDeviceStore((s) => s.linked)
  const goTo = useOnboardingStore((s) => s.goTo)
  const skip = useOnboardingStore((s) => s.skip)
  const finish = useOnboardingStore((s) => s.finish)

  // Resume where the user left off unless a caller asked for a specific step.
  const [step, setStep] = useState<OnboardingStepKey>(
    () => initialStep ?? useOnboardingStore.getState().progress.step,
  )
  // What the user picked on the Microphone step: null = skipped,
  // '' = Windows default on purpose, otherwise the device's name.
  const [micChoice, setMicChoice] = useState<string | null>(() => {
    const saved = AudioCapture.savedMic()
    return saved.confirmed ? saved.label : null
  })

  // The microphone step only exists when voice was granted — declining voice
  // in the permissions step means the mic is never opened, here or later.
  const order = useMemo(() => onboardingStepOrder(voiceOn), [voiceOn])

  const index = Math.max(0, order.findIndex((s) => s.key === step))
  const current = order[index]
  const last = order.length - 1
  const progress = (index / last) * 100

  const go = (key: OnboardingStepKey) => {
    setStep(key)
    goTo(key)
  }
  const handleNext = () => go(order[Math.min(index + 1, last)].key)
  const handleBack = () => go(order[Math.max(index - 1, 0)].key)

  // Leaving the permissions step counts as having been asked: the choices on
  // screen are the user's explicit consent, and OS captures unlock from here.
  const leavePermissions = () => {
    markPermissionsReviewed()
    handleNext()
  }

  /**
   * Skipping a step records the decision and grants nothing. The store owns
   * the consequences — skipping the microphone step leaves voice listening off
   * rather than silently starting it on the Windows default.
   */
  const skipStep = (key: OnboardingStepKey) => {
    skip(key)
    handleNext()
  }

  const handleFinish = () => {
    finish()
    go('finish')
  }

  const enabled = PERMISSION_CATALOG.filter((p) => permissions[p.key])
  const disabled = PERMISSION_CATALOG.filter((p) => !permissions[p.key])
  const languageLabel = LANGUAGES.find((l) => l.tag === savedLang())?.label ?? 'Follow system'

  return (
    <motion.div className="relative flex h-full w-full items-center justify-center overflow-y-auto px-4 py-6">
      <div className="ds-shell z-10 w-full max-w-3xl p-7 text-primary md:p-10">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3.5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="ds-eyebrow mb-1">First-Time Setup</div>
                <h1 className="font-display text-2xl font-semibold tracking-[-0.022em] text-primary md:text-3xl">
                  Welcome to Sentinel
                </h1>
              </div>
              <div
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="ds-badge ds-badge-neutral shrink-0 font-mono uppercase tracking-[0.14em]"
              >
                Step {index + 1} / {order.length}
              </div>
            </div>
            <div
              role="progressbar"
              aria-label="Setup progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress)}
              className="h-1.5 overflow-hidden rounded-full border border-line-subtle bg-bg-inset"
            >
              <motion.div
                className="h-full rounded-full bg-accent"
                initial={false}
                animate={{ width: `${progress}%` }}
                transition={{ duration: 0.4, ease: 'easeOut' }}
              />
            </div>
            <p className="text-xs leading-relaxed text-muted">
              Every step can be skipped, and nothing is switched on without you. Close Sentinel at
              any point and it picks up where you left off.
            </p>
          </div>

          <div className="grid gap-6">
            <section aria-labelledby="setup-step-title" className="ds-card p-6">
              <h2 id="setup-step-title" className="ds-eyebrow mb-3">{current.title}</h2>
              <AnimatePresence mode="wait">
                {current.key === 'account' && (
                  <motion.div key="account" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <AccountStep onLinked={() => go('permissions')} />
                  </motion.div>
                )}

                {current.key === 'permissions' && (
                  <motion.div key="permissions" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <PermissionsStep />
                  </motion.div>
                )}

                {current.key === 'features' && (
                  <motion.div key="features" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <FeaturesStep />
                  </motion.div>
                )}

                {current.key === 'voice' && (
                  <motion.div key="voice" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <VoiceStep />
                  </motion.div>
                )}

                {current.key === 'microphone' && (
                  <motion.div key="microphone" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <MicrophoneStep
                      onChosen={(label) => {
                        setMicChoice(label)
                        go('quiet-hours')
                      }}
                    />
                  </motion.div>
                )}

                {current.key === 'quiet-hours' && (
                  <motion.div key="quiet-hours" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <QuietHoursStep />
                  </motion.div>
                )}

                {current.key === 'review' && (
                  <motion.div key="review" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <p className="mb-5 text-sm text-secondary">One last look before you start talking to it.</p>
                    <div className="grid gap-3.5">
                      <div className="ds-well p-4">
                        <div className="ds-eyebrow mb-1.5">Account</div>
                        <div className="text-sm text-primary">
                          {deviceLinked
                            ? 'Linked — Sentinel knows you, and the assistant can answer.'
                            : 'Not linked — the assistant will not work until you link this device.'}
                        </div>
                      </div>
                      <div className="ds-well p-4">
                        <div className="ds-eyebrow mb-1.5">Permissions</div>
                        <div className="text-sm text-primary" data-testid="setup-permissions-summary">
                          {enabled.length === 0
                            ? 'Everything is off — Sentinel will only chat, and won’t touch this PC.'
                            : `Allowed: ${enabled.map((p) => p.title).join(' · ')}.`}
                          {disabled.length > 0 && (
                            <div className="mt-1.5 text-xs leading-relaxed text-muted">
                              Off: {disabled.map((p) => p.title).join(' · ')}. Change any of these any time in the Control Center.
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="ds-well p-4" data-testid="setup-features-summary">
                        <div className="ds-eyebrow mb-1.5">Optional features</div>
                        <div className="text-sm text-primary">
                          {[
                            permissions.watchScreen && permissions.seeScreen
                              ? 'Watching your screen in the background'
                              : permissions.seeScreen
                                ? 'Looking at your screen when you ask'
                                : 'Screen access off',
                            permissions.clipboardSync ? 'Clipboard sync on' : 'Clipboard sync off',
                            dailyBriefing.enabled
                              ? `Daily briefing at ${dailyBriefing.time}`
                              : 'Daily briefing off',
                          ].join(' · ')}
                          .
                        </div>
                      </div>
                      <div className="ds-well p-4" data-testid="setup-voice-summary">
                        <div className="ds-eyebrow mb-1.5">Voice</div>
                        <div className="text-sm text-primary">Replies in {languageLabel}.</div>
                      </div>
                      {voiceOn && (
                        <div className="ds-well p-4">
                          <div className="ds-eyebrow mb-1.5">Microphone</div>
                          <div className="text-sm text-primary">
                            {micChoice === null
                              ? 'Not chosen — Sentinel will not open a microphone until you pick one in the Control Center.'
                              : micChoice
                                ? `Listening on “${micChoice}”.`
                                : 'Following the Windows default microphone.'}
                          </div>
                        </div>
                      )}
                      <div className="ds-well p-4" data-testid="setup-quiet-hours-summary">
                        <div className="ds-eyebrow mb-1.5">Quiet hours &amp; focus mode</div>
                        <div className="text-sm text-primary">
                          {quietHours.enabled
                            ? `Quiet hours ${quietHours.start}–${quietHours.end}.`
                            : 'Quiet hours off.'}{' '}
                          {permissions.proactive
                            ? 'Sentinel may speak first outside quiet hours and focus mode.'
                            : 'Sentinel will not speak first.'}
                        </div>
                      </div>
                    </div>
                  </motion.div>
                )}

                {current.key === 'finish' && (
                  <motion.div key="complete" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <div className="font-display text-lg font-semibold text-primary">Setup complete</div>
                    <p className="mt-2.5 text-sm leading-relaxed text-secondary">
                      {voiceOn
                        ? 'Sentinel is ready and listening. Say “hey Sentinel” — or just give it an order like “open Chrome” — from anywhere.'
                        : 'Sentinel is ready. Voice is off, so it won’t listen until you turn it on in the Control Center.'}
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </section>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <ol aria-label="Setup steps" className="flex flex-wrap items-center gap-1.5">
                {order.map((s, i) => (
                  <li key={s.key}>
                    <span
                      aria-current={i === index ? 'step' : undefined}
                      className={`ds-badge font-mono uppercase tracking-[0.12em] ${
                        i === index ? 'ds-badge-accent' : 'ds-badge-neutral'
                      }`}
                    >
                      {s.label}
                    </span>
                  </li>
                ))}
              </ol>
              <div className="flex flex-wrap items-center gap-2.5">
                {index > 0 && current.key !== 'finish' && (
                  <button onClick={handleBack} className="ds-btn ds-btn-secondary">
                    Back
                  </button>
                )}
                {current.key === 'account' && (
                  <button
                    onClick={() => (deviceLinked ? handleNext() : skipStep('account'))}
                    className="ds-btn ds-btn-secondary"
                  >
                    {deviceLinked ? 'Next' : 'Skip (assistant stays off)'}
                  </button>
                )}
                {current.key === 'permissions' && (
                  <>
                    <button onClick={() => skipStep('permissions')} className="ds-btn ds-btn-secondary">
                      Skip — decide later
                    </button>
                    <button onClick={leavePermissions} className="ds-btn ds-btn-primary ds-btn-lg">
                      Save choices &amp; continue
                    </button>
                  </>
                )}
                {(current.key === 'features' || current.key === 'voice' || current.key === 'quiet-hours') && (
                  <>
                    <button onClick={() => skipStep(current.key)} className="ds-btn ds-btn-secondary">
                      Skip
                    </button>
                    <button onClick={handleNext} className="ds-btn ds-btn-primary">
                      Continue
                    </button>
                  </>
                )}
                {current.key === 'microphone' && (
                  <button onClick={() => skipStep('microphone')} className="ds-btn ds-btn-secondary">
                    Skip — keep the microphone off
                  </button>
                )}
                {current.key === 'review' && (
                  <button onClick={handleFinish} className="ds-btn ds-btn-primary ds-btn-lg">
                    Finish Setup
                  </button>
                )}
                {current.key === 'finish' && (
                  <button onClick={() => setSetupCompleted(true)} className="ds-btn ds-btn-primary ds-btn-lg">
                    Continue
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </motion.div>
  )
}
