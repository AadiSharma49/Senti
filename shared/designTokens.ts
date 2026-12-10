/**
 * Sentinel Unified Design System — "Obsidian & Burnished Amber"
 *
 * Shared visual tokens across the `dashboard/` Next.js web application and the
 * `desktop/` Electron assistant. Designed around a warm carbon instrument
 * aesthetic with burnished amber-gold telemetry accents and WCAG 2.1 AA/AAA
 * verified contrast across every surface tier.
 */

export const DESIGN_TOKENS = {
  colors: {
    surface: {
      /** Primary page & window canvas */
      canvas: '#0C0C0E',
      /** Deep recessed well for inputs, code blocks, logs, and media viewports */
      inset: '#08080A',
      /** Secondary chrome: sidebars, section bands, subtle wells */
      subtle: '#121216',
      /** Standard card and panel surface */
      card: '#16161C',
      /** Elevated surface: active cards, hover states, modals, sticky bars */
      elevated: '#1E1E26',
    },
    border: {
      subtle: '#23232C',
      default: '#2E2E3A',
      strong: '#424152',
      accent: 'rgba(240, 164, 41, 0.42)',
    },
    text: {
      /** Primary headings & body copy (>= 14.6:1 across all dark surfaces, AAA) */
      primary: '#F5F3EE',
      /** Supporting descriptions & labels (>= 8.5:1 across all dark surfaces, AAA) */
      secondary: '#BCB8B0',
      /** Metadata, timestamps, hints & placeholders (>= 5.1:1 even on elevated surfaces, AA) */
      muted: '#948F86',
      /** High-contrast dark ink on solid accent controls (9.3:1 on #F0A429, AAA) */
      onAccent: '#0C0C0E',
    },
    accent: {
      /** Primary brand & active instrument color (>= 7.8:1 on dark surfaces, AAA) */
      DEFAULT: '#F0A429',
      /** Hover / highlighted accent fill (11.4:1 with #0C0C0E ink, AAA) */
      hover: '#F7BC52',
      /** Pressed accent fill */
      active: '#D98E1A',
      /** Tinted surface wash */
      soft: 'rgba(240, 164, 41, 0.12)',
      /** Emphasized tinted fill / ring */
      muted: 'rgba(240, 164, 41, 0.22)',
    },
    status: {
      success: {
        dot: '#34D399',
        text: '#6EE7B7',
        bg: 'rgba(52, 211, 153, 0.12)',
        border: 'rgba(52, 211, 153, 0.34)',
      },
      warning: {
        dot: '#FB923C',
        text: '#FDBA74',
        bg: 'rgba(251, 146, 60, 0.12)',
        border: 'rgba(251, 146, 60, 0.36)',
      },
      danger: {
        dot: '#F87171',
        text: '#FCA5A5',
        bg: 'rgba(248, 113, 113, 0.12)',
        border: 'rgba(248, 113, 113, 0.36)',
        solid: '#B91C1C',
        solidHover: '#DC2626',
        onSolid: '#FFFFFF',
      },
    },
  },
  typography: {
    fontFamily: {
      display:
        "'Segoe UI Variable Display', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
      sans:
        "'Segoe UI Variable Text', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
      mono:
        "'Cascadia Code', 'JetBrains Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace",
    },
    scale: {
      hero: { size: 'clamp(2.35rem, 5vw, 3.6rem)', lineHeight: '1.08', letterSpacing: '-0.03em', weight: '600' },
      title: { size: '1.875rem', lineHeight: '1.2', letterSpacing: '-0.022em', weight: '600' },
      section: { size: '1.0625rem', lineHeight: '1.3', letterSpacing: '-0.012em', weight: '600' },
      cardTitle: { size: '0.9375rem', lineHeight: '1.35', letterSpacing: '-0.008em', weight: '600' },
      body: { size: '0.875rem', lineHeight: '1.55', letterSpacing: '0em', weight: '400' },
      caption: { size: '0.75rem', lineHeight: '1.45', letterSpacing: '0.005em', weight: '400' },
      eyebrow: { size: '0.6875rem', lineHeight: '1.3', letterSpacing: '0.16em', weight: '600' },
    },
  },
  radius: {
    /** Outer modal, onboarding wizard, auth frame, hero callout */
    shell: '20px',
    /** Standard cards, settings panels, device tiles */
    card: '14px',
    /** Interactive controls (buttons, inputs, selects, nav items) & nested wells */
    control: '10px',
    /** Status badges, count chips, switches, and floating HUD capsules */
    pill: '9999px',
  },
  spacing: {
    xs: '4px',
    sm: '8px',
    md: '12px',
    lg: '16px',
    xl: '20px',
    '2xl': '24px',
    '3xl': '32px',
    '4xl': '48px',
  },
} as const

/** Parse a `#RRGGBB` hex color into `[r, g, b]` channel bytes (0..255). */
export function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`)
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

/** WCAG 2.1 relative luminance for a `#RRGGBB` hex color. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.1 contrast ratio (`1`..`21`) between two `#RRGGBB` hex colors. */
export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex)
  const l2 = relativeLuminance(backgroundHex)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}
