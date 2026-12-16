import { create } from 'zustand'
import type { ActionSource } from '../services/actionConsent'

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
  source: ActionSource
  permissionKey: string | null
}

export interface PendingActionConfirmation extends ActionConfirmationRequest {
  id: string
  createdAt: number
}

export type ActionConfirmer = (req: ActionConfirmationRequest) => Promise<boolean> | boolean

interface InternalQueuedItem {
  item: PendingActionConfirmation
  finish: (approved: boolean) => void
}

interface ActionConfirmState {
  pending: PendingActionConfirmation | null
  queueLength: number
  approveCurrent: (id: string) => void
  denyCurrent: (id: string) => void
  resetConfirmations: () => void
}

const internalQueue: InternalQueuedItem[] = []
let customConfirmer: ActionConfirmer | null = null
let confirmSeq = 0

function syncStoreState(set: (partial: Partial<ActionConfirmState>) => void): void {
  set({ pending: internalQueue[0]?.item ?? null, queueLength: internalQueue.length })
  try {
    if (internalQueue[0]) {
      void window.senti?.hudShow?.()
      void window.senti?.setHudInteractive?.(true)
    } else {
      void window.senti?.setHudInteractive?.(false)
    }
  } catch {
    // outside Electron
  }
}

function settleAt(index: number, approved: boolean, set: (partial: Partial<ActionConfirmState>) => void): void {
  if (index < 0) return
  const [entry] = internalQueue.splice(index, 1)
  entry.finish(approved)
  syncStoreState(set)
}

function settleHead(id: string, approved: boolean, set: (partial: Partial<ActionConfirmState>) => void): void {
  // An event from a dismissed or expired prompt cannot decide its successor.
  if (internalQueue[0]?.item.id === id) settleAt(0, approved, set)
}

export const useActionConfirmStore = create<ActionConfirmState>((set) => ({
  pending: null,
  queueLength: 0,

  approveCurrent: (id) => {
    settleHead(id, true, set)
  },

  denyCurrent: (id) => {
    settleHead(id, false, set)
  },

  resetConfirmations: () => {
    for (const entry of internalQueue.splice(0)) entry.finish(false)
    syncStoreState(set)
  },
}))

/** Install or clear a custom confirmer (used in unit tests). */
export function setActionConfirmer(confirmer: ActionConfirmer | null): void {
  customConfirmer = confirmer
}

export async function requestActionConfirmation(req: ActionConfirmationRequest, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  const confirmer = customConfirmer
  if (confirmer) {
    return new Promise<boolean>((resolve) => {
      const finish = (approved: boolean) => {
        signal?.removeEventListener('abort', cancel)
        resolve(approved)
      }
      const cancel = () => finish(false)
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        void Promise.resolve(confirmer(req)).then(value => finish(value === true), cancel)
      } catch {
        cancel()
      }
    })
  }

  return new Promise<boolean>((resolve) => {
    confirmSeq = (confirmSeq + 1) % 1_000_000
    const createdAt = Date.now()
    const item: PendingActionConfirmation = {
      ...req,
      id: `confirm-${createdAt.toString(36)}-${confirmSeq.toString(36)}`,
      createdAt,
    }

    const cancel = (): void => settleAt(internalQueue.indexOf(entry), false, useActionConfirmStore.setState)
    const timer = setTimeout(cancel, ACTION_CONFIRM_TIMEOUT_MS)
    const entry: InternalQueuedItem = {
      item,
      finish: (approved: boolean) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        resolve(approved)
      },
    }
    signal?.addEventListener('abort', cancel, { once: true })
    internalQueue.push(entry)
    syncStoreState(useActionConfirmStore.setState)
  })
}
