import SentinelMark from '@/components/SentinelMark'

/**
 * Shown while a dashboard page fetches its data. Pages are force-dynamic (they
 * read live per-user data), so there is always a real round trip — without this
 * the user stared at a frozen screen and assumed nothing had happened.
 */
export default function DashboardLoading() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-6">
      <div className="sentinel-pulse">
        <SentinelMark size={56} />
      </div>
      <div role="status" className="ds-eyebrow">
        Loading
      </div>

      {/* Skeleton rows, so the layout doesn't jump when the data lands. */}
      <div className="mt-4 grid w-full max-w-3xl gap-3 px-6">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="sentinel-shimmer h-16 rounded-ds-lg border border-line-subtle bg-bg-panel"
          />
        ))}
      </div>
    </div>
  )
}
