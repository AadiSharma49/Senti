import type { Metadata } from 'next'
import { ClerkProvider } from '@clerk/nextjs'
import { clerkEnabled } from '@/lib/auth'
import './globals.css'

export const metadata: Metadata = {
  title: 'Sentinel — the AI that lives on your PC',
  description:
    'Sentinel is an OS-level AI co-pilot. Talk to it and it acts — opens apps, watches your system, remembers you, and only ever has the access you give it.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const body = (
    <html lang="en">
      <body className="min-h-screen bg-bg font-sans antialiased">
        {/* WCAG 2.4.1 — the fixed header/nav on every page would otherwise be
            an unskippable wall of Tab presses. */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-ds-md focus:border focus:border-line-accent focus:bg-bg-panel focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary focus:shadow-ds-elevated"
        >
          Skip to main content
        </a>
        {children}
      </body>
    </html>
  )
  // Only mount ClerkProvider when keys are configured, so the app runs
  // without Clerk during early development.
  return clerkEnabled ? <ClerkProvider>{body}</ClerkProvider> : body
}
