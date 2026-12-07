import React, { useMemo, useState } from 'react'
import { motion, AnimatePresence, useIsPresent } from 'framer-motion'
import { useSettingsStore } from '../../state/settingsStore'
import AccountStep from './AccountStep'
import MicPicker from '../common/MicPicker'
import { useDeviceStore } from '../../state/deviceStore'
import { AudioCapture } from '../../services/audioCapture'

function MicrophoneStep({ confirmed, onChosen }: { confirmed: boolean; onChosen: (label: string) => void }) {
  // AnimatePresence keeps exiting steps mounted; release audio as soon as we leave.
  const isPresent = useIsPresent()
  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
      <p className="text-sm text-secondary mb-4">
        {confirmed
          ? 'Keep your saved microphone, or choose an input below to test it.'
          : 'Speak at your usual volume throughout the test so Sentinel can suggest a microphone. This test checks sound levels only on this PC. No audio is saved or uploaded.'}
      </p>
      {isPresent && <MicPicker onboarding onChosen={onChosen} />}
    </motion.div>
  )
}

export default function SetupWizard() {
  const setSetupCompleted = useSettingsStore((s) => s.setSetupCompleted)
  const deviceLinked = useDeviceStore((s) => s.linked)

  const [step, setStep] = useState(0)
  // What the user picked on the Microphone step: null = skipped,
  // '' = Windows default on purpose, otherwise the device's name.
  const [micChoice, setMicChoice] = useState<string | null>(() => {
    const saved = AudioCapture.savedMic()
    return saved.confirmed ? saved.label : null
  })

  // Account FIRST: the pairing token is what makes Sentinel able to greet you
  // and think at all. Skipping it fails silently later.
  // Microphone SECOND: Windows' default input is often the wrong device, and
  // "it can't hear me" is the whole product failing. Asked, not assumed.
  const stepLabels = ['Account', 'Microphone', 'Review', 'Finish']
  const last = stepLabels.length - 1
  const progress = useMemo(() => (step / last) * 100, [step, last])

  const handleNext = () => {
    setStep((current) => Math.min(current + 1, last))
  }

  const handleBack = () => {
    setStep((current) => Math.max(current - 1, 0))
  }

  const handleFinish = () => {
    setSetupCompleted(true)
    setStep(last)
  }

  const currentTitle = ['Your Account', 'Your Microphone', 'Review', 'Complete'][step]

  return (
    <motion.div className="relative w-full h-full flex items-center justify-center overflow-hidden">
      <div className="glass-strong border border-white/10 z-10 w-full max-w-3xl max-h-full overflow-y-auto p-8 md:p-12 rounded-[32px] backdrop-blur-xl text-white">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-sm uppercase tracking-[0.3em] text-accent">First-Time Setup</div>
                <h1 className="text-3xl font-display">Welcome to Sentinel</h1>
              </div>
              <div className="text-right text-xs uppercase tracking-[0.2em] text-secondary">Step {step + 1} / {stepLabels.length}</div>
            </div>
            <div className="h-2 rounded-full bg-white/10 overflow-hidden">
              <motion.div className="h-full bg-accent" initial={false} animate={{ width: `${progress}%` }} transition={{ duration: 0.4, ease: 'easeOut' }} />
            </div>
          </div>

          <div className="grid gap-6">
            <div className="rounded-3xl border border-white/10 p-6 bg-black/20">
              <div className="text-accent text-xs uppercase tracking-[0.3em] mb-2">{currentTitle}</div>
              <AnimatePresence mode="wait">
                {step === 0 && (
                  <motion.div key="account" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <AccountStep onLinked={() => setStep(1)} />
                  </motion.div>
                )}

                {step === 1 && (
                  <MicrophoneStep
                    key="microphone"
                    confirmed={micChoice !== null}
                    onChosen={(label) => {
                      setMicChoice(label)
                      setStep(2)
                    }}
                  />
                )}

                {step === 2 && (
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
                        <div className="text-xs uppercase tracking-[0.3em] text-accent mb-2">Microphone</div>
                        <div className="text-sm text-white/80">
                          {micChoice === null
                            ? 'Not chosen — Sentinel will use whatever Windows picks. You can choose one later in the Control Center.'
                            : micChoice
                              ? `Listening on “${micChoice}”.`
                              : 'Following the Windows default microphone.'}
                        </div>
                      </div>
                    </div>
                  </motion.div>
                )}

                {step === 3 && (
                  <motion.div key="complete" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }} transition={{ duration: 0.35 }}>
                    <div className="text-lg font-semibold text-white">Setup complete</div>
                    <p className="text-sm text-secondary mt-3">Sentinel is ready and listening. Say &ldquo;hey Sentinel&rdquo; — or just give it an order like &ldquo;open Chrome&rdquo; — from anywhere.</p>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs uppercase tracking-[0.3em] text-secondary">
                {stepLabels.map((label, index) => (
                  <span key={label} className={`rounded-full px-3 py-1 ${index === step ? 'bg-accent text-black' : 'bg-white/5 text-white/70'}`}>
                    {label}
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-3">
                {step > 0 && step < last && (
                  <button onClick={handleBack} className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/80 hover:bg-white/5 transition">Back</button>
                )}
                {step === 0 && (
                  <button onClick={handleNext} className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/70 hover:bg-white/5 transition">
                    {deviceLinked ? 'Next' : 'Skip (assistant stays off)'}
                  </button>
                )}
                {step === 1 && (
                  <button
                    onClick={() => {
                      // Skipping counts as having been asked: don't pop the
                      // Control Center at them on first launch as well.
                      if (micChoice === null) AudioCapture.markMicPrompted()
                      handleNext()
                    }}
                    className="rounded-2xl border border-white/10 px-4 py-2 text-sm text-white/70 hover:bg-white/5 transition"
                  >
                    {micChoice === null ? 'Skip (use Windows default for now)' : 'Keep saved choice'}
                  </button>
                )}
                {step === 2 && (
                  <button onClick={handleFinish} className="rounded-2xl bg-accent px-6 py-3 text-sm font-semibold text-black hover:bg-accent-glow transition">Finish Setup</button>
                )}
                {step === last && (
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
