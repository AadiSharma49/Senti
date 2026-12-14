import Link from 'next/link'
import { auth, currentUser } from '@clerk/nextjs/server'
import SiteHeader from '@/components/SiteHeader'
import SiteFooter from '@/components/SiteFooter'
import SentinelMark from '@/components/SentinelMark'
import { clerkEnabled } from '@/lib/auth'

const features = [
  {
    tag: '01 · OS-NATIVE',
    title: 'It lives on your machine',
    body: 'Not a browser tab you paste your problem into. Sentinel runs on the PC itself — so it can see this file, this system, this screen, and actually do something about it.',
  },
  {
    tag: '02 · PERMISSION DIAL',
    title: 'You hold the dial',
    body: 'An AI with access to your PC is frightening. An AI with exactly the access you gave it is not. Grant nothing, one folder, opening apps, or acting on its own while you are out — you set it, and it can never quietly widen it.',
  },
  {
    tag: '03 · LOCAL MEMORY',
    title: 'It remembers you',
    body: "What you told it stays on your machine, not in someone else's database. Sentinel keeps a local memory of your habits and preferences, and gets more useful the more you use it.",
  },
  {
    tag: '04 · VOICE ACTION',
    title: 'Talk, and it acts',
    body: 'Say what you need — open an app, clean up temp files, check what is eating your RAM — and it does it, out loud, in a real human voice, in any language.',
  },
]

const steps = [
  { n: '01', title: 'Create your account', body: 'The dashboard is home base for your devices and what Sentinel is allowed to do.' },
  { n: '02', title: 'Install Sentinel', body: 'Download the desktop app for Windows and link it to your account with a one-time key.' },
  { n: '03', title: 'Say what you need', body: 'Open an app, ask about your system, get something done. No setup ritual, just talk.' },
  { n: '04', title: 'It is yours', body: 'Set exactly how much of your machine it can touch, and let it get to work.' },
]

// The vision, told honestly. Each item is labelled by where it really is, so
// "building in public" means what it says.
type Stage = 'Live' | 'Building' | 'Planned'
const vision: { title: string; body: string; stage: Stage }[] = [
  {
    title: 'Talk to it, and it answers',
    body: 'Ask anything. Sentinel replies out loud in a real human voice, in any language.',
    stage: 'Live',
  },
  {
    title: 'It runs your machine',
    body: 'Open apps, clean up temp files, check what is using memory — by voice. An assistant that does things, not just talks about them.',
    stage: 'Live',
  },
  {
    title: 'It remembers you',
    body: 'Sentinel keeps a local, on-device memory of what you tell it, so it stops asking the same things twice.',
    stage: 'Live',
  },
  {
    title: 'Any AI model you want',
    body: 'The brain is yours to choose — Llama, Grok, GPT, Gemini. Pick the mind that fits how you work.',
    stage: 'Building',
  },
  {
    title: 'It watches, and tells you first',
    body: 'When your system is under load or something is misbehaving, Sentinel notices and offers to help — before you ask.',
    stage: 'Building',
  },
  {
    title: 'Reach it from anywhere',
    body: 'Check and control your PC from your phone. And when something needs a decision while you are away, Sentinel reaches out first.',
    stage: 'Building',
  },
  {
    title: 'Private by default',
    body: 'Speech recognition runs on-device. Nothing leaves your machine except the words themselves, sent only to answer you.',
    stage: 'Live',
  },
]

const stageStyle: Record<Stage, { badge: string; dot: string }> = {
  Live: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  Building: { badge: 'ds-badge-accent', dot: 'bg-accent' },
  Planned: { badge: 'ds-badge-neutral', dot: 'bg-line-strong' },
}

export default async function Home() {
  const signedIn = clerkEnabled ? !!auth().userId : false
  const user = signedIn ? await currentUser() : null
  const name = user?.firstName || null

  /** Signed-in visitors have already "signed up" — send them where they're going. */
  const Cta = () =>
    signedIn ? (
      <div className="flex flex-col items-center gap-3">
        <Link href="/dashboard" className="ds-btn ds-btn-primary ds-btn-lg">
          Open your dashboard
        </Link>
        <Link
          href="/dashboard/download"
          className="text-xs font-medium text-secondary transition hover:text-primary"
        >
          or download the desktop app
        </Link>
      </div>
    ) : (
      <div className="flex flex-col items-center gap-3">
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Link href="/signup" className="ds-btn ds-btn-primary ds-btn-lg">
            Get started free
          </Link>
          <Link href="/login" className="ds-btn ds-btn-secondary ds-btn-lg">
            Sign in
          </Link>
        </div>
        <div className="font-mono text-xs text-muted">Free to start · No credit card</div>
      </div>
    )

  return (
    <div className="bg-ambient min-h-screen">
      <SiteHeader />

      <main id="main-content">
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-line-subtle">
        <div className="ds-grid-backdrop pointer-events-none absolute inset-0 opacity-60 [mask-image:radial-gradient(ellipse_at_center,black_30%,transparent_75%)]" />
        <div className="relative mx-auto flex max-w-4xl flex-col items-center px-6 pb-24 pt-36 text-center md:pt-40">
          <div className="mb-7 rounded-full border border-line bg-bg-panel p-4 shadow-ds-card">
            <SentinelMark size={84} />
          </div>

          {name ? (
            <div className="ds-badge ds-badge-accent mb-5 uppercase tracking-[0.16em]">
              Welcome back, {name}
            </div>
          ) : (
            <div className="ds-badge ds-badge-neutral mb-5 font-mono uppercase tracking-[0.14em]">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              OS-level Desktop Co-Pilot
            </div>
          )}

          <h1 className="max-w-3xl font-display text-4xl font-semibold leading-[1.08] tracking-[-0.03em] text-primary sm:text-5xl md:text-6xl">
            The AI that actually <span className="text-accent">lives on your PC.</span>
          </h1>
          <p className="mt-6 max-w-2xl text-base leading-relaxed text-secondary md:text-lg">
            Most AI lives in a browser tab, waiting for you to paste your problem in. Sentinel lives
            on the machine — it watches, it acts, and it only ever has the access you give it.
          </p>

          <div className="mt-10">
            <Cta />
          </div>

          <div className="mt-8 font-mono text-xs text-muted">
            On-device speech recognition · You set the access dial
          </div>
        </div>
      </section>

      {/* The argument — access on a dial */}
      <section className="border-b border-line-subtle bg-bg-soft py-20">
        <div className="mx-auto max-w-3xl px-6 text-center">
          <div className="ds-eyebrow">The question nobody is answering</div>
          <h2 className="mt-4 font-display text-2xl font-semibold leading-snug tracking-[-0.022em] text-primary md:text-4xl">
            When an AI can act on your machine, how much should it be allowed to do?
          </h2>
          <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-secondary">
            Agents are getting powerful enough to delete files, spend money, and run commands —
            and most of them ship with either everything or nothing. Sentinel starts from
            <span className="font-medium text-primary"> a dial, not a switch:</span> nothing, one folder, opening
            apps, or acting on its own while you are out. You set it, and it can never quietly widen it.
          </p>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="mx-auto max-w-6xl px-6 py-20">
        <div className="mb-12 text-center">
          <div className="ds-eyebrow">Why Sentinel is different</div>
          <h2 className="mt-3 font-display text-3xl font-semibold tracking-[-0.022em] text-primary md:text-4xl">
            Not another chat window
          </h2>
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          {features.map((f) => (
            <div key={f.title} className="ds-card ds-card-interactive p-6">
              <div className="ds-label mb-2.5 text-accent">{f.tag}</div>
              <h3 className="font-display text-lg font-semibold tracking-[-0.012em] text-primary">
                {f.title}
              </h3>
              <p className="mt-2.5 text-sm leading-relaxed text-secondary">{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="border-y border-line-subtle bg-bg-soft py-20">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-12 text-center">
            <div className="ds-eyebrow">How it works</div>
            <h2 className="mt-3 font-display text-3xl font-semibold tracking-[-0.022em] text-primary md:text-4xl">
              Four steps to make it yours
            </h2>
          </div>
          <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-4">
            {steps.map((s) => (
              <div key={s.n} className="ds-card p-6">
                <div className="inline-flex h-8 items-center rounded-ds-md border border-line-accent bg-accent-soft px-2.5 font-mono text-xs font-semibold text-accent">
                  {s.n}
                </div>
                <h3 className="mt-4 font-display text-base font-semibold tracking-[-0.01em] text-primary">
                  {s.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-secondary">{s.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Vision / roadmap */}
      <section id="vision" className="mx-auto max-w-6xl px-6 py-20">
        <div className="mb-4 text-center">
          <div className="ds-eyebrow">Where it is going</div>
          <h2 className="mt-3 font-display text-3xl font-semibold tracking-[-0.022em] text-primary md:text-4xl">
            From your key to your co-pilot
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-sm leading-relaxed text-secondary md:text-base">
            It starts as the assistant that knows it is you. It becomes the one that runs your
            machine, learns you, and reaches you anywhere — always behind the access dial you set.
            Built in public, so here is exactly where each piece stands. No hype.
          </p>
        </div>

        <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {vision.map((v) => {
            const st = stageStyle[v.stage]
            return (
              <div key={v.title} className="ds-card ds-card-interactive flex flex-col p-5">
                <span className={`ds-badge ${st.badge} mb-3.5 w-fit font-mono uppercase tracking-[0.12em]`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} aria-hidden="true" />
                  {v.stage}
                </span>
                <h3 className="font-display text-base font-semibold tracking-[-0.01em] text-primary">
                  {v.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-secondary">{v.body}</p>
              </div>
            )
          })}
        </div>

        <p className="mx-auto mt-8 max-w-2xl text-center text-xs leading-relaxed text-muted">
          One thing we will not do: silently capture your screen or your life. Sentinel only acts
          on what you ask or what you have explicitly allowed, and nothing leaves your machine unless you choose to sync it.
        </p>
      </section>

      {/* Closing */}
      <section className="mx-auto max-w-6xl px-6 pb-24 pt-4">
        <div className="ds-shell relative overflow-hidden p-10 text-center md:p-14">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent to-transparent"
          />
          <div className="relative">
            <div className="mb-6 flex justify-center">
              <SentinelMark size={56} />
            </div>
            <h2 className="font-display text-3xl font-semibold tracking-[-0.022em] text-primary md:text-4xl">
              {signedIn ? 'Your machine is waiting.' : 'Make your computer yours.'}
            </h2>
            <p className="mx-auto mt-4 max-w-xl text-sm leading-relaxed text-secondary md:text-base">
              {signedIn
                ? 'Install Sentinel on this computer, link it to your account, and start talking.'
                : 'Create a free account, install Sentinel, and speak. That is the whole setup.'}
            </p>
            <div className="mt-8 flex justify-center">
              <Cta />
            </div>
          </div>
        </div>
      </section>
      </main>

      <SiteFooter />
    </div>
  )
}
