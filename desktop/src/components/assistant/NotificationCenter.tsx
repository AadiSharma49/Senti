import React, { useEffect, useMemo, useRef } from 'react'
import { useActionConfirmStore } from '../../state/actionConfirmStore'
import {
  isNotificationSuppressed,
  selectUnreadCount,
  selectVisibleNotifications,
  useNotificationStore,
} from '../../state/notificationStore'
import { useQuickCommandStore } from '../../state/quickCommandStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'
import { useWakeStore } from '../../state/wakeStore'
import NotificationCenterPanel from '../common/NotificationCenterPanel'
import { useMinuteTick } from '../common/useMinuteTick'

/**
 * Unified HUD Notification Center.
 *
 * Replaces scattered HUD banners/toasts with a single unobtrusive pill in the
 * bottom-right corner that expands into the unified Notification Center panel.
 * Stays completely suppressed during quiet hours, focus mode (including while
 * the initial focus probe is pending), active voice turns, action confirmations,
 * quick-command palette interactions, and while the Control Center is open.
 */
export default function NotificationCenter() {
  const items = useNotificationStore((s) => s.items)
  const panelOpen = useNotificationStore((s) => s.panelOpen)
  const setPanelOpen = useNotificationStore((s) => s.setPanelOpen)

  const quietHours = useSettingsStore((s) => s.quietHours)
  const focusMode = useSettingsStore((s) => s.focusMode)
  const wakeState = useWakeStore((s) => s.state)
  const wakeTalking = useWakeStore((s) => s.talking)
  const wakeHidden = useWakeStore((s) => s.hidden)
  const pendingConfirm = useActionConfirmStore((s) => s.pending)
  const quickCommandOpen = useQuickCommandStore((s) => s.open)
  const settingsOpen = useUiStore((s) => s.settingsOpen)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)

  const hasUndismissed = useMemo(() => items.some((item) => !item.dismissed), [items])
  useMinuteTick(quietHours.enabled && hasUndismissed)

  useEffect(() => {
    if (settingsOpen && panelOpen) {
      setPanelOpen(false)
    }
  }, [settingsOpen, panelOpen, setPanelOpen])

  const nowMs = Date.now()
  const scope = { quietHours, focusMode }
  const suppressed = isNotificationSuppressed(scope, new Date(nowMs))
  const visibleItems = selectVisibleNotifications(items, scope, nowMs)
  const unreadCount = selectUnreadCount(items, scope, nowMs)

  const midVoiceTurn =
    wakeTalking || wakeState === 'heard' || wakeState === 'working' || wakeState === 'speaking'
  const hudBlocked =
    suppressed ||
    settingsOpen ||
    midVoiceTurn ||
    Boolean(wakeHidden) ||
    Boolean(pendingConfirm) ||
    quickCommandOpen

  const active = !hudBlocked && (visibleItems.length > 0 || panelOpen)

  useEffect(() => {
    if (!active) return
    try {
      void window.senti?.setHudInteractive?.(true)
    } catch {
      // outside Electron
    }
    return () => {
      if (!useActionConfirmStore.getState().pending && !useQuickCommandStore.getState().open) {
        try {
          void window.senti?.setHudInteractive?.(false)
          if (!useWakeStore.getState().talking) {
            void window.senti?.hudHide?.()
          }
        } catch {
          // outside Electron
        }
      }
    }
  }, [active])

  useEffect(() => {
    if (!active || !panelOpen) return
    const opener =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
    closeRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPanelOpen(false)
        requestAnimationFrame(() => {
          if (triggerRef.current) triggerRef.current.focus()
          else opener?.focus()
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [active, panelOpen, setPanelOpen])

  if (!active) return null

  const latest = visibleItems.find((item) => !item.read) ?? visibleItems[0]

  return (
    <div
      data-testid="notification-center-hud"
      className={`fixed bottom-4 right-4 z-[70] ${panelOpen ? 'w-full max-w-md' : 'max-w-sm'}`}
      style={{ pointerEvents: 'auto' }}
    >
      {panelOpen ? (
        <NotificationCenterPanel
          variant="hud"
          closeButtonRef={closeRef}
          onClose={() => {
            setPanelOpen(false)
            requestAnimationFrame(() => triggerRef.current?.focus())
          }}
        />
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setPanelOpen(true)}
          aria-expanded="false"
          aria-controls="senti-notification-center-panel"
          data-testid="notification-center-trigger"
          className="ds-shell flex items-center gap-3 px-4 py-2.5 text-left text-primary backdrop-blur-md transition hover:border-line-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span
            aria-hidden="true"
            className={`flex h-2.5 w-2.5 shrink-0 rounded-full ${
              unreadCount > 0 ? 'bg-accent shadow-[0_0_10px_rgba(240,164,41,0.65)]' : 'bg-line-strong'
            }`}
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-xs font-semibold text-primary">
              <span>Notifications</span>
              <span
                data-testid="notification-unread-badge"
                className={`ds-badge ${unreadCount > 0 ? 'ds-badge-accent' : 'ds-badge-neutral'}`}
              >
                {unreadCount > 0 ? `${unreadCount} unread` : `${visibleItems.length}`}
              </span>
            </span>
            {latest && (
              <span
                data-testid="notification-trigger-preview"
                className="mt-0.5 block truncate text-[11px] text-secondary"
              >
                {latest.title}
              </span>
            )}
          </span>
        </button>
      )}
    </div>
  )
}
