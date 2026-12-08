import React, { memo } from 'react'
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

  return (
    <div className="grid gap-2" data-testid="permission-list">
      {PERMISSION_CATALOG.map((p) => (
        <div
          key={p.key}
          data-testid={`permission-row-${p.key}`}
          className="rounded-2xl border border-white/10 bg-white/5 p-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="font-semibold text-white">{p.title}</div>
              <div className="mt-1 text-xs text-secondary">{p.what}</div>
              {showWhy && <div className="mt-1 text-xs text-white/45">{p.why}</div>}
              {p.requires && (
                <div className="mt-1 text-[0.65rem] uppercase tracking-wider text-white/30">
                  Also turns on “{PERMISSION_CATALOG.find((q) => q.key === p.requires)?.title}”
                </div>
              )}
            </div>
            <button
              onClick={() => togglePermission(p.key)}
              aria-pressed={permissions[p.key]}
              aria-label={p.title}
              className={`relative h-7 w-12 shrink-0 rounded-full transition ${
                permissions[p.key] ? 'bg-accent' : 'bg-white/15'
              }`}
            >
              <span
                className={`absolute top-1 h-5 w-5 rounded-full bg-black transition-all ${
                  permissions[p.key] ? 'left-6' : 'left-1'
                }`}
              />
            </button>
          </div>
          {renderExtra?.(p.key)}
        </div>
      ))}
    </div>
  )
}

export default memo(PermissionList)
