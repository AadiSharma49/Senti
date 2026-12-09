import { create } from 'zustand'
import {
  createInitialUpdateSnapshot,
  DEFAULT_DEFER_MS,
  type UpdateApplyResult,
  type UpdateSnapshot,
} from '../../../shared/updateTypes'

export const FALLBACK_APP_VERSION = '0.2.0'

interface UpdateStoreState {
  snapshot: UpdateSnapshot
  setSnapshot: (snapshot: UpdateSnapshot) => void
  init: () => () => void
  checkForUpdates: () => Promise<UpdateSnapshot>
  /**
   * `shownVersion` is the staged version on the button that was clicked. Main
   * refuses to install anything else, so a restart can never run an installer
   * other than the one the user was looking at.
   */
  applyUpdate: (shownVersion?: string | null) => Promise<UpdateApplyResult>
  deferUpdate: (durationMs?: number) => Promise<UpdateSnapshot>
  reset: () => void
}

function isValidSnapshot(val: unknown): val is UpdateSnapshot {
  return Boolean(
    val &&
      typeof val === 'object' &&
      typeof (val as UpdateSnapshot).status === 'string' &&
      typeof (val as UpdateSnapshot).currentVersion === 'string'
  )
}

let stateSeq = 0

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  snapshot: createInitialUpdateSnapshot(FALLBACK_APP_VERSION),

  setSnapshot: (snapshot) => {
    stateSeq++
    set({ snapshot })
  },

  init: () => {
    let alive = true
    const initSeq = stateSeq
    const off = window.senti?.onUpdateState?.((next) => {
      if (alive && isValidSnapshot(next)) {
        stateSeq++
        set({ snapshot: next })
      }
    })

    if (typeof window.senti?.updateGetState === 'function') {
      void window.senti
        .updateGetState()
        .then((next) => {
          if (alive && stateSeq === initSeq && isValidSnapshot(next)) {
            stateSeq++
            set({ snapshot: next })
          }
        })
        .catch(() => {
          // keep current snapshot
        })
    }

    return () => {
      alive = false
      off?.()
    }
  },

  checkForUpdates: async () => {
    const bridge = window.senti?.updateCheck
    if (typeof bridge !== 'function') {
      const current = get().snapshot
      const next: UpdateSnapshot = {
        ...current,
        status: 'up-to-date',
        lastCheckedAt: Date.now(),
        error: null,
      }
      stateSeq++
      set({ snapshot: next })
      return next
    }

    stateSeq++
    set({
      snapshot: {
        ...get().snapshot,
        status: 'checking',
        error: null,
      },
    })

    try {
      const next = await bridge()
      if (isValidSnapshot(next)) {
        stateSeq++
        set({ snapshot: next })
        return next
      }
    } catch {
      const failed: UpdateSnapshot = {
        ...get().snapshot,
        status: 'error',
        error: {
          code: 'network-error',
          message: 'Could not reach the update service. Your current version is unaffected.',
          occurredAt: Date.now(),
        },
      }
      stateSeq++
      set({ snapshot: failed })
      return failed
    }
    return get().snapshot
  },

  applyUpdate: async (shownVersion) => {
    const bridge = window.senti?.updateApply
    if (typeof bridge !== 'function') {
      return {
        ok: false,
        error: {
          code: 'apply-failed',
          message: 'Installing updates is available only in the Sentinel desktop app.',
          occurredAt: Date.now(),
        },
      }
    }

    const res = await bridge(shownVersion ?? get().snapshot.stagedVersion ?? undefined)
    if (res?.stagedVersionChanged) {
      // Nothing was installed, and main has already pushed the snapshot naming
      // the installer that is staged now; keep showing that, not an error.
      return res
    }
    if (!res?.ok && res?.error) {
      stateSeq++
      set({
        snapshot: {
          ...get().snapshot,
          status: 'error',
          error: res.error,
          promptVisible: false,
        },
      })
    }
    return res
  },

  deferUpdate: async (durationMs) => {
    const current = get().snapshot
    // "Later" always refers to the staged installer the prompt is offering.
    const version = current.stagedVersion ?? current.availableVersion
    const ms =
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? Math.floor(durationMs)
        : DEFAULT_DEFER_MS

    // Immediately hide the prompt so deferral feels instant and never re-flashes.
    if (version) {
      stateSeq++
      set({
        snapshot: {
          ...current,
          promptVisible: false,
          deferredVersion: version,
          deferredUntil: Date.now() + ms,
        },
      })
    }

    const bridge = window.senti?.updateDefer
    if (typeof bridge === 'function') {
      try {
        const next = await bridge(durationMs)
        if (isValidSnapshot(next)) {
          stateSeq++
          set({ snapshot: next })
          return next
        }
      } catch {
        // keep optimistic deferral
      }
    }
    return get().snapshot
  },

  reset: () => {
    stateSeq++
    set({ snapshot: createInitialUpdateSnapshot(FALLBACK_APP_VERSION) })
  },
}))
