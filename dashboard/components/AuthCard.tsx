'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import SentinelMark from './SentinelMark'

interface AuthCardProps {
  mode: 'login' | 'signup'
}

/**
 * Auth UI shell. Wiring to a real auth provider (Clerk / NextAuth) and
 * the accounts API is the next slice — for now this validates input and
 * routes into the dashboard so the flow is clickable end to end.
 */
export default function AuthCard({ mode }: AuthCardProps) {
  const router = useRouter()
  const isSignup = mode === 'signup'
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (isSignup && name.trim().length < 2) return setError('Please enter your name.')
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return setError('Enter a valid email address.')
    if (password.length < 8) return setError('Password must be at least 8 characters.')
    // TODO: call accounts API. For now, proceed into the dashboard.
    router.push('/dashboard')
  }

  return (
    <div className="bg-ambient flex min-h-screen items-center justify-center px-6 py-16">
      <main id="main-content" className="w-full max-w-md">
        <Link href="/" className="mb-8 flex items-center justify-center gap-3">
          <SentinelMark size={40} />
          <span className="font-display text-xl font-semibold tracking-[-0.015em] text-primary">
            Sentinel
          </span>
        </Link>

        <div className="ds-shell p-8">
          <div className="ds-eyebrow mb-2">{isSignup ? 'Account setup' : 'Authentication'}</div>
          <h1 className="font-display text-2xl font-semibold tracking-[-0.02em] text-primary">
            {isSignup ? 'Create your account' : 'Welcome back'}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-secondary">
            {isSignup
              ? 'One account for every device you install Sentinel on.'
              : 'Sign in to manage your devices and voice profile.'}
          </p>

          <form onSubmit={submit} className="mt-6 grid gap-4">
            {isSignup && (
              <Field label="Name">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Your name"
                  autoComplete="name"
                  className="ds-input"
                />
              </Field>
            )}
            <Field label="Email">
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoComplete="email"
                className="ds-input"
              />
            </Field>
            <Field label="Password">
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete={isSignup ? 'new-password' : 'current-password'}
                className="ds-input"
              />
            </Field>

            {error && (
              <div role="alert" className="ds-callout-danger px-3.5 py-2.5 text-sm text-status-danger-ink">
                {error}
              </div>
            )}

            <button type="submit" className="ds-btn ds-btn-primary ds-btn-lg mt-2 w-full">
              {isSignup ? 'Create account' : 'Sign in'}
            </button>
          </form>

          <div className="mt-6 border-t border-line-subtle pt-5 text-center text-sm text-secondary">
            {isSignup ? (
              <>
                Already have an account?{' '}
                <Link href="/login" className="font-medium text-accent hover:text-accent-hover hover:underline">
                  Sign in
                </Link>
              </>
            ) : (
              <>
                New to Sentinel?{' '}
                <Link href="/signup" className="font-medium text-accent hover:text-accent-hover hover:underline">
                  Create an account
                </Link>
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1.5">
      <span className="ds-label">{label}</span>
      {children}
    </label>
  )
}
