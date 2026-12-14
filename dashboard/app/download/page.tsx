import Link from 'next/link'
import SiteHeader from '@/components/SiteHeader'
import SiteFooter from '@/components/SiteFooter'
import SentinelMark from '@/components/SentinelMark'

export const dynamic = 'force-dynamic'

/**
 * PUBLIC download page. Anyone can reach this and download the installer
 * without an account — it lives outside /dashboard, so the auth middleware
 * doesn't gate it. An account is only needed later, to link the device.
 */
const RELEASE_URL =
  process.env.NEXT_PUBLIC_DOWNLOAD_URL ||
  'https://github.com/AadiSharma49/Senti/releases/download/Software/Sentinel-Setup.exe'

const RELEASES_PAGE = 'https://github.com/AadiSharma49/Senti/releases'

const steps = [
  { n: '01', t: 'Install and launch', b: 'Run the installer. Sentinel opens straight into first-time setup. Allow the microphone when Windows asks.' },
  { n: '02', t: 'Make a free account', b: 'Sign in on this site, open Devices, and click Link a device to get a pairing token.' },
  { n: '03', t: 'Paste the token', b: 'Setup asks for it on the first screen — it links this PC to your account.' },
  { n: '04', t: 'Start talking', b: 'Say its name, or just give it an order — open an app, ask it something, anything.' },
]

export default function PublicDownloadPage() {
  return (
    <div className="bg-ambient min-h-screen">
      <SiteHeader />

      <main id="main-content">
      <section className="mx-auto max-w-3xl px-6 pb-16 pt-36 text-center">
        <div className="mb-6 flex justify-center">
          <div className="rounded-full border border-line bg-bg-panel p-3.5 shadow-ds-card">
            <SentinelMark size={64} />
          </div>
        </div>
        <div className="ds-eyebrow mb-3">Desktop Installer</div>
        <h1 className="font-display text-4xl font-semibold tracking-[-0.028em] text-primary md:text-5xl">
          Download Sentinel
        </h1>
        <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-secondary">
          Install it, link it to a free account, and start talking. Free to start, no credit
          card.
        </p>

        <div className="mt-10 flex flex-col items-center gap-4">
          <a href={RELEASE_URL} className="ds-btn ds-btn-primary ds-btn-lg accent-ring px-8">
            Download for Windows
          </a>
          <div className="font-mono text-xs text-muted">v0.1.0 · Windows 10 &amp; 11 · ~250 MB</div>
          <div className="max-w-md text-xs leading-relaxed text-secondary">
            Large because the speech models ship inside it, so your voice is transcribed with no
            internet. Not code-signed yet, so Windows will say &ldquo;unknown
            publisher&rdquo; — choose <span className="font-medium text-primary">More info → Run anyway</span>.{' '}
            <a
              href={RELEASES_PAGE}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-accent hover:text-accent-hover hover:underline"
            >
              All releases
            </a>
            .
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-5xl px-6 pb-24">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map((s) => (
            <div key={s.n} className="ds-card p-5">
              <div className="inline-flex h-7 items-center rounded-ds-md border border-line-accent bg-accent-soft px-2 font-mono text-xs font-semibold text-accent">
                {s.n}
              </div>
              <div className="mt-3 font-display font-semibold text-primary">{s.t}</div>
              <div className="mt-1.5 text-sm leading-relaxed text-secondary">{s.b}</div>
            </div>
          ))}
        </div>

        <div className="ds-shell mt-6 p-6 md:p-8">
          <div className="ds-eyebrow">Good to know</div>
          <ul className="mt-3.5 grid gap-2 text-sm leading-relaxed text-secondary">
            <li className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
              <span>Speech is transcribed on your own machine and never uploaded as audio.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
              <span>It only acts on the permissions you switch on — nothing runs in the background by default.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
              <span>Remote control of this PC from another device needs a PIN you set yourself.</span>
            </li>
          </ul>
          <Link href="/signup" className="ds-btn ds-btn-secondary mt-6">
            Create your free account
          </Link>
        </div>
      </section>
      </main>

      <SiteFooter />
    </div>
  )
}
