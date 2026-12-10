/**
 * The Sentinel precision-instrument reticle mark — echoes the desktop WakeHud
 * voice visualizer with calibrated rings, cardinal ticks, and a breathing
 * burnished-amber core.
 */
export default function SentinelMark({ size = 32 }: { size?: number }) {
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center text-accent"
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        className="absolute inset-0"
      >
        <circle cx="32" cy="32" r="29" stroke="currentColor" strokeOpacity="0.38" strokeWidth="1.5" />
        <circle
          cx="32"
          cy="32"
          r="29"
          stroke="currentColor"
          strokeOpacity="0.85"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray="34 148"
        />
        <line x1="32" y1="2" x2="32" y2="7" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="32" y1="57" x2="32" y2="62" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="2" y1="32" x2="7" y2="32" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="57" y1="32" x2="62" y2="32" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="32" cy="32" r="19.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.25" />
      </svg>
      <span
        className="absolute rounded-full bg-accent animate-breathe shadow-[0_0_16px_rgba(240,164,41,0.45)]"
        style={{ inset: size * 0.34 }}
      />
    </span>
  )
}
