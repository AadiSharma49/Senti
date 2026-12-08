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
    <motion.div className="relative w-full h-full flex items-center justify-center overflow-hidden">
      <div className="glass-strong border border-white/10 z-10 w-full max-w-3xl p-8 md:p-12 rounded-[32px] backdrop-blur-xl text-white">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-sm uppercase tracking-[0.3em] text-accent">First-Time Setup</div>
                <h1 className="text-3xl font-display">Welcome to Sentinel</h1>
              </div>
              <div className="text-right text-xs uppercase tracking-[0.2em] text-secondary">Step {index + 1} / {order.length}</div>
            </div>
            <div className="h-2 rounded-full bg-white/10 overflow-hidden">
              <motion.div className="h-full bg-accent" initial={false} animate={{ width: `${progress}%` }} transition={{ duration: 0.4, ease: 'easeOut' }} />
            </div>
          </div>

          <div className="grid gap-6">
            <div className="rounded-3xl border border-white/10 p-6 bg-black/20">
              <div className="text-accent text-xs uppercase tracking-[0.3em] mb-2">{current.title}</div>
              <AnimatePresence mode="wait">
                {current.key === 'account' && (
                  <motion.div key="account" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <AccountStep onLinked={() => go('permissions')} />
                  </motion.div>
                )}

                {current.key === 'permissions' && (
                  <motion.div key="permissions" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <PermissionsStep />
                  </motion.div>
                )}

                {current.key === 'microphone' && (
                  <motion.div key="microphone" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <p className="text-sm text-secondary mb-4">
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
                  <motion.div key="review" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <p className="text-sm text-secondary mb-6">One last look before you start talking to it.</p>
                    <div className="grid gap-4">
                      <div className="glass rounded-3xl border border-white/10 p-4">
                        <div className="text-xs uppercase tracking-[0.3em] text-accent mb-2">Account</div>
                        <div className="text-sm text-white/80">
                          {deviceLinked
                            ? 'Linked — Sentinel knows you, and the assistant can answer.'
                            : 'Not linked — the assistant will not work until you link this device.'}
                        </div>
                      </div>
                      <div className="glass rounded-3xl border border-white/10 p-4">
                        <div className="text-xs uppercase tracking-[0.3em] text-accent mb-2">Permissions</div>
                        <div className="text-sm text-white/80" data-testid="setup-permissions-summary">
                          {enabled.length === 0
                            ? 'Everything is off — Sentinel will only chat, and won’t touch this PC.'
                            : `Allowed: ${enabled.map((p) => p.title).join(' · ')}.`}
                          {disabled.length > 0 && (
                            <div className="mt-1 text-xs text-white/45">
                              Off: {disabled.map((p) => p.title).join(' · ')}. Change any of these any time in the Control Center.
                            </div>
                          )}
                        </div>
                      </div>
                      {voiceOn && (
                        <div className="glass rounded-3xl border border-white/10 p-4">
                          <div className="text-xs uppercase tracking-[0.3em] text-accent mb-2">Microphone</div>
                          <div className="text-sm text-white/80">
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
                  <motion.div key="complete" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <div className="text-lg font-semibold text-white">Setup complete</div>
                    <p className="text-sm text-secondary mt-3">
                      {voiceOn
                        ? 'Sentinel is ready and listening. Say “hey Sentinel” — or just give it an order like “open Chrome” — from anywhere.'
                        : 'Sentinel is ready. Voice is off, so it won’t listen until you turn it on in the Control Center.'}
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs uppercase tracking-[0.3em] text-secondary">
                {order.map((s, i) => (
                  <span key={s.key} className={`rounded-full px-3 py-1 ${i === index ? 'bg-accent text-black' : 'bg-white/5 text-white/70'}`}>
                    {s.label}
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-3">
                {index > 0 && current.key !== 'finish' && (
                  <button onClick={handleBack} className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/80 hover:bg-white/5 transition">Back</button>
                )}
                {current.key === 'account' && (
                  <button onClick={handleNext} className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/70 hover:bg-white/5 transition">
                    {deviceLinked ? 'Next' : 'Skip (assistant stays off)'}
                  </button>
                )}
                {current.key === 'permissions' && (
                  <button onClick={leavePermissions} className="rounded-2xl bg-accent px-6 py-3 text-sm font-semibold text-black hover:bg-accent-glow transition">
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
                    className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/70 hover:bg-white/5 transition"
                  >
                    {micChoice === null ? 'Skip for now' : 'Next'}
                  </button>
                )}
                {current.key === 'review' && (
                  <button onClick={handleFinish} className="rounded-2xl bg-accent px-6 py-3 text-sm font-semibold text-black hover:bg-accent-glow transition">Finish Setup</button>
                )}
                {current.key === 'finish' && (
                  <button onClick={() => setSetupCompleted(true)} className="rounded-2xl bg-accent px-6 py-3 text-sm font-semibold text-black hover:bg-accent-glow transition">Continue</button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </motion.div>
  )
}
