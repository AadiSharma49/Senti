import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DESIGN_TOKENS, contrastRatio } from '../../shared/designTokens'
import PermissionList from '../src/components/common/PermissionList'
import SetupWizard from '../src/components/onboarding/SetupWizard'

const repoRoot = path.resolve(__dirname, '../..')
const dashboardCssPath = path.join(repoRoot, 'dashboard/app/globals.css')
const desktopCssPath = path.join(repoRoot, 'desktop/src/index.css')

function extractCssVars(css: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const re = /(--ds-[a-z0-9-]+)\s*:\s*([^;]+);/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(css)) !== null) {
    vars[match[1]] = match[2].trim()
  }
  return vars
}

function collectUiFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectUiFiles(full))
    } else if (/\.(tsx|css)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('Sentinel unified design system — WCAG contrast & cross-app parity', () => {
  const surfaces = [
    ['canvas', DESIGN_TOKENS.colors.surface.canvas],
    ['inset', DESIGN_TOKENS.colors.surface.inset],
    ['subtle', DESIGN_TOKENS.colors.surface.subtle],
    ['card', DESIGN_TOKENS.colors.surface.card],
    ['elevated', DESIGN_TOKENS.colors.surface.elevated],
  ] as const

  it('meets WCAG AAA (>= 7:1) for primary and secondary text across every dark surface', () => {
    for (const [name, bg] of surfaces) {
      expect(
        contrastRatio(DESIGN_TOKENS.colors.text.primary, bg),
        `primary text on ${name}`
      ).toBeGreaterThanOrEqual(14)

      expect(
        contrastRatio(DESIGN_TOKENS.colors.text.secondary, bg),
        `secondary text on ${name}`
      ).toBeGreaterThanOrEqual(8)
    }
  })

  it('meets WCAG AA (>= 4.5:1) for muted text even on the lightest elevated surface', () => {
    for (const [name, bg] of surfaces) {
      expect(
        contrastRatio(DESIGN_TOKENS.colors.text.muted, bg),
        `muted text on ${name}`
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('meets WCAG AAA (>= 7:1) for brand accent text on dark surfaces and dark ink on solid accent buttons', () => {
    for (const [name, bg] of surfaces) {
      expect(
        contrastRatio(DESIGN_TOKENS.colors.accent.DEFAULT, bg),
        `accent text on ${name}`
      ).toBeGreaterThanOrEqual(7.5)
    }

    expect(
      contrastRatio(DESIGN_TOKENS.colors.text.onAccent, DESIGN_TOKENS.colors.accent.DEFAULT)
    ).toBeGreaterThanOrEqual(9)

    expect(
      contrastRatio(DESIGN_TOKENS.colors.text.onAccent, DESIGN_TOKENS.colors.accent.hover)
    ).toBeGreaterThanOrEqual(10)
  })

  it('meets WCAG AA (>= 4.5:1) for semantic status inks and solid destructive buttons', () => {
    const { status } = DESIGN_TOKENS.colors
    for (const [name, bg] of surfaces) {
      expect(contrastRatio(status.success.text, bg), `success text on ${name}`).toBeGreaterThanOrEqual(8)
      expect(contrastRatio(status.warning.text, bg), `warning text on ${name}`).toBeGreaterThanOrEqual(8)
      expect(contrastRatio(status.danger.text, bg), `danger text on ${name}`).toBeGreaterThanOrEqual(7.5)
    }

    expect(
      contrastRatio(status.danger.onSolid, status.danger.solid)
    ).toBeGreaterThanOrEqual(4.5)
    expect(
      contrastRatio(status.danger.onSolid, status.danger.solidHover)
    ).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps dashboard/app/globals.css and desktop/src/index.css tokens synchronized with shared/designTokens.ts', () => {
    const dashboardCss = fs.readFileSync(dashboardCssPath, 'utf8')
    const desktopCss = fs.readFileSync(desktopCssPath, 'utf8')

    const dashVars = extractCssVars(dashboardCss)
    const deskVars = extractCssVars(desktopCss)

    const requiredVars: Record<string, string> = {
      '--ds-bg-canvas': DESIGN_TOKENS.colors.surface.canvas,
      '--ds-bg-inset': DESIGN_TOKENS.colors.surface.inset,
      '--ds-bg-subtle': DESIGN_TOKENS.colors.surface.subtle,
      '--ds-bg-card': DESIGN_TOKENS.colors.surface.card,
      '--ds-bg-elevated': DESIGN_TOKENS.colors.surface.elevated,
      '--ds-border-subtle': DESIGN_TOKENS.colors.border.subtle,
      '--ds-border-default': DESIGN_TOKENS.colors.border.default,
      '--ds-border-strong': DESIGN_TOKENS.colors.border.strong,
      '--ds-text-primary': DESIGN_TOKENS.colors.text.primary,
      '--ds-text-secondary': DESIGN_TOKENS.colors.text.secondary,
      '--ds-text-muted': DESIGN_TOKENS.colors.text.muted,
      '--ds-text-on-accent': DESIGN_TOKENS.colors.text.onAccent,
      '--ds-accent': DESIGN_TOKENS.colors.accent.DEFAULT,
      '--ds-accent-hover': DESIGN_TOKENS.colors.accent.hover,
      '--ds-accent-active': DESIGN_TOKENS.colors.accent.active,
      '--ds-radius-shell': DESIGN_TOKENS.radius.shell,
      '--ds-radius-card': DESIGN_TOKENS.radius.card,
      '--ds-radius-control': DESIGN_TOKENS.radius.control,
      '--ds-radius-pill': DESIGN_TOKENS.radius.pill,
    }

    for (const [key, expected] of Object.entries(requiredVars)) {
      expect(dashVars[key], `dashboard ${key}`).toBe(expected)
      expect(deskVars[key], `desktop ${key}`).toBe(expected)
    }

    expect(dashboardCss).toContain('color-scheme: dark;')
    expect(desktopCss).toContain('color-scheme: dark;')
    expect(desktopCss).toContain('html.orb-mode')
    expect(desktopCss).toContain('background: transparent !important;')
  })

  it('eliminates low-contrast white-alpha text, legacy dark-blue/cyan hexes, and mismatched radii across dashboard/ and desktop/', () => {
    const files = [
      ...collectUiFiles(path.join(repoRoot, 'dashboard/app')),
      ...collectUiFiles(path.join(repoRoot, 'dashboard/components')),
      ...collectUiFiles(path.join(repoRoot, 'desktop/src')),
    ]
    expect(files.length).toBeGreaterThan(35)

    const forbidden =
      /text-white\/(20|25|30|35|40|45|50)\b|#070a0e|#0a1017|#0b0c0f|#6b7a8f|#8a97a8|#5a5c63|0,90,120|cyan-500|rounded-\[(28|32|36)px\]|\brounded-3xl\b|\brounded-2xl\b/i

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      expect(content, path.relative(repoRoot, file)).not.toMatch(forbidden)
    }
  })

  it('renders standardized .ds-* primitives and preserves PermissionList toggle DOM structure', () => {
    const wizardHtml = renderToStaticMarkup(React.createElement(SetupWizard, { initialStep: 'permissions' }))
    expect(wizardHtml).toContain('ds-shell')
    expect(wizardHtml).toContain('ds-card')
    expect(wizardHtml).toContain('ds-btn ds-btn-primary')

    const listHtml = renderToStaticMarkup(React.createElement(PermissionList, { showWhy: true }))
    expect(listHtml).toContain('ds-switch')
    expect(listHtml).toContain('ds-switch-thumb')
    expect(listHtml).toContain('aria-label="Watch my screen in the background"')
  })
})
