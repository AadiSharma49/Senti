import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useSettingsStore } from '../../state/settingsStore'
import {
  deviceLang,
  getSystemVoicesSync,
  getVoiceNotice,
  listSystemVoices,
  onSystemVoicesChanged,
  onVoiceNotice,
  previewVoice,
  stopVoicePreview,
  verifySavedVoice,
  type VoicePreviewTarget,
} from '../../services/greetingService'
import {
  DEFAULT_VOICE_PITCH,
  DEFAULT_VOICE_RATE,
  MAX_CUSTOM_LABEL_LEN,
  MAX_VOICE_PITCH,
  MAX_VOICE_RATE,
  MIN_VOICE_PITCH,
  MIN_VOICE_RATE,
  checkSavedVoiceAvailability,
  findInstalledVoice,
  pickDefaultVoice,
  sanitizeVoiceLabel,
  sortSystemVoices,
  voiceIdOf,
  type CustomVoiceSlot,
  type VoiceNotice,
} from '../../services/voiceChoice'

/**
 * Assistant voice settings — choose between Automatic (Sentinel default),
 * any installed system TTS voice, or a labelled custom voice slot with live
 * preview playback and explicit fallback notices when a saved voice goes missing.
 */
export default function VoiceSettings({ language }: { language?: string } = {}) {
  const voice = useSettingsStore((s) => s.voice)
  const setVoiceSelection = useSettingsStore((s) => s.setVoiceSelection)
  const setCustomVoice = useSettingsStore((s) => s.setCustomVoice)

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => getSystemVoicesSync())
  const [loaded, setLoaded] = useState(() => getSystemVoicesSync().length > 0)
  const [query, setQuery] = useState('')
  const [previewingId, setPreviewingId] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [runtimeNotice, setRuntimeNotice] = useState<VoiceNotice | null>(() => getVoiceNotice())
  const previewTokenRef = useRef(0)

  // Custom voice editor state
  const [editingCustom, setEditingCustom] = useState(false)
  const [draftLabel, setDraftLabel] = useState('')
  const [draftVoiceURI, setDraftVoiceURI] = useState('')
  const [draftRate, setDraftRate] = useState(DEFAULT_VOICE_RATE)
  const [draftPitch, setDraftPitch] = useState(DEFAULT_VOICE_PITCH)
  const [formError, setFormError] = useState<string | null>(null)

  const lang = language || deviceLang()

  // Load installed system TTS voices and keep them synced on OS voice changes.
  useEffect(() => {
    let alive = true
    const refresh = async () => {
      const list = await listSystemVoices()
      if (!alive) return
      setVoices(list)
      setLoaded(true)
    }
    void refresh()
    const offChanged = onSystemVoicesChanged(() => void refresh())
    const offNotice = onVoiceNotice(setRuntimeNotice)
    return () => {
      alive = false
      offChanged()
      offNotice()
      stopVoicePreview()
    }
  }, [])

  // Keep global notice aligned once voices are known or selection changes.
  useEffect(() => {
    if (!loaded) return
    void verifySavedVoice(lang)
  }, [loaded, voice, voices, lang])

  const sortedVoices = useMemo(() => sortSystemVoices(voices, lang), [voices, lang])
  const defaultVoice = useMemo(() => pickDefaultVoice(sortedVoices, lang), [sortedVoices, lang])

  const filteredVoices = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return sortedVoices
    return sortedVoices.filter(
      (v) => v.name.toLowerCase().includes(q) || v.lang.toLowerCase().includes(q)
    )
  }, [sortedVoices, query])

  const liveFallbackNotice = useMemo(() => {
    if (!loaded) return runtimeNotice
    return checkSavedVoiceAvailability(voice, sortedVoices, lang)
  }, [loaded, voice, sortedVoices, lang, runtimeNotice])

  const customSlotAvailable = useMemo(() => {
    if (!voice.customVoice || !loaded) return true
    return !!findInstalledVoice(
      sortedVoices,
      voice.customVoice.voiceURI,
      voice.customVoice.voiceName,
      voice.customVoice.lang
    )
  }, [voice.customVoice, sortedVoices, loaded])

  const refreshVoices = async () => {
    const list = await listSystemVoices()
    setVoices(list)
    setLoaded(true)
  }

  const runPreview = async (id: string, target: VoicePreviewTarget) => {
    setPreviewError(null)
    if (previewingId === id) {
      previewTokenRef.current++
      stopVoicePreview()
      setPreviewingId(null)
      return
    }
    const token = ++previewTokenRef.current
    setPreviewingId(id)
    const res = await previewVoice(target, lang)
    if (previewTokenRef.current !== token) return
    setPreviewingId(null)
    if (!res.ok && res.error) setPreviewError(res.error)
  }

  const selectAuto = () => {
    setPreviewError(null)
    setVoiceSelection({ kind: 'auto' })
  }

  const selectSystemVoice = (v: SpeechSynthesisVoice) => {
    setPreviewError(null)
    setVoiceSelection({
      kind: 'system',
      voiceURI: voiceIdOf(v),
      voiceName: v.name,
      lang: v.lang,
    })
  }

  const selectCustomSlot = () => {
    if (!voice.customVoice) return
    setPreviewError(null)
    setVoiceSelection({ kind: 'custom' })
  }

  const openCustomEditor = () => {
    const existing = voice.customVoice
    const fallbackBacking = defaultVoice ?? sortedVoices[0] ?? null
    setDraftLabel(existing?.label ?? '')
    const existingStillInstalled =
      existing &&
      findInstalledVoice(sortedVoices, existing.voiceURI, existing.voiceName, existing.lang)
    setDraftVoiceURI(
      existingStillInstalled
        ? voiceIdOf(existingStillInstalled)
        : existing?.voiceURI || (fallbackBacking ? voiceIdOf(fallbackBacking) : '')
    )
    setDraftRate(existing?.rate ?? DEFAULT_VOICE_RATE)
    setDraftPitch(existing?.pitch ?? DEFAULT_VOICE_PITCH)
    setFormError(null)
    setEditingCustom(true)
  }

  const buildDraftSlot = (): { slot: CustomVoiceSlot } | { error: string } => {
    const label = sanitizeVoiceLabel(draftLabel)
    if (!label) return { error: 'Give your custom voice a label (for example, "Jarvis").' }
    const backing = sortedVoices.find((v) => voiceIdOf(v) === draftVoiceURI)
    if (!backing) return { error: 'Choose an installed system voice for this custom slot.' }
    return {
      slot: {
        label,
        voiceURI: voiceIdOf(backing),
        voiceName: backing.name,
        lang: backing.lang,
        rate: draftRate,
        pitch: draftPitch,
      },
    }
  }

  const handleSaveCustom = (e: React.FormEvent) => {
    e.preventDefault()
    const built = buildDraftSlot()
    if ('error' in built) {
      setFormError(built.error)
      return
    }
    setFormError(null)
    setCustomVoice(built.slot, true)
    setEditingCustom(false)
  }

  const handlePreviewDraft = async () => {
    const backing = sortedVoices.find((v) => voiceIdOf(v) === draftVoiceURI)
    if (!backing) {
      setFormError('Choose an installed system voice first to preview it.')
      return
    }
    setFormError(null)
    await runPreview('custom-draft', {
      kind: 'system',
      voiceURI: voiceIdOf(backing),
      voiceName: backing.name,
      lang: backing.lang,
      rate: draftRate,
      pitch: draftPitch,
    })
  }

  const handleClearCustom = () => {
    setCustomVoice(null)
    setEditingCustom(false)
    setFormError(null)
  }

  const isAutoSelected = voice.selection.kind === 'auto'
  const isCustomSelected = voice.selection.kind === 'custom'
  const selectedSystemUri =
    voice.selection.kind === 'system' ? voice.selection.voiceURI : null

  return (
    <section aria-labelledby="voice-settings-heading">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h4 id="voice-settings-heading" className="section-title">
            Assistant voice
          </h4>
          <p className="section-sub">
            Pick how Sentinel speaks across greetings, conversations, and proactive check-ins.
            Preview any voice live or configure your own labelled custom slot.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshVoices()}
          className="shrink-0 rounded-full border border-white/15 px-3 py-1 text-xs text-white/70 transition hover:bg-white/10 hover:text-white"
        >
          Refresh
        </button>
      </div>

      {liveFallbackNotice && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-400/40 bg-amber-500/10 p-3 text-xs text-amber-200"
        >
          <span>{liveFallbackNotice.message}</span>
          <button
            type="button"
            onClick={selectAuto}
            className="shrink-0 rounded-full border border-amber-300/40 bg-amber-500/20 px-3 py-1 text-xs font-medium text-amber-100 hover:bg-amber-500/30"
          >
            Use Automatic
          </button>
        </div>
      )}

      {previewError && (
        <div role="status" className="mb-3 rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          {previewError}
        </div>
      )}

      <div role="radiogroup" aria-label="Assistant voice" className="grid gap-2">
        {/* 1. Automatic / sensible default */}
        <div
          className={`flex items-center gap-3 rounded-2xl border px-4 py-3 transition ${
            isAutoSelected
              ? 'border-accent/60 bg-accent/10 text-white'
              : 'border-white/10 bg-white/5 text-white/80 hover:bg-white/10'
          }`}
        >
          <button
            type="button"
            role="radio"
            aria-checked={isAutoSelected}
            onClick={selectAuto}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            <span
              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                isAutoSelected ? 'border-accent' : 'border-white/30'
              }`}
            >
              {isAutoSelected && <span className="h-2 w-2 rounded-full bg-accent" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-white">Automatic (Default)</span>
              <span className="mt-0.5 block truncate text-xs text-white/50">
                {defaultVoice
                  ? `Uses cloud voice when available, else ${defaultVoice.name} (${defaultVoice.lang})`
                  : 'Uses cloud voice when available, else the best installed system voice'}
              </span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => void runPreview('auto', { kind: 'auto' })}
            aria-label={previewingId === 'auto' ? 'Stop previewing Automatic voice' : 'Preview Automatic voice'}
            className="shrink-0 rounded-full border border-white/15 px-3 py-1 text-xs text-white/80 transition hover:border-accent/50 hover:text-accent"
          >
            {previewingId === 'auto' ? 'Stop' : 'Preview'}
          </button>
        </div>

        {/* 2. Custom voice slot */}
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-accent/90">
                Custom voice slot
              </div>
              <div className="mt-0.5 text-xs text-white/45">
                Pick any installed system voice on this PC, tune its pace and pitch, and give it your own label.
              </div>
            </div>
            {!editingCustom && (
              <button
                type="button"
                onClick={openCustomEditor}
                className="shrink-0 rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs text-accent transition hover:bg-accent/20"
              >
                {voice.customVoice ? 'Edit' : 'Configure'}
              </button>
            )}
          </div>

          {voice.customVoice && !editingCustom && (
            <div
              className={`mt-3 flex flex-wrap items-center gap-3 rounded-xl border px-3 py-2.5 transition ${
                isCustomSelected
                  ? 'border-accent/60 bg-accent/10 text-white'
                  : 'border-white/10 bg-black/20 text-white/80 hover:bg-white/5'
              }`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={isCustomSelected}
                onClick={selectCustomSlot}
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
              >
                <span
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    isCustomSelected ? 'border-accent' : 'border-white/30'
                  }`}
                >
                  {isCustomSelected && <span className="h-2 w-2 rounded-full bg-accent" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-white">
                      {voice.customVoice.label}
                    </span>
                    <span className="rounded-full border border-accent/40 px-2 py-0.5 text-[0.6rem] uppercase tracking-wider text-accent">
                      Custom
                    </span>
                    {!customSlotAvailable && (
                      <span className="rounded-full border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 text-[0.6rem] uppercase tracking-wider text-amber-200">
                        Unavailable
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-white/50">
                    {voice.customVoice.voiceName}
                    {voice.customVoice.lang ? ` · ${voice.customVoice.lang}` : ''} ·{' '}
                    {voice.customVoice.rate.toFixed(2)}× speed · {voice.customVoice.pitch.toFixed(2)} pitch
                  </span>
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void runPreview('custom-slot', {
                      kind: 'custom',
                      slot: voice.customVoice!,
                    })
                  }
                  aria-label={
                    previewingId === 'custom-slot'
                      ? `Stop previewing ${voice.customVoice.label}`
                      : `Preview ${voice.customVoice.label}`
                  }
                  className="rounded-full border border-white/15 px-3 py-1 text-xs text-white/80 transition hover:border-accent/50 hover:text-accent"
                >
                  {previewingId === 'custom-slot' ? 'Stop' : 'Preview'}
                </button>
                <button
                  type="button"
                  onClick={handleClearCustom}
                  className="rounded-full border border-red-400/30 px-2.5 py-1 text-xs text-red-300 transition hover:bg-red-500/10"
                >
                  Remove
                </button>
              </div>
            </div>
          )}

          {editingCustom && (
            <form onSubmit={handleSaveCustom} className="mt-3 grid gap-3 border-t border-white/10 pt-3">
              <div>
                <label className="mb-1 block text-xs text-white/60" htmlFor="custom-voice-label">
                  Label
                </label>
                <input
                  id="custom-voice-label"
                  type="text"
                  maxLength={MAX_CUSTOM_LABEL_LEN}
                  value={draftLabel}
                  onChange={(e) => setDraftLabel(e.target.value)}
                  placeholder="e.g. Jarvis, Calm Narrator, Studio Voice"
                  className="w-full rounded-xl border border-white/15 bg-black/30 px-3 py-2 text-sm text-white placeholder:text-white/30 outline-none focus:border-accent/60"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs text-white/60" htmlFor="custom-voice-select">
                  Installed system voice
                </label>
                <select
                  id="custom-voice-select"
                  value={draftVoiceURI}
                  onChange={(e) => setDraftVoiceURI(e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-xs text-white outline-none focus:border-accent/60"
                >
                  {sortedVoices.length === 0 && <option value="">No system voices detected</option>}
                  {sortedVoices.map((v) => {
                    const id = voiceIdOf(v)
                    return (
                      <option key={id} value={id}>
                        {v.name} ({v.lang}){v.localService ? ' · Offline' : ' · Online'}
                      </option>
                    )
                  })}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="mb-1 flex items-center justify-between text-xs text-white/60">
                    <label htmlFor="custom-voice-rate">Speed</label>
                    <span className="text-white/80">{draftRate.toFixed(2)}×</span>
                  </div>
                  <input
                    id="custom-voice-rate"
                    type="range"
                    min={MIN_VOICE_RATE}
                    max={MAX_VOICE_RATE}
                    step={0.05}
                    value={draftRate}
                    onChange={(e) => setDraftRate(Number(e.target.value))}
                    className="w-full accent-cyan-400"
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between text-xs text-white/60">
                    <label htmlFor="custom-voice-pitch">Pitch</label>
                    <span className="text-white/80">{draftPitch.toFixed(2)}</span>
                  </div>
                  <input
                    id="custom-voice-pitch"
                    type="range"
                    min={MIN_VOICE_PITCH}
                    max={MAX_VOICE_PITCH}
                    step={0.05}
                    value={draftPitch}
                    onChange={(e) => setDraftPitch(Number(e.target.value))}
                    className="w-full accent-cyan-400"
                  />
                </div>
              </div>

              {formError && <div role="alert" className="text-xs text-amber-300">{formError}</div>}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  className="rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-black transition hover:bg-accent-glow"
                >
                  Save &amp; use
                </button>
                <button
                  type="button"
                  onClick={() => void handlePreviewDraft()}
                  className="rounded-full border border-white/15 px-3 py-1.5 text-xs text-white/80 transition hover:border-accent/50 hover:text-accent"
                >
                  {previewingId === 'custom-draft' ? 'Stop preview' : 'Preview'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraftRate(DEFAULT_VOICE_RATE)
                    setDraftPitch(DEFAULT_VOICE_PITCH)
                  }}
                  className="rounded-full border border-white/10 px-3 py-1.5 text-xs text-white/50 transition hover:text-white/80"
                >
                  Reset tuning
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingCustom(false)
                    setFormError(null)
                  }}
                  className="ml-auto rounded-full border border-white/10 px-3 py-1.5 text-xs text-white/60 transition hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>

        {/* 3. Installed system TTS voices */}
        <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-white/60">
              System voices {loaded ? `(${sortedVoices.length})` : ''}
            </div>
            {sortedVoices.length > 6 && (
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by name or language…"
                aria-label="Filter system voices"
                className="w-48 rounded-lg border border-white/15 bg-black/30 px-2.5 py-1 text-xs text-white placeholder:text-white/30 outline-none focus:border-accent/60"
              />
            )}
          </div>

          {!loaded ? (
            <div className="py-2 text-xs text-white/45">Loading system voices…</div>
          ) : sortedVoices.length === 0 ? (
            <div className="py-2 text-xs text-white/45">
              No system text-to-speech voices were reported by this OS. Sentinel will fall back to
              the default engine when available.
            </div>
          ) : filteredVoices.length === 0 ? (
            <div className="py-2 text-xs text-white/45">No voices match &ldquo;{query}&rdquo;.</div>
          ) : (
            <div className="grid max-h-64 gap-1.5 overflow-y-auto pr-1">
              {filteredVoices.map((v) => {
                const id = voiceIdOf(v)
                const selected = selectedSystemUri === id
                const previewKey = `sys:${id}`
                const isPreviewing = previewingId === previewKey
                return (
                  <div
                    key={id}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2 transition ${
                      selected
                        ? 'border-accent/60 bg-accent/10 text-white'
                        : 'border-white/10 bg-black/20 text-white/80 hover:bg-white/5'
                    }`}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => selectSystemVoice(v)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <span
                        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                          selected ? 'border-accent' : 'border-white/30'
                        }`}
                      >
                        {selected && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-white">
                          {v.name}
                        </span>
                        <span className="flex items-center gap-1.5 text-[0.65rem] text-white/45">
                          <span>{v.lang || 'unknown'}</span>
                          <span>·</span>
                          <span>{v.localService ? 'Offline' : 'Online'}</span>
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void runPreview(previewKey, {
                          kind: 'system',
                          voiceURI: id,
                          voiceName: v.name,
                          lang: v.lang,
                        })
                      }
                      aria-label={isPreviewing ? `Stop previewing ${v.name}` : `Preview ${v.name}`}
                      className="shrink-0 rounded-full border border-white/15 px-2.5 py-1 text-[0.7rem] text-white/75 transition hover:border-accent/50 hover:text-accent"
                    >
                      {isPreviewing ? 'Stop' : 'Preview'}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
