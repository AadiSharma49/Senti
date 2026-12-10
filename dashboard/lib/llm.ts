import { geminiGenerate, geminiEnabled } from './gemini'
import type { ChatMsg } from './gemini'
import { LLM_BUDGET_MS, LLM_CALL_TIMEOUT_MS, callSignal, deadlineIn } from './deadline'

export type { ChatMsg } from './gemini'

/**
 * Provider-agnostic LLM router for Sentinel's assistant.
 *
 * Prefers any OpenAI-compatible provider that's configured (Groq, xAI Grok,
 * OpenAI, or a custom base URL), and falls back to Google Gemini. Switching
 * brains is just an env change — no code edits:
 *
 *   GROQ_API_KEY=gsk_...            -> Groq (free, Llama 3.3 70B)
 *   XAI_API_KEY=xai-...             -> xAI Grok
 *   OPENAI_API_KEY=sk-...           -> OpenAI
 *   LLM_API_KEY + LLM_BASE_URL      -> any custom OpenAI-compatible endpoint
 *   LLM_MODEL=...                   -> override the model for any of the above
 *   GEMINI_API_KEY=...              -> Google Gemini (also enables web search)
 *
 * Server-side only. Keys never reach the desktop.
 */

interface Provider {
  key: string
  baseUrl: string
  model: string
  name: string
  /** Tried in order if the primary model is gone (hosted IDs get retired). */
  fallbackModels?: string[]
}

function resolveOpenAICompat(): Provider | null {
  const model = process.env.LLM_MODEL
  if (process.env.GROQ_API_KEY)
    return {
      key: process.env.GROQ_API_KEY,
      // Llama 3.3 70B: fast (~240ms) and stable. NOTE: we previously defaulted
      // to llama-4-scout and Groq removed it from the account within days —
      // hosted model IDs disappear without warning, which is why fallbackModels
      // exists below. Override with LLM_MODEL.
      baseUrl: 'https://api.groq.com/openai/v1',
      model: model || 'llama-3.3-70b-versatile',
      name: 'groq',
      fallbackModels: ['qwen/qwen3.6-27b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'],
    }
  if (process.env.XAI_API_KEY)
    return {
      key: process.env.XAI_API_KEY,
      baseUrl: 'https://api.x.ai/v1',
      model: model || 'grok-2-latest',
      name: 'xai',
    }
  if (process.env.OPENAI_API_KEY)
    return {
      key: process.env.OPENAI_API_KEY,
      baseUrl: 'https://api.openai.com/v1',
      model: model || 'gpt-4o-mini',
      name: 'openai',
    }
  if (process.env.LLM_API_KEY && process.env.LLM_BASE_URL)
    return {
      key: process.env.LLM_API_KEY,
      baseUrl: process.env.LLM_BASE_URL.replace(/\/$/, ''),
      model: model || 'gpt-4o-mini',
      name: 'custom',
    }
  return null
}

const provider = resolveOpenAICompat()

/** True if any brain is configured. */
export const llmEnabled = !!provider || geminiEnabled
/** Which provider is active (for diagnostics). */
export const llmProvider = provider?.name || (geminiEnabled ? 'gemini' : 'none')

export interface ChatOpts {
  system: string
  messages: ChatMsg[]
  maxTokens?: number
  temperature?: number
  /** Live web search — only Gemini honors this; ignored by other providers. */
  search?: boolean
  /** OpenAI-style tool definitions, so the model can decide to ACT. */
  tools?: unknown[]
  /**
   * When every model call made for this request must have finished (epoch ms).
   * Shared across retries and fallbacks; defaults to LLM_BUDGET_MS from now.
   */
  deadline?: number
}

/** What the model wants Sentinel to do on the machine. */
export interface ToolCall {
  name: string
  /** null means the provider supplied malformed or truncated arguments, not {}. */
  args: Record<string, unknown> | null
}

export interface ChatResult {
  text: string | null
  toolCall: ToolCall | null
}

type CallOutcome =
  | { ok: true; result: ChatResult }
  /**
   * 'empty'     — replied with neither text nor a tool call.
   * 'model-gone'— retired model; a different one will work.
   * 'busy'      — rate limited or a server-side blip; ANOTHER MODEL MAY WORK.
   * 'error'     — bad key, malformed request; trying again is pointless.
   * 'out-of-time' — the request's budget is spent; nothing more is tried.
   */
  | { ok: false; reason: 'model-gone' | 'empty' | 'busy' | 'error' | 'out-of-time' }

/**
 * Remove a reasoning model's private thinking from what gets SPOKEN.
 *
 * Several models in the fallback chain (Qwen especially) emit a <think> block
 * of chain-of-thought before the answer. It's meant to be internal, but it
 * arrives in `content` like anything else — so without this Sentinel reads its
 * own deliberation aloud: "The user is asking for the current Prime Minister.
 * I need to respond in the persona of..."
 *
 * An unclosed block is handled too, since a reply truncated by maxTokens can
 * end mid-thought — and in that case everything present is thinking.
 */
function stripThinking(raw: string): string {
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const open = out.search(/<think>/i)
  if (open !== -1) out = out.slice(0, open)
  // Some models use these instead; same intent, same treatment.
  out = out.replace(/<\|?(?:reasoning|thought)\|?>[\s\S]*?<\/\|?(?:reasoning|thought)\|?>/gi, '')
  return out.trim()
}

async function callModel(p: Provider, model: string, opts: ChatOpts): Promise<CallOutcome> {
  const messages = [
    { role: 'system', content: opts.system },
    ...opts.messages.map((m) => ({ role: m.role, content: m.content })),
  ]
  // A provider that accepts the connection and then stalls must not be waited
  // on forever: each call has its own cap, inside the request's shared budget.
  const signal = callSignal(opts.deadline, LLM_CALL_TIMEOUT_MS)
  if (!signal) return { ok: false, reason: 'out-of-time' }
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: opts.maxTokens ?? 400,
        temperature: opts.temperature ?? 0.85,
        ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      }),
    })
    if (!res.ok) {
      // 404 / "model_not_found" => this model was retired; try the next one.
      const body = await res.text().catch(() => '')
      const modelGone = res.status === 404 || /model_not_found|does not exist/i.test(body)
      // A rate limit or a 5xx says "not this model, not right now" — it does
      // NOT say the request was bad. Treating those as fatal was why a single
      // busy moment surfaced as "my thinking's running slow" while three
      // perfectly good fallback models sat untried.
      const busy = res.status === 429 || res.status >= 500
      if (modelGone) console.error(`[sentinel] model "${model}" unavailable — falling back`)
      else if (busy) console.error(`[sentinel] model "${model}" busy (${res.status}) — falling back`)
      return { ok: false, reason: modelGone ? 'model-gone' : busy ? 'busy' : 'error' }
    }
    const data = await res.json()
    const msg = data?.choices?.[0]?.message
    const text = stripThinking(typeof msg?.content === 'string' ? msg.content : '')

    // The model may answer, act, or both.
    let toolCall: ToolCall | null = null
    const raw = msg?.tool_calls?.[0]
    if (raw?.function?.name) {
      let args: ToolCall['args'] = null
      try {
        const parsed = JSON.parse(raw.function.arguments)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && data.choices[0].finish_reason !== 'length') args = parsed
      } catch {
        // Preserve the parse failure. Treating it as {} could run a no-arg task.
      }
      toolCall = { name: raw.function.name, args }
    }

    if (!text && !toolCall) return { ok: false, reason: 'empty' }
    return { ok: true, result: { text: text || null, toolCall } }
  } catch {
    // A thrown fetch is a network blip or a call that ran out its clock, not a
    // bad request — worth another model (while there is time for one) rather
    // than an immediate apology to the user.
    if (signal.aborted) console.error(`[sentinel] model "${model}" did not answer in time — falling back`)
    return { ok: false, reason: 'busy' }
  }
}

async function openAICompatChat(p: Provider, opts: ChatOpts): Promise<ChatResult | null> {
  // Primary model, then any fallbacks — a retired model must never silently
  // take the assistant offline.
  for (const model of [p.model, ...(p.fallbackModels ?? [])]) {
    let r = await callModel(p, model, opts)

    // Models intermittently return NOTHING when tools are attached. It's usually
    // a one-off, so try the exact same call once more before giving up the tool
    // call — losing the action ("open Chrome" becoming just chatter) is worse
    // than a second's wait.
    if (!r.ok && r.reason === 'empty' && opts.tools?.length) {
      r = await callModel(p, model, opts)
    }

    // Still empty with tools attached — ask again without them, so an ordinary
    // question at least gets a spoken answer instead of an error.
    if (!r.ok && r.reason === 'empty' && opts.tools?.length) {
      r = await callModel(p, model, { ...opts, tools: undefined })
    }

    if (r.ok) return r.result
    // Keep walking the chain while another model might succeed. Only a genuine
    // client error (bad key, malformed request) is worth stopping for, since
    // every model would reject that one identically. And once the budget is
    // spent, a slow answer is no better than none: stop and say so.
    if (r.reason === 'error' || r.reason === 'out-of-time') return null
  }
  return null
}

/**
 * Full result from the active brain: what to say, and optionally what to DO.
 * Only OpenAI-compatible providers support tools; Gemini falls back to text.
 */
export async function llmChatRich(input: ChatOpts): Promise<ChatResult | null> {
  // One budget for the whole chain, so an unreachable provider costs the
  // caller seconds — not a timeout per model, per retry.
  const opts: ChatOpts = { ...input, deadline: input.deadline ?? deadlineIn(LLM_BUDGET_MS) }
  if (provider) {
    const out = await openAICompatChat(provider, opts)
    if (out) return out
    // If the primary provider failed and Gemini is also set, fall through.
  }
  if (geminiEnabled) {
    const text = await geminiGenerate(opts)
    return text ? { text, toolCall: null } : null
  }
  return null
}

/** Generate a reply from the active brain. Returns text, or null on failure. */
export async function llmChat(opts: ChatOpts): Promise<string | null> {
  const r = await llmChatRich(opts)
  return r?.text ?? null
}
