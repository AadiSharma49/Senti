import Link from 'next/link'
import { redirect } from 'next/navigation'
import { SignIn } from '@clerk/nextjs'
import { auth } from '@clerk/nextjs/server'
import AuthCard from '@/components/AuthCard'
import SentinelMark from '@/components/SentinelMark'
import { clerkEnabled } from '@/lib/auth'

const clerkDarkAppearance = {
  variables: {
    colorPrimary: '#F0A429',
    colorBackground: '#16161C',
    colorInputBackground: '#08080A',
    colorInputText: '#F5F3EE',
    colorText: '#F5F3EE',
    colorTextSecondary: '#BCB8B0',
    colorDanger: '#F87171',
    borderRadius: '0.625rem',
  },
  elements: {
    card: 'border border-[#2E2E3A] bg-[#16161C] shadow-2xl',
    headerTitle: 'text-[#F5F3EE]',
    headerSubtitle: 'text-[#BCB8B0]',
    socialButtonsBlockButton: 'border-[#2E2E3A] bg-[#1E1E26] text-[#F5F3EE] hover:bg-[#262630]',
    formFieldLabel: 'text-[#BCB8B0]',
    formFieldInput: 'border-[#2E2E3A] bg-[#08080A] text-[#F5F3EE]',
    formButtonPrimary: 'bg-[#F0A429] text-[#0C0C0E] font-semibold hover:bg-[#F7BC52]',
    footerActionLink: 'text-[#F0A429] hover:text-[#F7BC52]',
  },
}

export default function LoginPage() {
  if (!clerkEnabled) return <AuthCard mode="login" />

  // Clerk refuses to render <SignIn/> when someone is already signed in (this
  // app allows a single session) and silently bounces them — which reads as a
  // broken sign-in page. Send them where they were headed instead.
  const { userId } = auth()
  if (userId) redirect('/dashboard')

  return (
    <main
      id="main-content"
      className="bg-ambient flex min-h-screen flex-col items-center justify-center gap-8 px-6 py-16"
    >
      <Link href="/" className="flex items-center gap-3">
        <SentinelMark size={40} />
        <span className="font-display text-xl font-semibold tracking-[-0.015em] text-primary">
          Sentinel
        </span>
      </Link>
      <SignIn signUpUrl="/signup" forceRedirectUrl="/dashboard" appearance={clerkDarkAppearance} />
    </main>
  )
}
