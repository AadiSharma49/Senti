import React, { useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useSettingsStore } from '../../state/settingsStore'
import AccountStep from './AccountStep'
import PermissionsStep from './PermissionsStep'
import MicPicker from '../common/MicPicker'
import { useDeviceStore } from '../../state/deviceStore'
import { AudioCapture } from '../../services/audioCapture'
import { PERMISSION_CATALOG } from '../../services/permissionCatalog'

type StepKey = 'account' | 'permissions' | 'microphone' | 'review' | 'finish'

/**
 * First-run setup. Account first (the pairing token is what makes Sentinel
 * able to think at all), then ONE explicit permissions walkthrough covering
 * every capability — the same list the Control Center shows later — then the
 * microphone choice when voice is on, review, done.
 */
export default function SetupWizard({ initialStep = 'account' }: { initialStep?: StepKey }) {
  const setSetupCompleted = useSettingsStore((s) => s.setSetupCompleted)
  const markPermissionsReviewed = useSettingsStore((s) => s.markPermissionsReviewed)
  const permissions = useSettingsStore((s) => s.permissions)
  const voiceOn = permissions.alwaysListening
  const deviceLinked = useDeviceStore((s) => s.linked)

  const [step, setStep] = useState<StepKey>(initialStep)
  // What the user picked on the Microphone step: null = skipped,
  // '' = Windows default on purpose, otherwise the device's name.
  const [micChoice, setMicChoice] = useState<string | null>(() => {
    const saved = AudioCapture.savedMic()
    return saved.confirmed ? saved.label : null
  })

  // The microphone step only exists when voice was granted — declining voice
  // in the permissions step means the mic is never opened, here or later.
  const order = useMemo(() => {
    const steps: { key: StepKey; label: string; title: string }[] = [
      { key: 'account', label: 'Account', title: 'Your Account' },
      { key: 'permissions', label: 'Permissions', title: 'What Sentinel may do' },
    ]
    if (voiceOn) steps.push({ key: 'microphone', label: 'Microphone', title: 'Your Microphone' })
    steps.push({ key: 'review', label: 'Review', title: 'Review' })
    steps.push({ key: 'finish', label: 'Finish', title: 'Complete' })
    return steps
  }, [voiceOn])

  const index = Math.max(0, order.findIndex((s) => s.key === step))
  const current = order[index]
  const last = order.length - 1
  const progress = (index / last) * 100

  const go = (key: StepKey) => setStep(key)
  const handleNext = () => go(order[Math.min(index + 1, last)].key)
  const handleBack = () => go(order[Math.max(index - 1, 0)].key)

  // Leaving the permissions step counts as having been asked: the choices on
  // screen are the user's explicit consent, and OS captures unlock from here.
  const leavePermissions = () => {
    markPermissionsReviewed()
    handleNext()
  }

  const handleFinish = () => {
    markPermissionsReviewed()
    setSetupCompleted(true)
    go('finish')
  }

  const enabled = PERMISSION_CATALOG.filter((p) => permissions[p.key])
  const disabled = PERMISSION_CATALOG.filter((p) => !permissions[p.key])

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
          </div>

          <div className="grid gap-6">
            <div className="ds-card p-6">
              <div className="ds-eyebrow mb-3">{current.title}</div>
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

                {current.key === 'microphone' && (
                  <motion.div key="microphone" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28 }}>
                    <p className="mb-4 text-sm leading-relaxed text-secondary">
                      Which microphone should Sentinel listen on? Windows&apos; default is often a
                      webcam or a headset you&apos;re not wearing. Pick one and say something to check
                      it hears you.
                    </p>
                    <MicPicker
                      onChosen={(label) => {
                        setMicChoice(label)
                        go('review')
                      }}
                    />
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
                      {voiceOn && (
                        <div className="ds-well p-4">
                          <div className="ds-eyebrow mb-1.5">Microphone</div>
                          <div className="text-sm text-primary">
                            {micChoice === null
                              ? 'Not chosen — Sentinel will use whatever Windows picks. You can choose one later in the Control Center.'
                              : micChoice
                                ? `Listening on “${micChoice}”.`
                                : 'Following the Windows default microphone.'}
                          </div>
                        </div>
                      )}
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
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
                {order.map((s, i) => (
                  <span
                    key={s.key}
                    className={`ds-badge font-mono uppercase tracking-[0.12em] ${
                      i === index ? 'ds-badge-accent' : 'ds-badge-neutral'
                    }`}
                  >
                    {s.label}
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-2.5">
                {index > 0 && current.key !== 'finish' && (
                  <button onClick={handleBack} className="ds-btn ds-btn-secondary">
                    Back
                  </button>
                )}
                {current.key === 'account' && (
                  <button onClick={handleNext} className="ds-btn ds-btn-secondary">
                    {deviceLinked ? 'Next' : 'Skip (assistant stays off)'}
                  </button>
                )}
                {current.key === 'permissions' && (
                  <button onClick={leavePermissions} className="ds-btn ds-btn-primary ds-btn-lg">
                    Save choices &amp; continue
                  </button>
                )}
                {current.key === 'microphone' && (
                  <button
                    onClick={() => {
                      // Skipping counts as having been asked: don't pop the
                      // Control Center at them on first launch as well.
                      if (micChoice === null) AudioCapture.markMicPrompted()
                      handleNext()
                    }}
                    className="ds-btn ds-btn-secondary"
                  >
                    {micChoice === null ? 'Skip for now' : 'Next'}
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
