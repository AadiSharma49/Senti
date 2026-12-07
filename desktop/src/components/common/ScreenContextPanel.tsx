import { memo, useEffect, useState, type FormEvent } from 'react'
import {
  buildSharedScreenContext,
  clearScreenContext,
  isScreenContextFresh,
  refreshScreenContext,
  SCREEN_CONTEXT_FRESH_MS,
} from '../../services/screenContext'
import { askAboutScreen } from '../../services/screenQuestion'
import { useScreenContextStore } from '../../state/screenContextStore'
import { useScreenContextUiStore } from '../../state/screenContextUiStore'
import { useSettingsStore } from '../../state/settingsStore'

const capturedAtFmt = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' })

const QUICK_PROMPTS = [
  "What's on my screen right now?",
  'Explain any error shown on screen',
  "Summarize what I'm looking at",
] as const

function formatAge(ts: number, now: number): string {
  const sec = Math.max(0, Math.round((now - ts) / 1000))
  if (sec < 5) return 'just now'
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  return `${min}m ago`
}

function ScreenContextPanel() {
  const current = useScreenContextStore((s) => s.current)
  const history = useScreenContextStore((s) => s.history)
  const watching = useScreenContextStore((s) => s.watching)

  const refreshing = useScreenContextUiStore((s) => s.refreshing)
  const asking = useScreenContextUiStore((s) => s.asking)
  const lastError = useScreenContextUiStore((s) => s.lastError)
  const lastShared = useScreenContextUiStore((s) => s.lastShared)

  const watchScreen = useSettingsStore((s) => s.permissions.watchScreen)
  const seeScreen = useSettingsStore((s) => s.permissions.seeScreen)
  const setPermissions = useSettingsStore((s) => s.setPermissions)

  const [question, setQuestion] = useState('')
  const [forceRefresh, setForceRefresh] = useState(false)
  const [showPayload, setShowPayload] = useState(false)
  const [answer, setAnswer] = useState<{
    question: string
    reply: string
    capturedAt: number
    label: string
    refreshed: boolean
  } | null>(null)
  const [askError, setAskError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const canCapture = watchScreen && seeScreen
  const fresh = isScreenContextFresh(current, now, SCREEN_CONTEXT_FRESH_MS)
  const sharedPreview = canCapture && current ? buildSharedScreenContext(current) : null
  const hasStoredContext = !!current || history.length > 0 || !!lastShared

  // Keep relative age and freshness indicator honest while context is displayed.
  useEffect(() => {
    if (!current) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => window.clearInterval(id)
  }, [current])

  // Clear local answer display when context is cleared or permission is revoked.
  useEffect(() => {
    if (!canCapture || (!current && !lastShared)) {
      setAnswer(null)
      setAskError(null)
    }
  }, [canCapture, current, lastShared])

  const toggleCapture = () => {
    if (canCapture) {
      setPermissions({ watchScreen: false })
    } else {
      setPermissions({ watchScreen: true, seeScreen: true })
    }
  }

  const handleRefresh = () => {
    setAskError(null)
    void refreshScreenContext()
  }

  const handleClear = () => {
    setAnswer(null)
    setAskError(null)
    clearScreenContext()
  }

  const submitQuestion = async (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || asking || !canCapture) return
    setAskError(null)
    const res = await askAboutScreen(trimmed, { forceRefresh })
    if (res.ok) {
      setAnswer({
        question: trimmed,
        reply: res.reply.text,
        capturedAt: res.context.ts,
        label: res.context.label,
        refreshed: res.refreshed,
      })
      setQuestion('')
    } else {
      setAskError(res.error)
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    void submitQuestion(question)
  }

  return (
    <section
      aria-labelledby="screen-context-surface-title"
      className="rounded-2xl border border-white/10 bg-white/5 p-5"
    >
      {/* Header + explicit consent status */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 id="screen-context-surface-title" className="section-title !mb-0">
              Screen context
            </h4>
            <span
              role="status"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                !canCapture
                  ? 'border-white/15 bg-white/5 text-white/60'
                  : refreshing
                  ? 'border-amber-400/40 bg-amber-500/10 text-amber-200'
                  : 'border-red-400/40 bg-red-500/15 text-red-200'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  !canCapture
                    ? 'bg-white/35'
                    : refreshing
                    ? 'bg-amber-400'
                    : 'bg-red-500'
                }`}
              />
              {!canCapture
                ? 'Off · no capture'
                : refreshing
                ? 'Refreshing screen…'
                : watching
                ? 'Capturing screen context'
                : 'Enabled'}
            </span>
          </div>
          <p className="mt-1 text-xs text-secondary">
            {canCapture
              ? 'Visible capture is active. Sentinel summarizes changed frames into text in memory only (no raw screenshots stored). Turning this off stops capture and wipes stored context.'
              : 'No silent background capture. Screen capture is off — Sentinel cannot see or capture your screen until you turn on “Watch my screen in the background”.'}
          </p>
        </div>

        <button
          type="button"
          onClick={toggleCapture}
          aria-pressed={canCapture}
          aria-label="Enable screen context capture"
          className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
            canCapture
              ? 'border-red-400/40 bg-red-500/10 text-red-200 hover:bg-red-500/20'
              : 'border-accent/40 bg-accent/10 text-accent hover:bg-accent/20'
          }`}
        >
          {canCapture ? 'Stop watching' : 'Turn on watching'}
        </button>
      </div>

      {/* Current screen context indicator + one-click Refresh / Clear */}
      <div className="mt-4 rounded-xl border border-white/10 bg-black/25 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-white/60">
              Current context
            </span>
            {current ? (
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  fresh
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-amber-500/15 text-amber-300'
                }`}
              >
                {fresh
                  ? `Fresh · ${formatAge(current.ts, now)}`
                  : `Stale · ${formatAge(current.ts, now)} (will refresh before asking)`}
              </span>
            ) : (
              <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] text-white/50">
                Empty
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={!canCapture || refreshing}
              aria-label="Refresh screen context"
              title={
                canCapture
                  ? 'Capture and analyze what is on screen right now'
                  : 'Turn on “Watch my screen in the background” to refresh'
              }
              className="rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs font-medium text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-transparent disabled:text-white/35"
            >
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={handleClear}
              disabled={!hasStoredContext}
              aria-label="Clear screen context"
              className="rounded-full border border-red-400/30 px-3 py-1 text-xs font-medium text-red-300 transition hover:bg-red-500/10 disabled:cursor-not-allowed disabled:border-white/10 disabled:text-white/35 disabled:hover:bg-transparent"
            >
              Clear
            </button>
          </div>
        </div>

        {current ? (
          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="rounded-md bg-accent/15 px-2 py-0.5 font-medium capitalize text-accent">
                {current.activity}
              </span>
              <time
                dateTime={new Date(current.ts).toISOString()}
                className="tabular-nums text-white/50"
              >
                Captured {capturedAtFmt.format(current.ts)}
              </time>
            </div>
            {current.label && current.label !== current.summary && (
              <div className="break-words text-sm font-semibold text-white">{current.label}</div>
            )}
            <p className="break-words text-sm text-white/85">{current.summary}</p>
            {current.apps.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {current.apps.map((app) => (
                  <span
                    key={app}
                    className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] text-white/75"
                  >
                    {app}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="mt-3 text-xs text-white/55">
            {canCapture
              ? 'No screen context stored yet. Click Refresh to capture now, or wait for your screen to change.'
              : 'No screen context stored. Turn on background screen watching to let Sentinel see what is on your screen.'}
          </p>
        )}

        {lastError && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          >
            {lastError}
          </div>
        )}

        {/* Explicit visibility into exact captured & shared fields */}
        <div className="mt-3 border-t border-white/10 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-white/60">
              {sharedPreview
                ? `Shared with assistant on screen questions: summary, ${sharedPreview.apps.length} app(s), activity (${sharedPreview.activity}), label — no raw screenshot.`
                : canCapture
                ? 'Nothing stored to share yet. A fresh summary will be captured before an on-screen question is sent.'
                : 'Nothing can be captured or shared while screen watching is off.'}
            </span>
            <button
              type="button"
              onClick={() => setShowPayload((v) => !v)}
              aria-expanded={showPayload}
              className="shrink-0 text-xs text-accent hover:underline"
            >
              {showPayload ? 'Hide exact payload' : 'Inspect shared data'}
            </button>
          </div>
          {showPayload && (
            <pre
              data-testid="shared-context-preview"
              className="mt-2 max-h-44 overflow-auto rounded-lg border border-white/10 bg-black/50 p-2.5 font-mono text-[11px] text-white/80"
            >
              {sharedPreview
                ? JSON.stringify(sharedPreview, null, 2)
                : '// Nothing currently shared (no active screen context)'}
            </pre>
          )}
        </div>
      </div>

      {/* Dedicated "Ask about what's on screen right now" surface */}
      <div className="mt-4 rounded-xl border border-accent/25 bg-accent/5 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h5 className="text-sm font-semibold text-white">Ask about what&apos;s on screen right now</h5>
            <span className="rounded-full border border-accent/40 bg-accent/15 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-accent">
              On-screen question
            </span>
          </div>
        </div>
        <p className="mt-1 text-xs text-secondary">
          Sends your question together with fresh screen context from this store — distinct from a generic chat message.
          {canCapture && !fresh && current
            ? ' Current context is stale, so Sentinel will capture a fresh snapshot first.'
            : ''}
        </p>

        {canCapture && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {QUICK_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                disabled={asking}
                onClick={() => void submitQuestion(prompt)}
                className="rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-xs text-white/80 transition hover:border-accent/40 hover:bg-accent/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {prompt}
              </button>
            ))}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={!canCapture || asking}
            aria-label="Ask about what's on screen right now"
            placeholder={
              canCapture
                ? "Ask about what's on screen right now…"
                : 'Turn on screen watching above to ask about your screen'
            }
            className="min-w-0 flex-1 rounded-xl border border-white/15 bg-black/30 px-3 py-2 text-sm text-white placeholder:text-white/35 outline-none focus:border-accent/60 disabled:cursor-not-allowed disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!canCapture || asking || !question.trim()}
            className="shrink-0 rounded-xl border border-accent/50 bg-accent/20 px-4 py-2 text-xs font-semibold text-accent transition hover:bg-accent/30 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/5 disabled:text-white/35"
          >
            {asking
              ? !fresh || forceRefresh
                ? 'Refreshing & asking…'
                : 'Asking…'
              : 'Ask about screen'}
          </button>
        </form>

        {canCapture && (
          <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-white/65">
            <input
              type="checkbox"
              checked={forceRefresh}
              onChange={(e) => setForceRefresh(e.target.checked)}
              className="rounded border-white/20 bg-black/40 text-accent focus:ring-accent"
            />
            Always capture a brand-new frame right before asking
          </label>
        )}

        {askError && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          >
            {askError}
          </div>
        )}

        {answer && (
          <div
            aria-live="polite"
            className="mt-3 rounded-xl border border-white/10 bg-black/35 p-3 text-sm text-white/90"
          >
            <div className="text-xs text-white/50">You asked about your screen: “{answer.question}”</div>
            <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{answer.reply}</p>
            <div className="mt-2 border-t border-white/10 pt-2 text-[11px] text-white/50">
              Answered using {answer.refreshed ? 'freshly captured' : 'live'} screen context from{' '}
              {capturedAtFmt.format(answer.capturedAt)} · {answer.label}
            </div>
          </div>
        )}

        {lastShared && !answer && (
          <div className="mt-3 rounded-xl border border-white/10 bg-black/25 px-3 py-2 text-xs text-white/60">
            Last shared at {capturedAtFmt.format(lastShared.sharedAt)} for “{lastShared.question}”: {lastShared.payload.label}
          </div>
        )}
      </div>
    </section>
  )
}

export default memo(ScreenContextPanel)
