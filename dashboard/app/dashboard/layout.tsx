import Link from 'next/link'
import { SignOutButton } from '@clerk/nextjs'
import SentinelMark from '@/components/SentinelMark'
import { DashboardMobileNav, DashboardSidebarNav } from '@/components/DashboardNav'
import { clerkEnabled } from '@/lib/auth'
import { ensureUser } from '@/lib/user'

const nav = [
  { href: '/dashboard', label: 'Overview', icon: '▚' },
  { href: '/dashboard/devices', label: 'Devices', icon: '▢' },
  { href: '/dashboard/remote', label: 'Remote', icon: '◈' },
  { href: '/dashboard/download', label: 'Download', icon: '↓' },
  { href: '/dashboard/settings', label: 'Settings', icon: '◇' },
]

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  // Every dashboard page hangs off this layout, so a new signup gets their DB
  // row (and their real name, for Sentinel to greet them by) on first visit —
  // before they can click anything that writes.
  await ensureUser()

  const signOutControl = clerkEnabled ? (
    <SignOutButton redirectUrl="/login">
      <button className="flex items-center gap-2.5 rounded-ds-md px-3 py-2 text-sm font-medium text-secondary transition hover:bg-bg-elevated hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        <span aria-hidden="true" className="font-mono text-xs text-muted">←</span>
        Sign out
      </button>
    </SignOutButton>
  ) : (
    <Link
      href="/login"
      className="flex items-center gap-2.5 rounded-ds-md px-3 py-2 text-sm font-medium text-secondary transition hover:bg-bg-elevated hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span aria-hidden="true" className="font-mono text-xs text-muted">←</span>
      Sign out
    </Link>
  )

  return (
    <div className="bg-ambient flex min-h-screen flex-col md:flex-row">
      {/* Mobile top bar */}
      <header className="border-b border-line-subtle bg-bg-soft backdrop-blur-md md:hidden">
        <div className="flex items-center justify-between px-4 py-3">
          <Link href="/" className="flex items-center gap-2.5">
            <SentinelMark size={26} />
            <div>
              <div className="font-display text-base font-semibold tracking-[-0.015em] text-primary">
                Sentinel
              </div>
              <div className="font-mono text-[0.6rem] uppercase tracking-[0.18em] text-accent">
                Console
              </div>
            </div>
          </Link>
          {signOutControl}
        </div>
        <DashboardMobileNav items={nav} />
      </header>

      {/* Desktop sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col justify-between border-r border-line-subtle bg-bg-soft p-6 md:flex">
        <div>
          <Link
            href="/"
            className="mb-8 flex items-center gap-3 rounded-ds-md py-1 outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <SentinelMark size={30} />
            <div>
              <div className="font-display text-lg font-semibold tracking-[-0.015em] text-primary">
                Sentinel
              </div>
              <div className="font-mono text-[0.6rem] uppercase tracking-[0.18em] text-accent">
                Command Console
              </div>
            </div>
          </Link>
          <DashboardSidebarNav items={nav} />
        </div>

        <div className="mt-10 border-t border-line-subtle pt-5">
          {signOutControl}
        </div>
      </aside>

      {/* Content */}
      <main id="main-content" className="mx-auto w-full max-w-5xl flex-1 px-6 py-8 md:px-10 md:py-10">{children}</main>
    </div>
  )
}
