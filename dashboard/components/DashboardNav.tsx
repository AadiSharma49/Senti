'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

export interface DashboardNavItem {
  href: string
  label: string
  icon: string
}

function isRouteActive(pathname: string, href: string): boolean {
  if (href === '/dashboard') return pathname === '/dashboard'
  return pathname === href || pathname.startsWith(`${href}/`)
}

export function DashboardSidebarNav({ items }: { items: readonly DashboardNavItem[] }) {
  const pathname = usePathname() || '/dashboard'

  return (
    <nav aria-label="Dashboard" className="grid gap-1">
      {items.map((n) => {
        const active = isRouteActive(pathname, n.href)
        return (
          <Link
            key={n.href}
            href={n.href}
            aria-current={active ? 'page' : undefined}
            className={`group relative flex items-center gap-3 rounded-ds-md px-3 py-2.5 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              active
                ? 'border border-line-accent bg-accent-soft text-primary'
                : 'border border-transparent text-secondary hover:border-line-subtle hover:bg-bg-elevated hover:text-primary'
            }`}
          >
            <span
              aria-hidden="true"
              className={`w-5 text-center font-mono text-xs transition ${
                active ? 'text-accent' : 'text-muted group-hover:text-secondary'
              }`}
            >
              {n.icon}
            </span>
            <span>{n.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}

export function DashboardMobileNav({ items }: { items: readonly DashboardNavItem[] }) {
  const pathname = usePathname() || '/dashboard'

  return (
    <nav
      aria-label="Dashboard mobile"
      className="flex items-center gap-1.5 overflow-x-auto px-4 pb-3 pt-1"
    >
      {items.map((n) => {
        const active = isRouteActive(pathname, n.href)
        return (
          <Link
            key={n.href}
            href={n.href}
            aria-current={active ? 'page' : undefined}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-ds-md border px-3 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              active
                ? 'border-line-accent bg-accent-soft text-primary'
                : 'border-line-subtle bg-bg-panel text-secondary hover:text-primary'
            }`}
          >
            <span aria-hidden="true" className={active ? 'text-accent' : 'text-muted'}>
              {n.icon}
            </span>
            {n.label}
          </Link>
        )
      })}
    </nav>
  )
}
