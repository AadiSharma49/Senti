import { askSenti, type Reply } from './assistantService'
import { deviceLang } from './greetingService'
import {
  buildSharedScreenContext,
  isScreenContextAllowed,
  isScreenContextFresh,
  refreshScreenContext,
  SCREEN_CONTEXT_FRESH_MS,
} from './screenContext'
import { describeSystem, getSystemSnapshot } from './systemInfo'
import { useScreenContextStore, type ScreenContext } from '../state/screenContextStore'
import { useScreenContextUiStore, type SharedScreenContext } from '../state/screenContextUiStore'

export type ScreenQuestionResult =
  | {
      ok: true
      reply: Reply
      context: ScreenContext
      sharedPayload: SharedScreenContext
      refreshed: boolean
    }
  | {
      ok: false
      error: string
      context: null
      sharedPayload: null
      refreshed: boolean
    }

let askSeq = 0

/**
 * Ask the assistant a question specifically about what is on screen right now.
 *
 * Distinct from a generic chat message:
 *  - Strictly gated by the existing screen capture permissions (`watchScreen` + `seeScreen`).
 *  - Always verifies that `useScreenContextStore.current` is fresh; if missing or stale
 *    (or `forceRefresh` is requested), captures a fresh screen observation first and never
 *    silently falls back to stale context.
 *  - Sends the exact structured `SharedScreenContext` payload with `screenQuestion: true`
 *    and records it in `useScreenContextUiStore.lastShared` for user visibility.
 */
export async function askAboutScreen(
  rawQuestion: string,
  opts: { forceRefresh?: boolean; maxAgeMs?: number } = {}
): Promise<ScreenQuestionResult> {
  const question = rawQuestion.trim()
  if (!question) {
    return { ok: false, error: 'Enter a question about what is on your screen.', context: null, sharedPayload: null, refreshed: false }
  }

  if (!isScreenContextAllowed()) {
    const error = 'Screen capture is off. Turn on “Watch my screen in the background” to ask about what’s on screen.'
    useScreenContextUiStore.getState().setError(error)
    return { ok: false, error, context: null, sharedPayload: null, refreshed: false }
  }

  const maxAgeMs = opts.maxAgeMs ?? SCREEN_CONTEXT_FRESH_MS
  const seq = ++askSeq
  const ui = useScreenContextUiStore.getState()
  ui.setAsking(true)
  ui.setError(null)

  let refreshed = false
  try {
    const existing = useScreenContextStore.getState().current
    let ctx: ScreenContext

    if (opts.forceRefresh || !existing || !isScreenContextFresh(existing, Date.now(), maxAgeMs)) {
      refreshed = true
      const freshCtx = await refreshScreenContext()
      if (!freshCtx || !isScreenContextFresh(freshCtx, Date.now(), maxAgeMs)) {
        const error =
          useScreenContextUiStore.getState().lastError ||
          'Could not capture fresh screen context. Refresh and try again.'
        return { ok: false, error, context: null, sharedPayload: null, refreshed }
      }
      ctx = freshCtx
    } else {
      ctx = existing
    }

    if (!isScreenContextAllowed()) {
      const error = 'Screen capture was turned off before your question was sent.'
      useScreenContextUiStore.getState().setError(error)
      return { ok: false, error, context: null, sharedPayload: null, refreshed }
    }

    const snap = await getSystemSnapshot()
    // Re-verify consent and that the user didn't clear the context while waiting.
    const latestCurrent = useScreenContextStore.getState().current
    if (!isScreenContextAllowed() || !latestCurrent) {
      const error = !isScreenContextAllowed()
        ? 'Screen capture was turned off before your question was sent.'
        : 'Screen context was cleared before your question was sent.'
      useScreenContextUiStore.getState().setError(error)
      return { ok: false, error, context: null, sharedPayload: null, refreshed }
    }
    if (isScreenContextFresh(latestCurrent, Date.now(), maxAgeMs) && latestCurrent.ts >= ctx.ts) {
      ctx = latestCurrent
    }

    const sharedPayload = buildSharedScreenContext(ctx)
    const reply = await askSenti(
      [{ role: 'user', content: question }],
      deviceLang(),
      snap ? describeSystem(snap) : null,
      sharedPayload as unknown as Record<string, unknown>,
      false,
      true,
      true
    )

    // Only record audit trail if context is still permitted and hasn't been cleared.
    if (isScreenContextAllowed() && useScreenContextStore.getState().current) {
      useScreenContextUiStore.getState().setLastShared({
        question,
        reply: reply.text,
        context: ctx,
        payload: sharedPayload,
        sharedAt: Date.now(),
      })
    }

    return { ok: true, reply, context: ctx, sharedPayload, refreshed }
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === 'AbortError'
    const error = aborted
      ? 'Screen permission was turned off before your question was sent.'
      : 'Could not get an answer about your screen right now.'
    if (isScreenContextAllowed()) {
      useScreenContextUiStore.getState().setError(error)
    }
    return { ok: false, error, context: null, sharedPayload: null, refreshed }
  } finally {
    if (askSeq === seq) {
      useScreenContextUiStore.getState().setAsking(false)
    }
  }
}
