import { create } from 'zustand'

/**
 * Interactive confirmation queue for state-changing desktop actions.
 *
 * When `confirmActions` is enabled in Settings (or an action requests explicit
 * user approval), requests queue here one at a time, surface the Sentinel HUD in
 * interactive mode so clicks reach the dialog, and fail shut (deny) on Cancel,
 * Escape, or timeout.
 */

export const ACTION_CONFIRM_TIMEOUT_MS = 30_000

export interface ActionConfirmationRequest {
  action: string
  label: string
  target: string
  summary: string
  source: 'voice' | 'remote'
  permissionKey: string | null
}

export interface PendingActionConfirmation extends ActionConfirmationRequest {
  id: string
  createdAt: number
}

export type ActionConfirmer = (req: ActionConfirmationRequest) => Promise<boolean> | boolean

interface InternalQueuedItem {
  item: PendingActionConfirmation
  resolve: (approved: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

interface ActionConfirmState {
  pending: PendingActionConfirmation | null
  queueLength: number
  approveCurrent: () => void
  denyCurrent: () => void
  resetConfirmations: () => void
}

const internalQueue: InternalQueuedItem[] = []
let customConfirmer: ActionConfirmer | null = null
let confirmSeq = 0

function syncStoreState(set: (partial: Partial<ActionConfirmState>) => void): void {
  const head = internalQueue[0]?.item ?? null
  set({ pending: head, queueLength: internalQueue.length })
  try {
    if (head) {
      void window.senti?.hudShow?.()
      void window.senti?.setHudInteractive?.(true)
    } else {
      void window.senti?.setHudInteractive?.(false)
    }
  } catch {
    // outside Electron
  }
}

function settleHead(approved: boolean, set: (partial: Partial<ActionConfirmState>) => void): void {
  const current = internalQueue.shift()
  if (!current) return
  clearTimeout(current.timer)
  syncStoreState(set)
  current.resolve(approved)
}

export const useActionConfirmStore = create<ActionConfirmState>((set) => ({
  pending: null,
  queueLength: 0,

  approveCurrent: () => {
    settleHead(true, set)
  },

  denyCurrent: () => {
    settleHead(false, set)
  },

  resetConfirmations: () => {
    while (internalQueue.length > 0) {
      const entry = internalQueue.shift()!
      clearTimeout(entry.timer)
      entry.resolve(false)
    }
    syncStoreState(set)
  },
}))

/** Install or clear a custom confirmer (used in unit tests). */
export function setActionConfirmer(confirmer: ActionConfirmer | null): void {
  customConfirmer = confirmer
}

export async function requestActionConfirmation(req: ActionConfirmationRequest): Promise<boolean> {
  if (customConfirmer) {
    try {
      return (await customConfirmer(req)) === true
    } catch {
      return false
    }
  }

  return new Promise<boolean>((resolve) => {
    confirmSeq = (confirmSeq + 1) % 1_000_000
    const createdAt = Date.now()
    const item: PendingActionConfirmation = {
      ...req,
      id: `confirm-${createdAt.toString(36)}-${confirmSeq.toString(36)}`,
      createdAt,
    }

    const timer = setTimeout(() => {
      const idx = internalQueue.findIndex((q) => q.item.id === item.id)
      if (idx === -1) return
      const [expired] = internalQueue.splice(idx, 1)
      useActionConfirmStore.setState({
        pending: internalQueue[0]?.item ?? null,
        queueLength: internalQueue.length,
      })
      if (internalQueue.length === 0) {
        try {
          void window.senti?.setHudInteractive?.(false)
        } catch {
          // ignore
        }
      }
      expired.resolve(false)
    }, ACTION_CONFIRM_TIMEOUT_MS)

    internalQueue.push({ item, resolve, timer })
    useActionConfirmStore.setState({
      pending: internalQueue[0]?.item ?? null,
      queueLength: internalQueue.length,
    })
    try {
      void window.senti?.hudShow?.()
      void window.senti?.setHudInteractive?.(true)
    } catch {
      // outside Electron
    }
  })
}
