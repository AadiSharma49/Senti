import type { ChildProcess } from 'node:child_process'

/** Reserved exit status, emitted only after the injector reaches EOF and releases keys. */
export const INJECTOR_DRAINED = 23

/** EOF is the acknowledgment protocol: PowerShell consumes all preceding commands
 * and releases any remaining keys before exiting normally. Neither stdin 'finish'
 * nor attempting to kill the child proves that the injector quiesced cleanly. */
export function drainInjector(child: ChildProcess, release: () => void): Promise<boolean> {
  return new Promise(resolve => {
    const finish = (safe: boolean) => {
      child.off('close', onClose)
      clearTimeout(timeout)
      resolve(safe)
    }
    let released = true
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(released && code === INJECTOR_DRAINED && signal === null)
    }
    const timeout = setTimeout(() => {
      // Stop listening first: a close from kill cannot count as a clean drain.
      finish(false)
      try { child.kill() } catch { /* a failed drain is never an acknowledgment */ }
    }, 4000)
    child.once('close', onClose)
    try { release() } catch { released = false }
    try { child.stdin?.end() } catch { released = false }
  })
}
