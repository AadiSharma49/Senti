import React, { memo, useEffect, useState } from 'react'
import { hasRemoteInput, onControlledChange } from '../../services/remoteHost'
import { useSettingsStore } from '../../state/settingsStore'
import {
  PERMISSION_CATALOG,
  togglePermission,
  type PermissionName,
} from '../../services/permissionCatalog'

/**
 * The one permission list — rendered by first-run onboarding AND the Control
 * Center, from the same catalog, with the same toggle behaviour. A permission
 * granted or declined in either place is the same stored choice.
 */
interface PermissionListProps {
  /** Onboarding also shows the plain-language "why" for each permission. */
  showWhy?: boolean
  /** Extra per-row content (mic diagnostics, share button, history, …). */
  renderExtra?: (key: PermissionName) => React.ReactNode
}

function PermissionList({ showWhy = false, renderExtra }: PermissionListProps) {
  const permissions = useSettingsStore((s) => s.permissions)
  const [remoteInput, setRemoteInput] = useState(hasRemoteInput)
  useEffect(() => onControlledChange(setRemoteInput), [])

  return (
    <div className="grid gap-2.5" data-testid="permission-list">
      {remoteInput && <p role="status" className="text-xs text-status-warning-ink">
        End remote control before granting new permissions.
      </p>}
      {PERMISSION_CATALOG.map((p) => (
        <div
          key={p.key}
          data-testid={`permission-row-${p.key}`}
          className="ds-card p-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[0.9375rem] font-semibold text-primary">{p.title}</div>
              <div className="mt-1 text-xs leading-relaxed text-secondary">{p.what}</div>
              {showWhy && <div className="mt-1 text-xs leading-relaxed text-muted">{p.why}</div>}
              {p.requires && (
                <div className="mt-1.5 font-mono text-[0.65rem] uppercase tracking-[0.12em] text-muted">
                  Also turns on “{PERMISSION_CATALOG.find((q) => q.key === p.requires)?.title}”
                </div>
              )}
            </div>
            <button
              onClick={() => {
                if (!hasRemoteInput() || useSettingsStore.getState().permissions[p.key]) togglePermission(p.key)
              }}
              disabled={remoteInput && !permissions[p.key]}
              aria-pressed={permissions[p.key]}
              aria-label={p.title}
              className="ds-switch"
            >
              <span className="ds-switch-thumb" />
            </button>
          </div>
          {renderExtra?.(p.key)}
        </div>
      ))}
    </div>
  )
}

export default memo(PermissionList)
