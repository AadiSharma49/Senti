import type { ReactNode } from 'react'

export function PageHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="mb-8 border-b border-line-subtle pb-6">
      <h1 className="font-display text-2xl font-semibold tracking-[-0.022em] text-primary md:text-3xl">
        {title}
      </h1>
      {subtitle && <p className="mt-2 text-sm leading-relaxed text-secondary">{subtitle}</p>}
    </div>
  )
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`ds-card p-6 ${className}`}>{children}</div>
}

export function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="flex flex-col justify-between">
      <div className="ds-label">{label}</div>
      <div className="mt-3 font-display text-3xl font-semibold tracking-[-0.025em] tabular-nums text-primary">
        {value}
      </div>
      {hint && <div className="mt-2 font-mono text-xs text-accent">{hint}</div>}
    </Card>
  )
}

const toneClass: Record<string, { badge: string; dot: string }> = {
  online: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  idle: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  good: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  working: { badge: 'ds-badge-accent', dot: 'bg-accent' },
  locked: { badge: 'ds-badge-accent', dot: 'bg-accent' },
  warning: { badge: 'ds-badge-warning', dot: 'bg-status-warning' },
  bad: { badge: 'ds-badge-danger', dot: 'bg-status-danger' },
  offline: { badge: 'ds-badge-neutral', dot: 'bg-line-strong' },
  neutral: { badge: 'ds-badge-neutral', dot: 'bg-line-strong' },
}

export function Badge({ tone, children }: { tone: string; children: ReactNode }) {
  const style = toneClass[tone] ?? toneClass.neutral
  return (
    <span className={`ds-badge ${style.badge}`}>
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${style.dot}`} aria-hidden="true" />
      {children}
    </span>
  )
}
