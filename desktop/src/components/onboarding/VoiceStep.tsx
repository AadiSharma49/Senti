import React, { useState } from 'react'
import { LANGUAGES, deviceLang, savedLang, setLang, speak } from '../../services/greetingService'

/**
 * The onboarding voice step: the language Sentinel replies in, plus a way to
 * hear it before deciding.
 *
 * There is deliberately no new switch here. Sentinel already speaks with a
 * voice on this PC and already transcribes on this PC; the only preference it
 * keeps is the reply language, which is exactly what this step sets — through
 * the same `setLang` the Control Center uses.
 *
 * Nothing is played automatically: the sample line is only spoken after an
 * explicit click, so opening this step never makes a sound.
 */

const SAMPLE_LINE = 'Sentinel is set up. This is how I will sound when I answer you.'

export default function VoiceStep() {
  const [lang, setLangState] = useState(savedLang())
  const [playing, setPlaying] = useState(false)
  const [played, setPlayed] = useState(false)

  const playSample = async () => {
    if (playing) return
    setPlaying(true)
    try {
      await speak(SAMPLE_LINE, deviceLang())
      setPlayed(true)
    } finally {
      setPlaying(false)
    }
  }

  return (
    <div className="grid gap-4">
      <p className="text-sm leading-relaxed text-secondary">
        Sentinel answers out loud with a voice on this PC, and it listens with speech recognition
        that also runs on this PC — your audio is never uploaded. Choose the language it should
        reply in; leave it on “Follow system” to use Windows’ own language.
      </p>

      <label className="grid gap-2 text-xs text-secondary">
        <span className="ds-label">Reply language</span>
        <select
          value={lang}
          aria-label="Reply language"
          onChange={(e) => {
            setLangState(e.target.value)
            setLang(e.target.value)
          }}
          className="ds-select"
        >
          {LANGUAGES.map((l) => (
            <option key={l.tag} value={l.tag}>
              {l.label}
            </option>
          ))}
        </select>
      </label>

      <div className="ds-well grid gap-2 p-4 text-xs leading-relaxed text-secondary">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void playSample()}
            disabled={playing}
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            {playing ? 'Playing…' : 'Play a test line'}
          </button>
          <span aria-live="polite" className="text-muted">
            {played
              ? 'That is the voice Sentinel will use. Change the language above to hear another.'
              : 'Nothing plays until you press this.'}
          </span>
        </div>
        <p className="text-muted">
          If you heard nothing, check that Windows has a voice installed for this language — Sentinel
          still shows every answer on screen when no voice is available.
        </p>
      </div>

      <p className="text-xs leading-relaxed text-muted">
        The microphone itself is chosen in the next step, and only if you turned voice on.
      </p>
    </div>
  )
}
