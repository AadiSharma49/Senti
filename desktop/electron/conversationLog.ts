import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CONVERSATION_LOG_LIMIT,
  isConversationTurn,
  validatedConversationLog,
  type ConversationTurn,
} from '../../shared/conversationTypes'

/**
 * The conversation log as a single local file, owned by the main process.
 *
 * Same rules as the memory file: every write is staged and renamed into
 * place, so a failed write never leaves a half-written history; and a file
 * that cannot be parsed is never rewritten — adding to it throws instead of
 * replacing something we do not understand with a shorter list.
 */
export function conversationLogStore(file: string) {
  /** Best-effort read for display: an unreadable file shows as empty. */
  const list = (): ConversationTurn[] => {
    try {
      return validatedConversationLog(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return []
    }
  }

  /** Strict read: refuses to build on top of a file that is not a valid log. */
  const readStrict = (): ConversationTurn[] => {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every(isConversationTurn)) throw new Error('Invalid conversation log')
    return validatedConversationLog(parsed)
  }

  const save = (turns: ConversationTurn[]): ConversationTurn[] => {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(turns))
      renameSync(tmp, file)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* nothing to clean up */ }
      throw err
    }
    return turns
  }

  return {
    list,

    /** Add turns that are not already stored; returns the stored log. */
    append(input: unknown): ConversationTurn[] {
      const incoming = validatedConversationLog(input)
      if (incoming.length === 0) return readStrict()
      const stored = readStrict()
      const ids = new Set(stored.map((turn) => turn.id))
      const additions: ConversationTurn[] = []
      for (const turn of incoming) {
        if (ids.has(turn.id)) continue
        ids.add(turn.id)
        additions.push(turn)
      }
      if (additions.length === 0) return stored
      return save([...stored, ...additions].slice(-CONVERSATION_LOG_LIMIT))
    },

    clear(): ConversationTurn[] {
      // Same strict read as adding: never replace a file we cannot parse.
      readStrict()
      return save([])
    },
  }
}
