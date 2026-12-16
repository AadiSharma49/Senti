import { CODE_BRIDGE_VERSION } from '../../../shared/codeBridgeActions'
import type { ClipboardContext } from '../../../shared/clipboardTypes'
import type { EditorContext } from '../../../shared/editorTypes'
import type { DocumentContext } from '../../../shared/documentTypes'
import { netOutcomeOf, type ConnectivityCause } from '../../../shared/connectivityTypes'
import { api } from './api'
import { connectivityMode, noteBrain, serverReachable, stillOffline, unavailableNotice } from './connectivity'
import { rankMemories } from './memoryRecall'

/**
 * assistantService — sends the running conversation to Senti's brain
 * (/api/device/chat) and gets back a spoken reply.
 *
 * The user's speech is transcribed on-device first, so only text leaves the
 * machine. The request itself is made by the Electron main process (see
 * services/api.ts), so the device token never touches renderer JavaScript.
 *
 * It always comes back. With no network, or a model that has stopped
 * answering, the reply is a short spoken line saying so — marked with
 * `failure` so the caller can still do whatever the request needs that this
 * PC can do by itself — never a hang, an exception or an error string.
 */
const CHAT_PATH = '/api/device/chat'

/**
 * How long a question may go unanswered before Sentinel checks whether the
 * server is there at all. A real answer can legitimately take longer than
 * this, so nothing is abandoned on the clock alone: the wait only ends early
 * when that check also gets no answer — a connection that has gone dead, where
 * waiting out the full deadline would just be twenty more seconds of silence.
 */
export const CHAT_PATIENCE_MS = 8_000

/**
 * Wait for the reply, cancellation, or a confirmed outage. A request already
 * handed to the main process is left to finish (or time out); its result is
 * simply no longer wanted.
 */
async function replyOrOutage<T>(call: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel!: () => void
  const outage = new Promise<null>((resolve) => {
    cancel = () => resolve(null)
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => {
      void serverReachable().then((reachable) => {
        if (!reachable && !finished) resolve(null)
      })
    }, CHAT_PATIENCE_MS)
  })
  try {
    return await Promise.race([call, outage])
  } finally {
    finished = true
    signal?.removeEventListener('abort', cancel)
    clearTimeout(timer)
  }
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface Reply {
  text: string
  /** data: URI of human-voice audio (ElevenLabs), or null → browser TTS. */
  audio: string | null
  /** Something Senti should DO on this machine, if the model asked for it. */
  action: { name: string; args: Record<string, unknown> } | null
  /**
   * Set when there was no answer because the model could not be reached. `text`
   * is then Sentinel explaining that, not something the model said: it is
   * spoken, but it is never an answer to keep, learn from or act on.
   */
  failure?: ConnectivityCause
  /** Keep personal local data out of subsequent cloud chat and external speech. */
  private?: boolean
  /** A contextual model reply must also bypass non-local browser voices. */
  localOnly?: boolean
}

/**
 * The facts Senti keeps about you, narrowed to the ones that bear on what was
 * just said. Sending all of them buries the relevant ones once there are more
 * than a handful — see memoryRecall for how they're ranked.
 */
async function loadMemories(query: string, live: () => boolean): Promise<string[] | null> {
  try {
    if (!live()) return null
    const mems = await window.senti?.memoryList?.()
    if (!live()) return null
    if (!Array.isArray(mems)) return []
    return rankMemories(
      mems.filter((m) => m?.text),
      query
    )
  } catch {
    return []
  }
}

// Autonomous callers treat text as generated content, not user-facing feedback.
const emptyReply = (): Reply => ({ text: '', audio: null, action: null })

/**
 * "I'm offline right now…" — what a person who asked is told. Automatic callers
 * never get this: to them it would be generated content, and Sentinel would end
 * up announcing its own outage unprompted, or saving the apology as a memory.
 */
function unavailableReply(): Reply {
  const { text, cause } = unavailableNotice()
  return { text, audio: null, action: null, failure: cause }
}

export async function askSenti(
  messages: ChatTurn[],
  lang: string,
  /** Plain-text vitals for this machine, so Senti can answer about it. */
  system?: string | null,
  /** Live screen context from the background watcher. */
  screenContext?: Record<string, unknown> | null,
  /** Only a direct voice turn can execute a local editor action. */
  voiceTurn = false,
  allowed?: () => boolean,
  /**
   * Clipboard text, read at the moment of a request that named the clipboard
   * and nowhere else. Sent separately so it can be capped and shown as such.
   */
  clipboard?: ClipboardContext | null,
  /**
   * Code from the focused editor, read at the moment of an "explain/review
   * this" request and nowhere else. Capped again on the server.
   */
  editor?: EditorContext | null,
  /** Cancellation of a direct turn must not turn it into a proactive request. */
  signal?: AbortSignal,
  /**
   * One capped part of a document the user approved for THIS question, read
   * nowhere else. Capped again on the server.
   */
  document?: DocumentContext | null
): Promise<Reply> {
  const live = () => !signal?.aborted && (!allowed || allowed())
  // Rank against the newest user turn — that's what the reply must serve.
  const latest = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
  const memories = await loadMemories(latest, live)
  if (memories === null || !live()) return emptyReply()

  // Already known to be offline: don't spend a deadline finding out again. A
  // person asking gets one quick look first, so the first question after the
  // connection returns is answered rather than refused on stale news.
  if (connectivityMode() === 'offline') {
    if (allowed) return emptyReply()
    const offline = await stillOffline()
    if (!live()) return emptyReply()
    if (offline) return unavailableReply()
  }

  let res
  try {
    const codeBridgeVersion = voiceTurn && typeof window.senti?.codeBridgeRequest === 'function' ? CODE_BRIDGE_VERSION : undefined
    // Memory recall and the offline recheck can outlive the turn; do not hand
    // a canceled turn's private context to the IPC bridge.
    if (!live()) return emptyReply()
    res = await replyOrOutage(api<{
      reply?: string
      audio?: string
      action?: { name: string; args: Record<string, unknown> } | null
      error?: string
      /** The server was reached but no model answered; `reply` is its apology. */
      degraded?: boolean
    }>(CHAT_PATH, {
      method: 'POST',
      proactive: !!allowed,
      body: {
        messages, language: lang, system: system || undefined, memories, screenContext, clipboard: clipboard || undefined,
        editor: editor || undefined,
        document: document || undefined,
        codeBridgeVersion,
      },
    }), signal)
  } catch (error) {
    if (allowed || signal?.aborted) return emptyReply()
    throw error
  }
  if (!live()) return emptyReply()

  // Still no reply, and the server has stopped answering even a ping.
  if (res === null) return allowed ? emptyReply() : unavailableReply()

  // Nothing came back on the wire. api() has already told the connectivity
  // monitor; what is left is working out which thing to tell the person.
  const net = netOutcomeOf(res)
  if (net === 'unreachable' || net === 'timeout') {
    if (allowed) return emptyReply()
    // The server answers a ping but not this: it is up, and the model is not.
    const reachable = await serverReachable()
    if (!live()) return emptyReply()
    if (reachable) noteBrain(false, net === 'timeout' ? 'timeout' : 'service')
    return unavailableReply()
  }

  if (!res.ok) {
    // The server itself is failing — it was reached, so this is not "offline".
    const serverFault = res.status >= 500
    if (serverFault) noteBrain(false)
    if (allowed) return emptyReply()
    if (serverFault) return unavailableReply()
    const text =
      res.status === 401
        ? 'This device is not linked to an account yet. Open Settings and paste your pairing token.'
        : res.status === 429
        ? 'You are talking to me faster than I can keep up. Give me a moment.'
        : "Something went wrong with that one. Try asking me again."
    return { text, audio: null, action: null }
  }

  const data = res.data || {}
  // The server could not get an answer out of any model. Its stand-in line is
  // not an answer either, so it is neither spoken unprompted nor kept.
  if (data.degraded === true) {
    noteBrain(false)
    return allowed ? emptyReply() : unavailableReply()
  }
  noteBrain(true)

  const generated = typeof data.reply === 'string' ? data.reply.trim() : ''
  if (allowed && !generated) return emptyReply()
  const text = generated || 'Sorry, I did not catch that.'
  const localOnly = !!(system || screenContext || clipboard || document)
  const audio = !localOnly && typeof data.audio === 'string' && data.audio.startsWith('data:audio') ? data.audio : null
  const action = data.action && typeof data.action.name === 'string' ? data.action : null
  return { text, audio, action, ...(localOnly ? { localOnly: true } : {}) }
}
