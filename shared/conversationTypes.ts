/**
 * The local conversation log — what was said in each conversation with
 * Sentinel, kept on this PC so it can be searched later.
 *
 * It is a history, not context: nothing here is read back into a
 * conversation, attached to a request, or uploaded. Private turns (editor
 * results, screen and reminder answers, clipboard replies) are never added,
 * which is the same line that already keeps them out of the model's context.
 */

export type ConversationRole = 'user' | 'assistant'

export interface ConversationTurn {
  id: string
  /** Groups the turns of one conversation. A new conversation gets a new id. */
  conversationId: string
  role: ConversationRole
  /** What was said — at most `CONVERSATION_TEXT_MAX` characters. */
  text: string
  /** When it was said, in milliseconds since the epoch. */
  at: number
}

/** Turns kept on disk. Oldest are dropped first. */
export const CONVERSATION_LOG_LIMIT = 300
/** Longer exchanges are not logged at all rather than cut mid-sentence. */
export const CONVERSATION_TEXT_MAX = 4000

const ID_PATTERN = /^[\w:-]{1,80}$/

/** Strict shape check, shared by the renderer and the main process. */
export function isConversationTurn(value: unknown): value is ConversationTurn {
  if (!value || typeof value !== 'object') return false
  const turn = value as Record<string, unknown>
  return (
    typeof turn.id === 'string' && ID_PATTERN.test(turn.id) &&
    typeof turn.conversationId === 'string' && ID_PATTERN.test(turn.conversationId) &&
    (turn.role === 'user' || turn.role === 'assistant') &&
    typeof turn.text === 'string' && turn.text.length > 0 && turn.text.length <= CONVERSATION_TEXT_MAX &&
    typeof turn.at === 'number' && Number.isFinite(turn.at)
  )
}

/**
 * Keep only well-formed turns and drop repeated ids. A hand-edited or
 * partially written file must not take the whole history down with it.
 */
export function validatedConversationLog(input: unknown): ConversationTurn[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const turns: ConversationTurn[] = []
  for (const value of input) {
    if (!isConversationTurn(value) || seen.has(value.id)) continue
    seen.add(value.id)
    turns.push({
      id: value.id,
      conversationId: value.conversationId,
      role: value.role,
      text: value.text,
      at: value.at,
    })
  }
  return turns
}

export function newConversationId(): string {
  return `c-${randomId()}`
}

export function newTurnId(): string {
  return `t-${randomId()}`
}

function randomId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export const conversationKey = (id: string): string => `conversation:${id}`
