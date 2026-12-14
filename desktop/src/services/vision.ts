import { api } from './api'
import { deviceLang } from './greetingService'
import { useSettingsStore } from '../state/settingsStore'

/**
 * "Have a look at this and help me."
 *
 * Grabs ONE frame of the screen at the moment you asked (`look_at_screen`,
 * gated by `permissions.seeScreen`) and sends it to be described. The image is
 * used for this single answer and never stored. (Continuous background screen
 * context is a separate, default-off `watchScreen` toggle in Settings.)
 */
const VISION_PATH = '/api/device/vision'

export async function lookAtScreen(question: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string; revoked?: true; cancelled?: true }> {
  const cancelled = () => ({ ok: false, text: 'The voice request ended before screen analysis could finish.', cancelled: true as const })
  const revoked = () => ({ ok: false, text: 'Permission to look at your screen is off.', revoked: true as const })
  if (signal?.aborted) return cancelled()
  if (!useSettingsStore.getState().permissions.seeScreen) return revoked()
  let invalidated = false
  const unsubscribe = useSettingsStore.subscribe(state => {
    if (!state.permissions.seeScreen) invalidated = true
  })
  try {
    const image = await window.senti?.screenshotGrab?.()
    if (signal?.aborted) return cancelled()
    if (invalidated) return revoked()
    if (!image) return { ok: false, text: "I couldn't get a look at your screen just now." }

    const res = await api<{ reply?: string; degraded?: boolean }>(VISION_PATH, {
      method: 'POST',
      body: { image, question, language: deviceLang() },
    })
    if (signal?.aborted) return cancelled()
    if (invalidated) return revoked()

    if (!res.ok || !res.data?.reply) {
      // Looking is done on the server, so there is nothing to look with offline.
      return { ok: false, text: res.status === 0
        ? "I can't look at your screen while I'm offline."
        : res.status === 429
        ? "I'm looking at too much at once — give me a second and ask again."
        : "I had a look but couldn't make sense of it just now." }
    }
    if (res.data?.degraded === true) return { ok: false, text: "I had a look but couldn't make sense of it just now." }
    return { ok: true, text: res.data.reply }
  } finally {
    unsubscribe()
  }
}
