import { isValidTypeText } from '../../shared/macroTypes'

/**
 * Guards for "type this text into the focused window". No Electron here, so
 * the decision can be unit-tested: main only supplies the facts.
 *
 * Typing reuses the one existing input injector that remote control already
 * uses — the same long-lived PowerShell child, the same `'T'` line, the same
 * drain and confirmation-input lease that suspend it. Nothing here opens a
 * new path to the keyboard.
 */

export type TypeTextResult = { ok: true } | { ok: false; error: TypeTextError }
export type TypeTextError = 'invalid' | 'own-window' | 'busy' | 'denied'

/** The text as it will be typed, or why it will not be. */
export function planTypeText(raw: unknown): { ok: true; text: string } | { ok: false; error: 'invalid' } {
  // The shared bound is also enforced by the injector's own line writer; this
  // is the early, cheap refusal so nothing is queued at all.
  return isValidTypeText(raw) ? { ok: true, text: raw.trim() } : { ok: false, error: 'invalid' }
}

/**
 * The injector is shared with remote control and pauses for confirmations.
 * Every one of these states means "a write now could land in the wrong place
 * or never be delivered", so the answer is to wait, not to force it.
 */
export function typeTextUnavailable(state: {
  quitting: boolean
  pairing: boolean
  /** A confirmation prompt holds the input lease. */
  confirmationInput: boolean
  /** The previous injector is still draining, or never drained cleanly. */
  draining: boolean
  drainFailed: boolean
}): boolean {
  return state.quitting || state.pairing || state.confirmationInput || state.draining || state.drainFailed
}
