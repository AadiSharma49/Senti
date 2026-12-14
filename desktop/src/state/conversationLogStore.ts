import { create } from 'zustand'
import {
  CONVERSATION_LOG_LIMIT,
  newConversationId,
  newTurnId,
  validatedConversationLog,
  type ConversationTurn,
} from '../../../shared/conversationTypes'
import { useSettingsStore } from './settingsStore'

/**
 * The conversation log as the renderer sees it.
 *
 * Main owns the file (it survives port changes and reinstalls of the
 * renderer), so every change goes through the bridge and the store is
 * replaced with what main reports as stored. Without the bridge — a plain
 * browser, a unit test — the log lives in memory for this session only.
 *
 * Nothing here is ever sent anywhere: the log is a history to search, not
 * context, and it is not read back into a conversation.
 */

interface ConversationLogState {
  turns: ConversationTurn[]
  /** Set when the last exchange could not be written to disk. */
  error: string
  /** Pull the stored log — on panel open, after a clear, after another window wrote. */
  refresh: () => Promise<void>
  /** Start a new conversation, so its turns are grouped together. */
  beginConversation: () => void
  /** Log one exchange, unless the conversation history setting is off. */
  record: (userText: string, replyText: string) => Promise<void>
  clear: () => Promise<void>
}

let conversationId = newConversationId()

export const useConversationLogStore = create<ConversationLogState>((set, get) => ({
  turns: [],
  error: '',

  refresh: async () => {
    try {
      const turns = await window.senti?.conversationList?.()
      if (Array.isArray(turns)) set({ turns: validatedConversationLog(turns), error: '' })
    } catch {
      // An unreadable history shows as empty rather than failing the panel.
    }
  },

  beginConversation: () => {
    conversationId = newConversationId()
  },

  record: async (userText, replyText) => {
    if (!useSettingsStore.getState().conversationHistory) return
    // The caller already keeps private and oversized turns out; bound again
    // here so nothing unloggable can reach the file.
    const now = Date.now()
    const pair: ConversationTurn[] = [
      { id: newTurnId(), conversationId, role: 'user', text: userText, at: now },
      { id: newTurnId(), conversationId, role: 'assistant', text: replyText, at: now },
    ]
    const turns = validatedConversationLog(pair)
    if (turns.length !== 2) return

    // Visible at once, so a search right after speaking finds the exchange.
    set({ turns: [...get().turns, ...turns].slice(-CONVERSATION_LOG_LIMIT), error: '' })

    const bridge = globalThis.window?.senti
    if (!bridge?.conversationAppend) return
    try {
      const stored = await bridge.conversationAppend(turns)
      if (Array.isArray(stored)) set({ turns: validatedConversationLog(stored) })
    } catch {
      // Keep the in-memory copy; say so instead of silently losing it.
      set({ error: "Couldn't save that exchange to this PC's conversation history." })
    }
  },

  clear: async () => {
    set({ turns: [], error: '' })
    try {
      const stored = await window.senti?.conversationClear?.()
      if (Array.isArray(stored)) set({ turns: validatedConversationLog(stored) })
    } catch {
      set({ error: "Couldn't clear this PC's conversation history. Try again." })
    }
  },
}))
