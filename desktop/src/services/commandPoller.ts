import { api } from './api'
import { runRemoteAction } from './actions'
import { useActionConfirmStore } from '../state/actionConfirmStore'
import { useWakeStore } from '../state/wakeStore'

/**
 * Remote control, pull-style.
 *
 * Your PC is behind NAT so nothing can push to it. Instead Senti polls for
 * commands you queued from your phone, runs them through the SAME permission
 * dial a spoken command goes through, and reports the real outcome back so the
 * phone shows what actually happened — not just "sent".
 */
const COMMANDS_PATH = '/api/device/commands'
const POLL_MS = 6000

interface RemoteCommand {
  id: string
  action: string
  args: Record<string, unknown>
}

interface PollGeneration {
  controller: AbortController
  timer: number
  busy: boolean
  linkage: number
  hud?: { state: 'working' | 'speaking'; detail: string }
}

let active: PollGeneration | null = null
let linkage = 0
// A dispatched OS operation cannot always be interrupted. Wait for its outcome
// before a restart may take more work, so the same command isn't dispatched twice.
let executing = false
// Retry failed acknowledgements before taking more work. Keep no action arguments.
let receipt: { id: string; ok: boolean; result: string } | null = null

async function acknowledge(): Promise<boolean> {
  const sent = receipt
  if (!sent) return true
  const res = await api(COMMANDS_PATH, { method: 'PATCH', body: sent })
  if (res.ok && receipt === sent) receipt = null
  return res.ok
}

function setRemoteHud(gen: PollGeneration, state: 'working' | 'speaking', detail: string): void {
  gen.hud = { state, detail }
  useWakeStore.setState(gen.hud)
  if (state !== 'working' || gen.controller.signal.aborted) return
  try {
    void window.senti?.hudShow?.()
  } catch {
    // No bridge outside Electron.
  }
}

function clearRemoteHud(gen: PollGeneration): void {
  const hud = gen.hud
  gen.hud = undefined
  const wake = useWakeStore.getState()
  if (!hud || wake.state !== hud.state || wake.detail !== hud.detail) return
  useWakeStore.setState({ state: 'listening', detail: '' })
  if (useActionConfirmStore.getState().pending) return
  try {
    void window.senti?.hudHide?.()
  } catch {
    // No bridge outside Electron.
  }
}

function holdResult(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, 1800)
    signal.addEventListener('abort', finish, { once: true })
  })
}

async function poll(gen: PollGeneration): Promise<void> {
  const { signal } = gen.controller
  if (gen.busy || executing || signal.aborted) return
  gen.busy = true
  try {
    if (!await acknowledge() || signal.aborted) return
    const res = await api<{ commands?: RemoteCommand[] }>(COMMANDS_PATH)
    // Main's network request can still complete after stop. Its answer belongs
    // only to the generation that requested it, never to a new link or start.
    if (!res.ok || signal.aborted) return
    const commands = res.data?.commands ?? []

    const seen = new Set<string>()
    for (const cmd of commands) {
      if (signal.aborted) break
      if (!cmd?.id || seen.has(cmd.id)) continue
      seen.add(cmd.id)
      setRemoteHud(gen, 'working', 'From your phone…')
      if (signal.aborted) break

      let result = 'That failed on the PC.'
      let ok = false
      executing = true
      try {
        const outcome = await runRemoteAction({ name: cmd.action, args: cmd.args }, signal)
        result = outcome.text ?? 'Done.'
        ok = outcome.status === 'executed'
      } catch {
        // Unexpected renderer failure; never report a successful operation.
      } finally {
        executing = false
      }
      // A stop can retain a receipt for this pairing, but never send a result
      // from the old pairing using newly installed credentials.
      if (gen.linkage === linkage) receipt = { id: cmd.id, ok, result }
      if (signal.aborted) break
      let acknowledged = false
      try { acknowledged = await acknowledge() } catch { /* keep the receipt and retry */ }
      if (signal.aborted) break

      setRemoteHud(gen, 'speaking', result)
      if (signal.aborted) break
      await holdResult(signal)
      clearRemoteHud(gen)
      if (!acknowledged) break // never execute another command while this receipt is pending
    }
  } catch {
    // Offline or unlinked — just try again next tick.
  } finally {
    gen.busy = false
  }
}

export function startCommandPolling(): void {
  if (active) return
  const gen: PollGeneration = {
    controller: new AbortController(),
    timer: window.setInterval(() => void poll(gen), POLL_MS),
    busy: false,
    linkage,
  }
  active = gen
  // Let a StrictMode trial mount clean up before sending any requests.
  void Promise.resolve().then(() => poll(gen))
}

export function stopCommandPolling({ discardReceipt = false } = {}): void {
  if (discardReceipt) {
    linkage++
    receipt = null
  }
  const gen = active
  active = null
  if (!gen) return
  clearInterval(gen.timer)
  gen.controller.abort()
  clearRemoteHud(gen)
}
