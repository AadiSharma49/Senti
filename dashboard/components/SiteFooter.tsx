import SentinelMark from './SentinelMark'

export default function SiteFooter() {
  return (
    <footer className="border-t border-line-subtle bg-bg-soft py-10">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-6 text-sm text-muted md:flex-row">
        <div className="flex items-center gap-2.5 text-primary">
          <SentinelMark size={22} />
          <span className="font-display font-semibold tracking-[-0.01em]">Sentinel</span>
        </div>
        <div>© {new Date().getFullYear()} Sentinel — the AI that lives on your PC.</div>
        <nav aria-label="Footer" className="flex gap-6 text-secondary">
          <a href="/#features" className="transition hover:text-primary">
            Features
          </a>
          <a href="/download" className="transition hover:text-primary">
            Download
          </a>
          <a href="/login" className="transition hover:text-primary">
            Sign in
          </a>
        </nav>
      </div>
    </footer>
  )
}
