import { NO_FOCUS, validFocusState } from '../../../shared/focusTypes'
import { useSettingsStore } from '../state/settingsStore'

/**
 * Focus mode in the renderer.
 *
 * The main process watches the foreground window and pushes each change here;
 * this service copies it into the settings store, where every automatic
 * action already asks whether it may proceed. Nothing is detected twice and
 * nothing polls from this side — without the desktop bridge there is simply
 * no focus mode to report.
 */

let listening: (() => void) | null = null

/** Mirror main's focus state. Returns the unsubscribe. */
export function startFocusMode(): () => void {
  if (listening) return listening
  const bridge = globalThis.window?.senti
  const apply = (state: unknown) => useSettingsStore.getState().setFocusMode(validFocusState(state))
  let stop = () => {}
  try {
    apply(bridge?.focusState?.() ?? null)
    stop = bridge?.onFocusState?.(apply) ?? (() => {})
  } catch {
    apply(null)
  }
  listening = () => {
    stop()
    listening = null
    useSettingsStore.getState().setFocusMode({ ...NO_FOCUS })
  }
  return listening
}
