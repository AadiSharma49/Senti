import React, { useMemo, useState } from 'react'
import {
  DEFAULT_SNOOZE_MS,
  NOTIFICATION_TYPE_LABELS,
  type NotificationItem,
  type NotificationType,
} from '../../../../shared/notificationTypes'
import {
  isNotificationSuppressed,
  notificationSuppressionReasons,
  selectHeldNotifications,
  selectSnoozedNotifications,
  selectUnreadCount,
  selectVisibleNotifications,
  useNotificationStore,
} from '../../state/notificationStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useUpdateStore } from '../../state/updateStore'
import { useMinuteTick } from './useMinuteTick'

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
})

const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

function formatTimestamp(ts: number, nowMs: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const now = new Date(nowMs)
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay ? TIME_FORMAT.format(d) : DATE_TIME_FORMAT.format(d)
}

function typeBadgeMeta(item: NotificationItem): { label: string; badgeClass: string; dotClass: string } {
  if (item.type === 'update') {
    if (item.meta?.updateReady) {
      return {
        label: 'Update ready',
        badgeClass: 'ds-badge-success',
        dotClass: 'bg-status-success',
      }
    }
    return {
      label: 'Update',
      badgeClass: 'ds-badge-accent',
      dotClass: 'bg-accent',
    }
  }
  if (item.type === 'reminder') {
    const kind = item.meta?.reminderKind
    const label = kind === 'timer' ? 'Timer' : kind === 'alarm' ? 'Alarm' : NOTIFICATION_TYPE_LABELS.reminder
    return {
      label,
      badgeClass: 'ds-badge-warning',
      dotClass: 'bg-status-warning',
    }
  }
  if (item.type === 'daily-briefing') {
    return {
      label: NOTIFICATION_TYPE_LABELS['daily-briefing'],
      badgeClass: 'ds-badge-accent',
      dotClass: 'bg-accent',
    }
  }
  return {
    label: NOTIFICATION_TYPE_LABELS['proactive-nudge'],
    badgeClass: 'ds-badge-neutral',
    dotClass: 'bg-line-strong',
  }
}

export interface NotificationCenterPanelProps {
  variant: 'hud' | 'section'
  onClose?: () => void
  closeButtonRef?: React.RefObject<HTMLButtonElement>
}

export default function NotificationCenterPanel({
  variant,
  onClose,
  closeButtonRef,
}: NotificationCenterPanelProps) {
  const items = useNotificationStore((s) => s.items)
  const toggleRead = useNotificationStore((s) => s.toggleRead)
  const markAllRead = useNotificationStore((s) => s.markAllRead)
  const snooze = useNotificationStore((s) => s.snooze)
  const unsnooze = useNotificationStore((s) => s.unsnooze)
  const dismiss = useNotificationStore((s) => s.dismiss)
  const dismissAllVisible = useNotificationStore((s) => s.dismissAllVisible)

  const quietHours = useSettingsStore((s) => s.quietHours)
  const focusMode = useSettingsStore((s) => s.focusMode)
  const applyUpdate = useUpdateStore((s) => s.applyUpdate)

  const [filter, setFilter] = useState<'all' | 'unread'>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | NotificationType>('all')
  const [showSnoozed, setShowSnoozed] = useState(false)

  const hasUndismissed = useMemo(() => items.some((item) => !item.dismissed), [items])
  useMinuteTick(quietHours.enabled && hasUndismissed)

  const nowMs = Date.now()
  const nowDate = new Date(nowMs)
  const scope = { quietHours, focusMode }
  const suppressed = isNotificationSuppressed(scope, nowDate)
  const suppressionReasons = suppressed ? notificationSuppressionReasons(scope, nowDate) : []
  const visibleItems = selectVisibleNotifications(items, scope, nowMs)
  const unreadCount = selectUnreadCount(items, scope, nowMs)
  const heldItems = selectHeldNotifications(items, scope, nowMs)
  const snoozedItems = selectSnoozedNotifications(items, nowMs)

  const displayedItems = visibleItems.filter((item) => {
    if (filter === 'unread' && item.read) return false
    if (typeFilter !== 'all' && item.type !== typeFilter) return false
    return true
  })

  const headingId =
    variant === 'hud' ? 'senti-notification-center-title' : 'sentinel-notifications-title'

  const content = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            {variant === 'hud' ? (
              <h3 id={headingId} className="font-display text-sm font-semibold text-primary">
                Notification center
              </h3>
            ) : (
              <h4 id={headingId} className="section-title">
                Notification center
              </h4>
            )}
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid="notification-status-badge"
              className={`ds-badge ${
                suppressed
                  ? 'ds-badge-warning'
                  : unreadCount > 0
                    ? 'ds-badge-accent'
                    : 'ds-badge-neutral'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  suppressed
                    ? 'bg-status-warning'
                    : unreadCount > 0
                      ? 'bg-accent'
                      : 'bg-line-strong'
                }`}
              />
              {suppressed
                ? 'Suppressed'
                : unreadCount > 0
                  ? `${unreadCount} unread`
                  : visibleItems.length > 0
                    ? `${visibleItems.length} read`
                    : 'All clear'}
            </span>
          </div>
          {variant === 'section' && (
            <p className="section-sub mt-1">
              Reminders due, update notices, daily briefings, and proactive nudges in one place — paused
              together during quiet hours and focus mode.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!suppressed && unreadCount > 0 && (
            <button
              type="button"
              onClick={() => markAllRead()}
              data-testid="notification-mark-all-read"
              className="ds-btn ds-btn-secondary ds-btn-sm"
            >
              Mark all read
            </button>
          )}
          {!suppressed && visibleItems.length > 0 && (
            <button
              type="button"
              onClick={() => dismissAllVisible()}
              data-testid="notification-dismiss-all"
              className="ds-btn ds-btn-secondary ds-btn-sm"
            >
              Clear all
            </button>
          )}
          {variant === 'hud' && onClose && (
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              data-testid="notification-center-close"
              aria-label="Close notification center"
              className="ds-btn ds-btn-secondary ds-btn-sm"
            >
              Close
            </button>
          )}
        </div>
      </div>

      {suppressed ? (
        <div
          role="status"
          data-testid="notification-suppression-banner"
          className="ds-callout-warning mt-3.5 p-3.5 text-xs leading-relaxed text-primary"
        >
          <p className="font-semibold text-status-warning-ink">
            Notifications paused ({suppressionReasons.map((r) => `${r.label}: ${r.detail}`).join(' · ')})
          </p>
          <p className="mt-1 text-secondary" data-testid="notification-held-summary">
            {heldItems.length === 0
              ? 'Incoming reminders, updates, daily briefings, and proactive nudges will stay quiet until this ends.'
              : `${heldItems.length} ${heldItems.length === 1 ? 'notification is' : 'notifications are'} held and will surface once quiet hours and focus mode end.`}
          </p>
        </div>
      ) : (
        <>
          {visibleItems.length > 0 && (
            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by read state">
                <button
                  type="button"
                  aria-pressed={filter === 'all'}
                  onClick={() => setFilter('all')}
                  data-testid="notification-filter-all"
                  className={`ds-btn ds-btn-sm ${filter === 'all' ? 'ds-btn-primary' : 'ds-btn-secondary'}`}
                >
                  All ({visibleItems.length})
                </button>
                <button
                  type="button"
                  aria-pressed={filter === 'unread'}
                  onClick={() => setFilter('unread')}
                  data-testid="notification-filter-unread"
                  className={`ds-btn ds-btn-sm ${filter === 'unread' ? 'ds-btn-primary' : 'ds-btn-secondary'}`}
                >
                  Unread ({unreadCount})
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by notification type">
                {(['all', 'reminder', 'update', 'daily-briefing', 'proactive-nudge'] as const).map((t) => {
                  const count =
                    t === 'all' ? visibleItems.length : visibleItems.filter((i) => i.type === t).length
                  if (t !== 'all' && count === 0 && typeFilter !== t) return null
                  const label = t === 'all' ? 'All types' : NOTIFICATION_TYPE_LABELS[t]
                  return (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={typeFilter === t}
                      onClick={() => setTypeFilter(t)}
                      data-testid={`notification-type-filter-${t}`}
                      className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        typeFilter === t
                          ? 'border-line-accent bg-accent-soft text-accent'
                          : 'border-line-subtle bg-bg-inset text-secondary hover:text-primary'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {displayedItems.length === 0 ? (
            <div
              data-testid="notification-empty"
              className="ds-well mt-3.5 border-dashed p-4 text-xs leading-relaxed text-secondary"
            >
              {visibleItems.length === 0
                ? 'No active notifications. Due reminders, updates, daily briefings, and proactive nudges appear here.'
                : 'No notifications match the selected filter.'}
            </div>
          ) : (
            <div
              data-testid="notification-list"
              className={`mt-3.5 grid gap-2.5 ${
                variant === 'hud' ? 'max-h-[380px] overflow-y-auto pr-1' : ''
              }`}
            >
              {displayedItems.map((item) => {
                const badge = typeBadgeMeta(item)
                const canRestartUpdate =
                  item.type === 'update' &&
                  item.meta?.updateReady === true &&
                  Boolean(item.meta?.updateVersion)
                return (
                  <div
                    key={item.id}
                    data-testid="notification-item"
                    data-notification-id={item.id}
                    data-notification-type={item.type}
                    data-read={item.read ? 'true' : 'false'}
                    className={`ds-well p-3.5 transition ${
                      item.read ? 'border-line-subtle opacity-90' : 'border-line-accent'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {!item.read && (
                          <span
                            data-testid="notification-unread-dot"
                            title="Unread"
                            className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-accent"
                          >
                            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-accent" />
                            Unread
                          </span>
                        )}
                        <span className={`ds-badge ${badge.badgeClass}`}>
                          <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
                          {badge.label}
                        </span>
                        {item.meta?.subtitle && (
                          <span className="truncate font-mono text-[11px] text-muted">
                            {item.meta.subtitle}
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-muted">
                        {formatTimestamp(item.createdAt, nowMs)}
                      </span>
                    </div>

                    <p
                      data-testid="notification-item-title"
                      className="mt-2 text-sm font-semibold text-primary"
                    >
                      {item.title}
                    </p>
                    <p
                      data-testid="notification-item-body"
                      className="mt-1 text-xs leading-relaxed text-secondary"
                    >
                      {item.body}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                      {canRestartUpdate && (
                        <button
                          type="button"
                          onClick={() => void applyUpdate(item.meta?.updateVersion)}
                          data-testid="notification-apply-update"
                          className="ds-btn ds-btn-primary ds-btn-sm"
                        >
                          Restart &amp; update
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => toggleRead(item.id)}
                        data-testid="notification-toggle-read"
                        aria-label={
                          item.read ? `Mark ${item.title} as unread` : `Mark ${item.title} as read`
                        }
                        className="ds-btn ds-btn-secondary ds-btn-sm"
                      >
                        {item.read ? 'Mark unread' : 'Mark read'}
                      </button>
                      <button
                        type="button"
                        onClick={() => snooze(item.id, DEFAULT_SNOOZE_MS)}
                        data-testid="notification-snooze"
                        aria-label={`Snooze ${item.title} for 15 minutes`}
                        className="ds-btn ds-btn-secondary ds-btn-sm"
                      >
                        Snooze 15m
                      </button>
                      <button
                        type="button"
                        onClick={() => snooze(item.id, 60 * 60_000)}
                        data-testid="notification-snooze-1h"
                        aria-label={`Snooze ${item.title} for 1 hour`}
                        className="ds-btn ds-btn-secondary ds-btn-sm"
                      >
                        1h
                      </button>
                      <button
                        type="button"
                        onClick={() => dismiss(item.id)}
                        data-testid="notification-dismiss"
                        aria-label={`Dismiss ${item.title}`}
                        className="ds-btn ds-btn-secondary ds-btn-sm"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {snoozedItems.length > 0 && (
            <div className="mt-3.5 border-t border-line-subtle pt-3">
              <button
                type="button"
                aria-expanded={showSnoozed}
                onClick={() => setShowSnoozed((open) => !open)}
                data-testid="notification-snoozed-toggle"
                className="ds-btn ds-btn-secondary ds-btn-sm"
              >
                {showSnoozed ? 'Hide snoozed' : 'Snoozed'} ({snoozedItems.length})
              </button>

              {showSnoozed && (
                <div data-testid="notification-snoozed-list" className="mt-2.5 grid gap-2">
                  {snoozedItems.map((item) => (
                    <div
                      key={item.id}
                      data-testid="notification-snoozed-item"
                      data-notification-id={item.id}
                      className="ds-well flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-primary">{item.title}</p>
                        <p className="text-[11px] text-muted">
                          Snoozed until{' '}
                          {item.snoozedUntil ? formatTimestamp(item.snoozedUntil, nowMs) : 'later'}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => unsnooze(item.id)}
                          data-testid="notification-unsnooze"
                          aria-label={`Unsnooze ${item.title}`}
                          className="ds-btn ds-btn-secondary ds-btn-sm"
                        >
                          Unsnooze
                        </button>
                        <button
                          type="button"
                          onClick={() => dismiss(item.id)}
                          data-testid="notification-snoozed-dismiss"
                          aria-label={`Dismiss snoozed ${item.title}`}
                          className="ds-btn ds-btn-secondary ds-btn-sm"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </>
  )

  if (variant === 'hud') {
    return (
      <div
        id="senti-notification-center-panel"
        role="dialog"
        aria-modal="false"
        aria-labelledby={headingId}
        data-testid="notification-center-panel"
        className="ds-shell p-4 text-primary backdrop-blur-md"
      >
        {content}
      </div>
    )
  }

  return (
    <section
      aria-labelledby={headingId}
      data-testid="notification-center-section"
      className="ds-card p-5"
    >
      {content}
    </section>
  )
}
