/**
 * Deadlines for calls to the model and voice providers.
 *
 * `fetch` has no timeout of its own, and none of these calls had one. When a
 * provider accepted the connection and then stalled, the chat route waited on
 * it for as long as the platform allowed — and then on the next model in the
 * fallback chain, and the next — while the desktop sat "working" on a question
 * that was never going to be answered.
 *
 * Two limits fix that: no single call may take longer than its cap, and a
 * whole request has one budget shared by every call made on its behalf. When
 * the budget is spent the remaining fallbacks are skipped rather than tried,
 * so the caller hears "the model is unavailable" while that is still useful.
 *
 * No framework imports, so this is unit-testable as-is.
 */

/** One call to a chat-completion or generation endpoint. */
export const LLM_CALL_TIMEOUT_MS = 12_000
/** Everything a single request may spend on models, fallbacks included. */
export const LLM_BUDGET_MS = 18_000
/** Turning a finished reply into audio. Optional: without it the desktop speaks the text itself. */
export const TTS_TIMEOUT_MS = 8_000
/** A reply must leave before the desktop stops waiting for it (25 s). */
export const CHAT_RESPONSE_BUDGET_MS = 22_000
/** Not worth starting a call with less than this left. */
export const MIN_USEFUL_MS = 750

/** The moment `budgetMs` from now runs out. */
export function deadlineIn(budgetMs: number, now: number = Date.now()): number {
  return now + budgetMs
}

/**
 * How long the next call may run: its own cap, or what is left of the shared
 * budget if that is less. Null when there is not enough left to be worth it —
 * the caller should stop rather than start a call it will have to abandon.
 */
export function callBudget(deadline: number | undefined, capMs: number, now: number = Date.now()): number | null {
  if (deadline === undefined) return capMs
  const left = deadline - now
  if (!(left >= MIN_USEFUL_MS)) return null
  return Math.min(capMs, Math.floor(left))
}

/** An abort signal for one call, or null when the budget is already spent. */
export function callSignal(deadline: number | undefined, capMs: number, now: number = Date.now()): AbortSignal | null {
  const ms = callBudget(deadline, capMs, now)
  return ms === null ? null : AbortSignal.timeout(ms)
}
