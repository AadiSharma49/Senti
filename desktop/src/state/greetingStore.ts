import { create } from 'zustand'
import { fetchGreeting, say, deviceLang, isManualSpeechActive } from '../services/greetingService'
import { useProactiveLogStore } from './proactiveLogStore'
import { useWakeStore } from './wakeStore'

export interface GreetingStore {
  text: string
  speaking: boolean
  greet: (signal: AbortSignal, allowed: () => boolean) => Promise<void>
  reset: () => void
}

const empty = { text: '', speaking: false }
let active: AbortController | null = null

function idle({ talking, hidden, state } = useWakeStore.getState()): boolean {
  return !isManualSpeechActive() && !talking && !hidden && (state === 'off' || state === 'listening')
}

export const useGreetingStore = create<GreetingStore>((set) => ({
  ...empty,
  greet: async (policySignal, policyAllows) => {
    if (policySignal.aborted || !policyAllows() || !idle()) return
    active?.abort()
    const playback = active = new AbortController()
    const signal = AbortSignal.any([policySignal, playback.signal])
    const allowed = () => !signal.aborted && policyAllows() && idle()
    // A user turn takes precedence, even if it ends before the greeting arrives.
    const unwatch = useWakeStore.subscribe(wake => { if (!idle(wake)) playback.abort() })
    const finish = (completed: boolean) => {
      unwatch()
      signal.removeEventListener('abort', cancel)
      if (active !== playback) return
      active = null
      set(completed ? { speaking: false } : empty)
    }
    const cancel = () => finish(false)
    signal.addEventListener('abort', cancel, { once: true })
    let completed = false
    try {
      // Let StrictMode retire its trial mount before sending a network request.
      await Promise.resolve()
      if (!allowed()) return
      const lang = deviceLang()
      const greeting = await fetchGreeting(lang)
      // A manual reply may still be audible after the conversation returned to idle.
      const synth = window.speechSynthesis
      if (!allowed() || synth?.speaking || synth?.pending) return
      set({ text: greeting.text, speaking: true })
      if (!allowed()) return
      await say(greeting, lang, signal, allowed, () => {
        if (allowed()) useProactiveLogStore.getState().record(greeting.text, 'Sentinel started')
      })
      completed = allowed()
    } catch {
      // The greeting is optional; a failed bridge or voice must not block startup.
    } finally {
      finish(completed)
    }
  },
  reset: () => {
    if (active) active.abort()
    else set(empty)
  },
}))
