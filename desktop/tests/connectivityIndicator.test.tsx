import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WakeHud from '../src/components/assistant/WakeHud'
import ConnectivityBadge, { ConnectivityNotice, connectivityBadgeText } from '../src/components/common/ConnectivityBadge'
import { noteBrain, noteNetwork, resetConnectivityForTests, useConnectivityStore } from '../src/services/connectivity'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useWakeStore } from '../src/state/wakeStore'

/**
 * The indicator: online, limited or offline must be readable at a glance, in
 * every place Sentinel shows itself — and by more than colour alone.
 */

/**
 * `renderToStaticMarkup` reads zustand's *initial* state. Point it at the
 * current state for the duration of a render, then put it back.
 */
function render(element: React.ReactElement): string {
  const stores = [useConnectivityStore, useWakeStore, useActionLogStore]
  const saved = stores.map((store) => {
    const init = store.getInitialState() as unknown as Record<string, unknown>
    const backup = { ...init }
    for (const key of Object.keys(init)) delete init[key]
    Object.assign(init, store.getState())
    return { init, backup }
  })
  try {
    return renderToStaticMarkup(element)
  } finally {
    for (const { init, backup } of saved) {
      for (const key of Object.keys(init)) delete init[key]
      Object.assign(init, backup)
    }
  }
}

/** The opening tag of the element carrying `data-testid`, and the text inside it. */
function byTestId(html: string, id: string): { tag: string; text: string } {
  const start = html.indexOf(`data-testid="${id}"`)
  expect(start, `no element with data-testid="${id}"`).toBeGreaterThan(-1)
  const open = html.lastIndexOf('<', start)
  const tagEnd = html.indexOf('>', start)
  const name = /^<(\w+)/.exec(html.slice(open))![1]
  const close = html.indexOf(`</${name}>`, tagEnd)
  return {
    tag: html.slice(open, tagEnd + 1),
    text: html.slice(tagEnd + 1, close).replace(/<[^>]+>/g, '').trim(),
  }
}

const source = (file: string) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8')

beforeEach(() => {
  vi.stubGlobal('navigator', { onLine: true })
  resetConnectivityForTests()
  useActionLogStore.setState({ entries: [] })
})
afterEach(() => {
  resetConnectivityForTests()
  useWakeStore.setState({ state: 'off', detail: '' })
  vi.unstubAllGlobals()
})

describe('the badge', () => {
  it('says "Online" when everything works', () => {
    const { tag, text } = byTestId(render(React.createElement(ConnectivityBadge)), 'connectivity-indicator')
    expect(text).toBe('Online')
    expect(tag).toContain('data-connectivity="online"')
    expect(tag).toContain('ds-badge-success')
    expect(tag).toContain('role="status"')
  })

  it('says "Offline · local only" with no network, and why on hover', () => {
    noteNetwork('unreachable')
    const { tag, text } = byTestId(render(React.createElement(ConnectivityBadge)), 'connectivity-indicator')
    expect(text).toBe('Offline · local only')
    expect(tag).toContain('data-connectivity="offline"')
    expect(tag).toContain('ds-badge-danger')
    expect(tag).toMatch(/title="Can(&#x27;|')t reach the Sentinel server\./)
  })

  it('says "Limited · local only" when only the model is out', () => {
    noteBrain(false)
    const { tag, text } = byTestId(render(React.createElement(ConnectivityBadge)), 'connectivity-indicator')
    expect(text).toBe('Limited · local only')
    expect(tag).toContain('data-connectivity="degraded"')
    expect(tag).toContain('ds-badge-warning')
  })

  it('tells the three states apart by shape and by word, not only by colour', () => {
    const shapes = new Set<string>()
    const words = new Set<string>()
    for (const setUp of [() => {}, () => noteBrain(false), () => noteNetwork('unreachable')]) {
      resetConnectivityForTests()
      setUp()
      const html = render(React.createElement(ConnectivityBadge))
      shapes.add(/<svg[^>]*>(.*?)<\/svg>/.exec(html)![1])
      words.add(byTestId(html, 'connectivity-indicator').text)
    }
    expect(shapes.size).toBe(3)
    expect(words.size).toBe(3)
    expect(connectivityBadgeText('online', 'Online')).toBe('Online')
  })

  it('follows the state back to online', () => {
    noteNetwork('unreachable')
    expect(byTestId(render(React.createElement(ConnectivityBadge)), 'connectivity-indicator').text).toBe('Offline · local only')
    noteNetwork('reached')
    expect(byTestId(render(React.createElement(ConnectivityBadge)), 'connectivity-indicator').text).toBe('Online')
  })
})

describe('the Control Center', () => {
  it('shows the badge in its header and the notice at the top of the page', () => {
    const panel = source('components/common/SettingsPanel.tsx')
    expect(panel).toContain('<ConnectivityBadge />')
    expect(panel).toContain('<ConnectivityNotice />')
    // The monitor is started once, with the app.
    expect(source('App.tsx')).toContain('useEffect(() => startConnectivity(), [])')
  })

  it('shows no notice while online', () => {
    expect(render(React.createElement(ConnectivityNotice))).toBe('')
  })

  it('explains what is out and what still works while offline, with a way to check again', () => {
    vi.stubGlobal('navigator', { onLine: false })
    noteNetwork('unreachable')
    const html = render(React.createElement(ConnectivityNotice))

    expect(byTestId(html, 'connectivity-notice').tag).toContain('data-connectivity="offline"')
    expect(html).toContain('Offline — running on this PC only')
    expect(html).toContain('No internet connection.')
    expect(html).toContain('the time, date, battery, volume, reminders, timers and actions on this PC')
    expect(html).toContain('reconnects on its own')
    expect(html).toMatch(/<button[^>]*>Check again<\/button>/)
  })

  it('says the assistant service is the problem when the server is reachable', () => {
    noteBrain(false)
    const html = render(React.createElement(ConnectivityNotice))
    expect(byTestId(html, 'connectivity-notice').tag).toContain('data-connectivity="degraded"')
    expect(html).toContain('Limited — the assistant service is unavailable')
    expect(html).toContain('Local commands still work')
  })

  it('shows that a check is under way instead of offering another', () => {
    noteNetwork('unreachable')
    useConnectivityStore.setState({ checking: true })
    const html = render(React.createElement(ConnectivityNotice))
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Checking…<\/button>/)
  })
})

describe('the orb', () => {
  it('carries a small dot while online and idle — nothing to read', () => {
    useWakeStore.setState({ state: 'listening', detail: '' })
    const { tag, text } = byTestId(render(React.createElement(WakeHud)), 'hud-connectivity')
    expect(tag).toContain('data-connectivity="online"')
    expect(tag).toContain('aria-label="Sentinel is online"')
    expect(text).toBe('')
  })

  it('spells out OFFLINE on the idle orb, since the orb cannot show a tooltip', () => {
    noteNetwork('unreachable')
    useWakeStore.setState({ state: 'listening', detail: '' })
    const { tag, text } = byTestId(render(React.createElement(WakeHud)), 'hud-connectivity')
    expect(tag).toContain('data-connectivity="offline"')
    expect(tag).toContain('aria-label="Sentinel is offline"')
    expect(text).toBe('Offline')
  })

  it('spells out LIMITED when only the model is out', () => {
    noteBrain(false)
    useWakeStore.setState({ state: 'listening', detail: '' })
    const { tag, text } = byTestId(render(React.createElement(WakeHud)), 'hud-connectivity')
    expect(tag).toContain('data-connectivity="degraded"')
    expect(text).toBe('Limited')
  })

  it('keeps the state next to the status line while it is answering', () => {
    noteNetwork('unreachable')
    useWakeStore.setState({ state: 'speaking', detail: "I can't reach my servers right now." })
    const html = render(React.createElement(WakeHud))
    expect(byTestId(html, 'hud-connectivity').text).toBe('Offline · local only')
    expect(html).toContain('I can&#x27;t reach my servers right now.')

    noteNetwork('reached')
    expect(byTestId(render(React.createElement(WakeHud)), 'hud-connectivity').text).toBe('Online')
  })
})
