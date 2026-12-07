import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WakeStore } from '../../../state/wakeStore'
import WakeHud from '../WakeHud'

const wake = vi.hoisted((): Pick<WakeStore, 'state' | 'detail' | 'micNotice'> => ({ state: 'off', detail: '', micNotice: null }))
vi.mock('../../../state/wakeStore', () => ({ useWakeStore: (select: (s: typeof wake) => unknown) => select(wake) }))
vi.mock('framer-motion', async () => {
  const { createElement } = await import('react')
  // Record motion nodes in rendered markup; server rendering alone doesn't run animations.
  const motionNode = (tag: string) => ({ children, transition }: { children?: ReactNode; transition?: { repeat?: number } }) =>
    createElement(tag, { 'data-motion': true, 'data-loop': transition?.repeat === Infinity || undefined }, children)
  return { motion: { div: motionNode('div'), circle: motionNode('circle'), g: motionNode('g') }, AnimatePresence: ({ children }: { children: ReactNode }) => children }
})

beforeEach(() => {
  wake.detail = ''
  wake.micNotice = null
})

describe('idle HUD', () => {
  it.each(['listening', 'off'] as const)('keeps the %s orb visible without animation loops in low mode', state => {
    wake.state = state
    const idle = renderToStaticMarkup(<WakeHud staticIdle />)
    expect(idle).toContain('<circle')
    expect(idle).not.toMatch(/data-motion|<animate|animation:|animate-/)
    expect(renderToStaticMarkup(<WakeHud staticIdle={false} />)).toContain('data-loop="true"')
  })
})

describe.each(['listening', 'speaking'] as const)('%s mic notice', state => {
  beforeEach(() => {
    wake.state = state
    wake.detail = 'Here is the answer.'
  })

  it.each([
    [{ kind: 'fallback', label: 'USB headset' }, 'Temporary mic'],
    [{ kind: 'paused' }, 'Mic paused'],
  ] as const)('renders %j alongside the orb', (notice, text) => {
    wake.micNotice = notice
    const hud = renderToStaticMarkup(<WakeHud staticIdle />)
    expect(hud).toContain('role="status"')
    expect(hud).toContain(text)
    if (notice.kind === 'fallback') expect(hud).toContain(notice.label)
    if (state === 'speaking') expect(hud).toContain(wake.detail)
    else expect(hud).not.toMatch(/data-motion|<animate|animation:|animate-/)
  })

  it('renders no warning when the mic is healthy', () => {
    expect(renderToStaticMarkup(<WakeHud staticIdle />)).not.toMatch(/role="status"|Mic paused|Temporary mic/)
  })
})
