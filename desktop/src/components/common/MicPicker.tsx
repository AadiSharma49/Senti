import React, { useEffect, useRef, useState } from 'react'
import { AudioCapture } from '../../services/audioCapture'
import { probeMicrophones } from '../../services/micProbe'
import {
  HEARD_LEVEL,
  defaultOptionLabel,
  meterLevel,
  resolveMic,
  type MicInventory,
} from '../../services/micChoice'

/**
 * "Which microphone should Sentinel listen on?" — asked, not assumed.
 *
 * Picking a device opens it right away (exactly that device, no fallback) and
 * shows a live meter, so the user finds out HERE that the webcam mic across
 * the room is the one Windows chose — not later, as "it can't hear me".
 *
 * Runs its own capture instance, separate from the always-listening one, so
 * testing a candidate never interrupts Sentinel. Nothing is saved until the
 * user confirms.
 */
interface MicPickerProps {
  /** Called after the choice is saved. */
  onChosen?: (label: string) => void
  confirmLabel?: string
  /** Suggest an input on first run; Settings remains a manual picker. */
  onboarding?: boolean
}

type Choice = { id: string; label: string; source: 'saved' | 'suggested' | 'manual' }
type ProbeState = 'running' | 'no-result' | 'idle'
type MeterResult = { id: string; capture: AudioCapture } | { id: string; error: string }

/** Seconds of silence on the test before suggesting another device. */
const QUIET_HINT_MS = 6000

export default function MicPicker({ onChosen, confirmLabel = 'Use this microphone', onboarding = false }: MicPickerProps) {
  const [inventory, setInventory] = useState<MicInventory>({ inputs: [], windowsDefault: null })
  const [loaded, setLoaded] = useState(false)
  const [saved] = useState(() => AudioCapture.savedMic())
  const firstRun = onboarding && !saved.confirmed
  const [probeState, setProbeState] = useState<ProbeState>(firstRun ? 'running' : 'idle')
  const [checking, setChecking] = useState('')
  const probeController = useRef<AbortController | null>(null)
  const probing = probeState === 'running'
  // Null means no choice yet; '' is a real choice to follow Windows.
  const [choice, setChoice] = useState<Choice | null>(() => firstRun ? null : {
    id: saved.id === 'default' || saved.id === 'communications' ? '' : saved.id,
    label: saved.label,
    source: 'saved',
  })
  const selected = choice?.id
  const meterEnabled = choice !== null && !probing && !(onboarding && choice.source === 'saved')
  const [level, setLevel] = useState(0)
  const [heard, setHeard] = useState(false)
  const [quiet, setQuiet] = useState(false)
  const [meterResult, setMeterResult] = useState<MeterResult | null>(null)
  const result = meterResult?.id === selected ? meterResult : null
  const opened = result && 'capture' in result ? result.capture : null
  const testError = result && 'error' in result ? result.error : null

  // Enumerate again once the probe has permission: manual choices should be
  // available while it runs, even if the initial inventory had no device ids.
  const listAfterGrant = !!checking || probeState === 'no-result' || (onboarding && saved.confirmed)
  useEffect(() => {
    let alive = true
    const refresh = async () => {
      const inv = await AudioCapture.inventory()
      if (!alive || inv.unavailable) return
      setInventory(inv)
      if (listAfterGrant && inv.inputs.length) setLoaded(true)
    }
    void refresh()
    const md = navigator.mediaDevices
    md?.addEventListener?.('devicechange', refresh)
    return () => {
      alive = false
      md?.removeEventListener?.('devicechange', refresh)
    }
  }, [listAfterGrant])

  useEffect(() => {
    if (!probing) return
    const controller = new AbortController()
    probeController.current = controller
    let mounted = true
    const run = async () => {
      // Don't start hardware during StrictMode's setup/cleanup rehearsal.
      await Promise.resolve()
      if (!mounted) return
      let winner = null
      try {
        winner = await probeMicrophones(controller.signal, (label) => {
          if (!controller.signal.aborted) setChecking(label)
        })
      } catch {
        // Denied access and unavailable inputs both leave manual choice open.
      }
      if (!mounted) return
      if (controller.signal.aborted) {
        setProbeState('idle') // A manual choice won. Only now may its meter open.
      } else if (winner) {
        // The probe saw the named device with permission. Don't require another
        // permission-sensitive enumeration before showing its recommendation.
        const suggestion = winner
        setInventory((inv) => inv.inputs.some((mic) => mic.id === suggestion.id) ? inv : {
          ...inv, inputs: [...inv.inputs, suggestion],
        })
        setChoice({ ...suggestion, source: 'suggested' })
        setProbeState('idle')
      } else {
        setProbeState('no-result')
      }
    }
    void run()
    return () => {
      mounted = false
      controller.abort()
      probeController.current = null
    }
  }, [probing])

  // Once permission has made the list useful, handle devices being unplugged.
  useEffect(() => {
    if (!loaded || !choice?.id) return
    const res = resolveMic(choice, inventory)
    if (res.kind === 'relabeled') setChoice({ ...choice, id: res.id })
    else if (res.kind === 'missing') {
      if (!onboarding && choice.source === 'saved') setChoice({ id: '', label: '', source: 'manual' })
      else {
        setMeterResult({ id: choice.id, error: `“${res.label}” is not connected. Reconnect and select it again, or choose another microphone.` })
        setChoice(null)
      }
    }
  }, [loaded, inventory, choice, onboarding])

  // Live test of the selected device. A fresh capture per selection: reusing
  // one would let a slow open for the previous pick finish after the new one
  // started, leaving two streams on one instance.
  useEffect(() => {
    if (!meterEnabled || !choice) return
    const id = choice.id
    let alive = true
    const capture = new AudioCapture()
    setLevel(0)
    setHeard(false)
    setQuiet(false)
    setMeterResult(null)

    let last = 0
    capture.subscribe((_frame, l) => {
      const now = Date.now()
      if (now - last < 90) return
      last = now
      const v = meterLevel(l.rms)
      setLevel(v)
      if (v >= HEARD_LEVEL) {
        setHeard(true)
        setQuiet(false)
      }
    })
    let quietTimer: number | undefined
    capture.onDeviceLost(() => {
      if (!alive) return
      clearTimeout(quietTimer)
      setHeard(false)
      setLevel(0)
      setMeterResult({ id, error: 'This microphone stopped sending audio. Select it again to retry, or choose another microphone.' })
    })

    // The first open is what grants permission; only then do device ids and
    // names show up, so read the list again either way.
    const relist = async () => {
      const inv = await AudioCapture.inventory()
      if (!alive || inv.unavailable) return
      setInventory(inv)
      setLoaded(true)
    }
    capture
      .start({ deviceId: id })
      .then(() => {
        if (!alive) return capture.dispose()
        if (!capture.isRecording()) return // already lost, keep the loss message
        setMeterResult({ id, capture })
        quietTimer = window.setTimeout(() => setQuiet(true), QUIET_HINT_MS)
        void relist()
      })
      .catch((err) => {
        // An open can acquire a stream and then fail creating its audio graph,
        // even after unmount. Dispose any partially opened resources too.
        capture.dispose()
        if (!alive) return
        void relist()
        setMeterResult({
          id,
          error: err instanceof DOMException && err.name === 'NotAllowedError'
            ? 'Windows is blocking microphone access. Allow desktop apps in Settings → Privacy & security → Microphone, then select this microphone again.'
            : "Couldn't open this microphone. Select it again to retry, or choose another microphone.",
        })
      })

    return () => {
      alive = false
      clearTimeout(quietTimer)
      capture.dispose()
    }
  }, [choice, meterEnabled])

  const options = [
    { id: '', label: defaultOptionLabel(inventory) },
    ...inventory.inputs,
  ]
  const missingSaved =
    loaded && saved.id && resolveMic(saved, inventory).kind === 'missing' ? saved.label || 'your chosen microphone' : null

  const confirmDisabled = !choice || probing || (meterEnabled && !opened?.isRecording())
  const confirm = () => {
    // Loss can precede React's next render. Recheck the live capture at click time.
    if (!choice || confirmDisabled || (meterEnabled && !opened?.isRecording())) return
    const label = choice.id ? inventory.inputs.find((m) => m.id === choice.id)?.label ?? choice.label : ''
    AudioCapture.chooseMic(choice.id, label)
    onChosen?.(label)
  }

  return (
    <div className="grid gap-3">
      {probing && (
        <div role="status" className="rounded-2xl border border-accent/30 bg-accent/10 p-3 text-sm">
          {choice ? 'Stopping the test to switch microphones…' : (
            <>
              <p>Keep speaking while Sentinel checks each microphone in turn.</p>
              <p className="mt-1 text-xs text-white/70">{checking ? `Testing: ${checking}` : 'Looking for microphones…'}</p>
            </>
          )}
        </div>
      )}
      {probeState === 'no-result' && (
        <div className="text-sm text-amber-200">
          <p role="status">No clear microphone signal. Retry while speaking, or choose a microphone below to test it.</p>
          <button onClick={() => { setChecking(''); setProbeState('running') }} className="mt-2 rounded-xl border border-white/20 px-4 py-2 text-white hover:bg-white/10">Retry</button>
        </div>
      )}
      {choice?.source === 'suggested' && (
        <p role="status" className="text-sm text-green-300">Suggested: {choice.label}. Confirm below or choose a different microphone.</p>
      )}
      {missingSaved && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs text-amber-200">
          You picked &ldquo;{missingSaved}&rdquo;, but it isn&apos;t connected right now.
        </div>
      )}

      <div role="radiogroup" aria-label="Microphone" className="grid gap-2">
        {options.map((m) => {
          const on = m.id === selected
          return (
            <button
              key={m.id || 'windows-default'}
              role="radio"
              aria-checked={on}
              onClick={() => {
                if (probing && probeController.current) probeController.current.abort()
                else setProbeState('idle')
                setMeterResult(null)
                setChoice({ ...m, source: 'manual' })
              }}
              className={`flex items-center gap-3 rounded-2xl border px-4 py-3 text-left text-sm transition ${
                on ? 'border-accent/60 bg-accent/10 text-white' : 'border-white/10 bg-white/5 text-white/70 hover:bg-white/10'
              }`}
            >
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                  on ? 'border-accent' : 'border-white/30'
                }`}
              >
                {on && <span className="h-2 w-2 rounded-full bg-accent" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{m.label}</span>
            </button>
          )
        })}
        {loaded && inventory.inputs.length === 0 && (
          <div className="text-xs text-white/40">
            No other microphones found. Plug one in and it will show up here.
          </div>
        )}
      </div>

      {!choice && meterResult && 'error' in meterResult && (
        <p role="status" className="text-xs text-red-300">{meterResult.error}</p>
      )}
      {meterEnabled && (
        <div className="rounded-2xl border border-white/10 bg-black/20 p-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-white/35">Test</span>
            <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-white/10">
              <div
                className={`h-full rounded-full transition-[width] duration-100 ${heard ? 'bg-green-400' : 'bg-accent/60'}`}
                style={{ width: `${opened ? Math.round(level * 100) : 0}%` }}
              />
            </div>
          </div>
          <div className="mt-2" aria-live="polite">
            {testError ? (
              <span className="text-red-300">{testError}</span>
            ) : !opened ? (
              <span className="text-white/45">Opening this microphone…</span>
            ) : heard ? (
              <span className="text-green-400">✓ Sentinel can hear you on this microphone.</span>
            ) : quiet ? (
              <span className="text-amber-300">
                Nothing yet. If you&apos;re talking and the bar isn&apos;t moving, pick another microphone.
              </span>
            ) : (
              <span className="text-white/45">Say something — the bar should jump when you talk.</span>
            )}
          </div>
        </div>
      )}

      <button
        onClick={confirm}
        disabled={confirmDisabled}
        className={`justify-self-start rounded-2xl px-6 py-3 text-sm font-semibold transition ${
          confirmDisabled ? 'cursor-not-allowed bg-white/10 text-white/40' : 'bg-accent text-black hover:bg-accent-glow'
        }`}
      >
        {confirmLabel}
      </button>
    </div>
  )
}
