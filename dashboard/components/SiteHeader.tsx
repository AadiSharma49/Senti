import Link from 'next/link'
import { auth } from '@clerk/nextjs/server'
import { UserButton } from '@clerk/nextjs'
import SentinelMark from './SentinelMark'
import { clerkEnabled } from '@/lib/auth'

/**
 * Site header. Auth-aware: a signed-in visitor gets their profile and a way
 * into the dashboard, not a "Sign in" button they've already used.
 */
export default function SiteHeader() {
  const signedIn = clerkEnabled ? !!auth().userId : false

  return (
    <header className="fixed inset-x-0 top-0 z-50 border-b border-line-subtle bg-bg backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3.5">
        <Link
          href="/"
          className="flex items-center gap-3 rounded-ds-md py-1 pr-2 outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <SentinelMark size={30} />
          <span className="font-display text-lg font-semibold tracking-[-0.015em] text-primary">
            Sentinel
          </span>
        </Link>

        <nav aria-label="Primary" className="hidden items-center gap-7 text-sm font-medium text-secondary md:flex">
          <a
            href="/#features"
            className="rounded-ds-md px-1.5 py-1 transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Features
          </a>
          <a
            href="/#vision"
            className="rounded-ds-md px-1.5 py-1 transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Vision
          </a>
          <Link
            href="/download"
            className="rounded-ds-md px-1.5 py-1 transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Download
          </Link>
        </nav>

        <div className="flex items-center gap-3">
          {signedIn ? (
            <>
              <Link href="/dashboard" className="ds-btn ds-btn-primary ds-btn-sm">
                Dashboard
              </Link>
              <UserButton
                afterSignOutUrl="/"
                appearance={{
                  elements: {
                    avatarBox: 'h-9 w-9 ring-1 ring-[#2E2E3A]',
                  },
                }}
              />
            </>
          ) : (
            <>
              <Link
                href="/login"
                className="rounded-ds-md px-3 py-1.5 text-sm font-medium text-secondary transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Sign in
              </Link>
              <Link href="/signup" className="ds-btn ds-btn-primary ds-btn-sm">
                Get started
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  )
}
