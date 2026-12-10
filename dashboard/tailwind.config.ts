import type { Config } from 'tailwindcss'

const config: Config = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        // Sentinel Unified Design System — Warm Obsidian & Burnished Amber
        bg: {
          DEFAULT: 'var(--ds-bg-canvas)',
          inset: 'var(--ds-bg-inset)',
          soft: 'var(--ds-bg-subtle)',
          panel: 'var(--ds-bg-card)',
          elevated: 'var(--ds-bg-elevated)',
        },
        surface: {
          DEFAULT: 'var(--ds-bg-canvas)',
          inset: 'var(--ds-bg-inset)',
          subtle: 'var(--ds-bg-subtle)',
          secondary: 'var(--ds-bg-card)',
          card: 'var(--ds-bg-card)',
          tertiary: 'var(--ds-bg-elevated)',
          elevated: 'var(--ds-bg-elevated)',
        },
        line: {
          subtle: 'var(--ds-border-subtle)',
          DEFAULT: 'var(--ds-border-default)',
          strong: 'var(--ds-border-strong)',
          accent: 'var(--ds-border-accent)',
        },
        accent: {
          DEFAULT: 'var(--ds-accent)',
          glow: 'var(--ds-accent-hover)',
          hover: 'var(--ds-accent-hover)',
          active: 'var(--ds-accent-active)',
          soft: 'var(--ds-accent-soft)',
          muted: 'var(--ds-accent-muted)',
        },
        status: {
          success: '#34D399',
          'success-ink': '#6EE7B7',
          warning: '#FB923C',
          'warning-ink': '#FDBA74',
          danger: '#F87171',
          'danger-ink': '#FCA5A5',
        },
      },
      textColor: {
        primary: 'var(--ds-text-primary)',
        secondary: 'var(--ds-text-secondary)',
        muted: 'var(--ds-text-muted)',
        'on-accent': 'var(--ds-text-on-accent)',
      },
      borderRadius: {
        'ds-xl': 'var(--ds-radius-shell)',
        'ds-lg': 'var(--ds-radius-card)',
        'ds-md': 'var(--ds-radius-control)',
        'ds-pill': 'var(--ds-radius-pill)',
      },
      fontFamily: {
        sans: [
          'Segoe UI Variable Text',
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'system-ui',
          'sans-serif',
        ],
        display: [
          'Segoe UI Variable Display',
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          'Cascadia Code',
          'JetBrains Mono',
          'SFMono-Regular',
          'Consolas',
          'Liberation Mono',
          'monospace',
        ],
      },
      boxShadow: {
        'ds-card': '0 1px 0 rgba(255, 255, 255, 0.03) inset, 0 12px 32px -12px rgba(0, 0, 0, 0.65)',
        'ds-elevated': '0 1px 0 rgba(255, 255, 255, 0.05) inset, 0 24px 56px -16px rgba(0, 0, 0, 0.8)',
        'ds-accent': '0 0 0 1px rgba(240, 164, 41, 0.36), 0 10px 28px -10px rgba(240, 164, 41, 0.32)',
      },
      keyframes: {
        'fade-up': {
          '0%': { opacity: '0', transform: 'translateY(14px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        breathe: {
          '0%, 100%': { transform: 'scale(1)', opacity: '0.78' },
          '50%': { transform: 'scale(1.08)', opacity: '1' },
        },
      },
      animation: {
        'fade-up': 'fade-up 0.6s cubic-bezier(0.16, 1, 0.3, 1) forwards',
        breathe: 'breathe 3.8s ease-in-out infinite',
      },
    },
  },
  plugins: [],
}

export default config
