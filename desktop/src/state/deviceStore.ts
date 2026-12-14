import { create } from 'zustand'
import { apiBase, saveServerOrigin } from '../config'
import { isLinked, saveToken, clearToken } from '../services/api'
import type { ServerConfigResult } from '../vite-env'

/**
 * deviceStore — whether this machine is linked to a Senti account.
 *
 * It deliberately does NOT hold the pairing token. That token is a bearer
 * credential for the account's device API; it used to sit in localStorage where
 * any renderer script or an open DevTools could lift it. It now lives only in
 * the Electron main process, encrypted by the OS keystore, and the renderer can
 * never read it back — it can only ask whether one exists.
 */
export interface DeviceStore {
  linked: boolean
  /** True until we've asked main whether a token exists. */
  loading: boolean
  changingServer: boolean

  refresh: () => Promise<void>
  /** Store a pairing token. Returns false if the OS keystore refused it. */
  link: (token: string) => Promise<boolean>
  unlink: () => Promise<void>
  changeServerOrigin: (url: string) => Promise<ServerConfigResult>
}

// A slow startup check must not restore an older link after a token change.
let revision = 0

export const useDeviceStore = create<DeviceStore>((set, get) => ({
  linked: false,
  loading: true,
  changingServer: false,

  refresh: async () => {
    const current = revision
    const linked = await isLinked()
    if (current === revision) set({ linked, loading: false })
  },

  link: async (token) => {
    if (get().changingServer) return false
    const current = ++revision
    // Replacing a token invalidates work authorized under the old pairing.
    set({ linked: false, loading: false })
    const ok = await saveToken(token.trim())
    if (current !== revision) return false
    set({ linked: ok })
    return ok
  },

  unlink: async () => {
    revision++
    // Revoke renderer authorization before waiting for the keystore IPC.
    set({ linked: false, loading: false })
    await clearToken()
  },

  changeServerOrigin: async (url) => {
    const previous = apiBase()
    if (get().changingServer) {
      return { ok: false, baseUrl: previous, override: '', unlinked: false, error: 'A server change is already in progress.' }
    }
    // Main may drop the credential before replying to the renderer. Suspend
    // remote commands until we know whether the same pairing is still valid.
    set({ changingServer: true })
    const forgetLink = () => {
      revision++
      set({ linked: false, loading: false })
    }
    try {
      const result = await saveServerOrigin(url)
      if (result.ok && (result.unlinked || result.baseUrl !== previous)) forgetLink()
      return result
    } catch (error) {
      forgetLink()
      throw error
    } finally {
      set({ changingServer: false })
    }
  },
}))

// Ask main once at startup.
void useDeviceStore.getState().refresh()
