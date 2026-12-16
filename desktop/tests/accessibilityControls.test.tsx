// @vitest-environment jsdom
/**
 * Accessibility behaviour of the desktop's dynamic/edge surfaces: screen
 * capture indicator, remote-control banner, remote file browser and the
 * microphone picker. Also runs axe-core over each one.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axe from 'axe-core'

const screenMock = vi.hoisted(() => ({
  capture: new Set<(on: boolean) => void>(),
  share: new Set<(on: boolean) => void>(),
  issue: new Set<(issue: { kind: string; message: string } | null) => void>(),
  dismiss: vi.fn(),
  stop: vi.fn(async () => {}),
}))
vi.mock('../src/services/screenShare', () => ({
  onScreenCaptureChange(cb: (on: boolean) => void) {
    screenMock.capture.add(cb)
    cb(false)
    return () => screenMock.capture.delete(cb)
  },
  onScreenShareChange(cb: (on: boolean) => void) {
    screenMock.share.add(cb)
    cb(false)
    return () => screenMock.share.delete(cb)
  },
  onScreenUploadIssue(cb: (issue: { kind: string; message: string } | null) => void) {
    screenMock.issue.add(cb)
    cb(null)
    return () => screenMock.issue.delete(cb)
  },
  dismissScreenUploadIssue: () => screenMock.dismiss(),
}))
vi.mock('../src/services/screenShareControls', () => ({
  stopShareFromControls: () => screenMock.stop(),
}))

const hostMock = vi.hoisted(() => ({
  cbs: new Set<(on: boolean) => void>(),
  end: vi.fn(async () => {}),
}))
vi.mock('../src/services/remoteHost', () => ({
  onControlledChange(cb: (on: boolean) => void) {
    hostMock.cbs.add(cb)
    cb(false)
    return () => hostMock.cbs.delete(cb)
  },
  endControlSession: () => hostMock.end(),
}))

const filesMock = vi.hoisted(() => ({
  list: vi.fn(),
  download: vi.fn(async () => 'report.pdf'),
  roots: ['documents', 'downloads'],
}))
vi.mock('../src/services/remoteFiles', () => ({
  FILE_ROOTS: filesMock.roots,
  listRemote: (...args: unknown[]) => filesMock.list(...args),
  downloadRemote: (...args: unknown[]) => filesMock.download(...args),
}))

const audioMock = vi.hoisted(() => ({
  saved: { id: '', label: '', confirmed: true },
  inventory: vi.fn(),
  chooseMic: vi.fn(),
  starts: [] as string[],
}))
vi.mock('../src/services/audioCapture', () => {
  class MockAudioCapture {
    static savedMic() {
      return audioMock.saved
    }
    static inventory() {
      return audioMock.inventory()
    }
    static chooseMic(id: string, label: string) {
      audioMock.chooseMic(id, label)
    }
    subscribe() {
      return () => {}
    }
    start(config?: { deviceId?: string }) {
      audioMock.starts.push(config?.deviceId ?? '')
      return new Promise<void>(() => {})
    }
    dispose() {}
  }
  return { AudioCapture: MockAudioCapture, audioCapture: new MockAudioCapture() }
})

import ScreenShareIndicator from '../src/components/assistant/ScreenShareIndicator'
import ControlledBanner from '../src/components/remote/ControlledBanner'
import RemoteFiles from '../src/components/remote/RemoteFiles'
import MicPicker from '../src/components/common/MicPicker'
import { useSettingsStore } from '../src/state/settingsStore'
import { useOnboardingStore } from '../src/state/onboardingStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const render = async (el: React.ReactElement) => {
  await act(async () => {
    root.render(el)
  })
  await flush()
}
const click = async (el: Element | null) => {
  expect(el, 'expected element to click').not.toBeNull()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}
const emit = async <T,>(cbs: Set<(value: T) => void>, value: T) => {
  await act(async () => {
    for (const cb of [...cbs]) cb(value)
  })
  await flush()
}
const scan = async (label: string) => {
  const results = await axe.run(container, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  })
  const failures = results.violations.map(
    (v) => `[${v.impact}] ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`
  )
  expect(failures, `${label} has axe violations`).toEqual([])
}

beforeEach(() => {
  screenMock.capture.clear()
  screenMock.share.clear()
  screenMock.issue.clear()
  hostMock.cbs.clear()
  filesMock.list.mockResolvedValue({
    items: [
      { name: 'Projects', dir: true, size: 0, modified: 0 },
      { name: 'report.pdf', dir: false, size: 2048, modified: 0 },
    ],
  })
  audioMock.inventory.mockResolvedValue({
    inputs: [
      { id: 'mic-1', label: 'USB Microphone' },
      { id: 'mic-2', label: 'Webcam Microphone' },
    ],
    windowsDefault: 'USB Microphone',
  })
  audioMock.starts = []
  useSettingsStore.setState({
    setupCompleted: true,
    permissionsReviewed: true,
    permissions: { ...useSettingsStore.getState().permissions, alwaysListening: true, watchScreen: false },
  })
  useOnboardingStore.setState({
    progress: { version: 1, step: 'microphone', consented: { microphone: true }, skipped: [], completed: false },
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  vi.clearAllMocks()
})

describe('screen capture indicator', () => {
  it('exposes a persistent live region, a real Stop button, and an alert for stopped shares', async () => {
    await render(<ScreenShareIndicator />)
    expect(container.querySelector('[role="status"][aria-live="polite"]')?.textContent).toBe('')
    await scan('ScreenShareIndicator idle')

    await emit(screenMock.capture, true)
    await emit(screenMock.share, true)
    const status = container.querySelector('[role="status"][aria-live="polite"]')
    expect(status?.textContent).toBe('Screen sharing active')
    const stop = container.querySelector('button[aria-label="Stop sharing screen"]')
    expect(stop).not.toBeNull()
    // Decorative pulsing dots are hidden from assistive tech.
    expect(container.querySelector('.animate-ping')?.closest('[aria-hidden="true"]')).not.toBeNull()
    await scan('ScreenShareIndicator sharing')

    await emit(screenMock.issue, {
      kind: 'reduced',
      message: 'Sharing at reduced quality.',
    })
    expect(status?.textContent).toBe('Screen sharing active — reduced quality')
    await scan('ScreenShareIndicator degraded')

    await click(stop)
    expect(screenMock.stop).toHaveBeenCalled()

    await emit(screenMock.capture, false)
    await emit(screenMock.issue, {
      kind: 'stopped',
      message: 'Screen sharing stopped: the server refused the picture.',
    })
    const alert = container.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert!.tagName).toBe('DIV')
    expect(alert!.textContent).toContain('Screen sharing stopped')
    const dismiss = container.querySelector('button[aria-label="Dismiss screen sharing notice"]')
    expect(dismiss).not.toBeNull()
    await scan('ScreenShareIndicator stopped alert')
    await click(dismiss)
    expect(screenMock.dismiss).toHaveBeenCalled()
  })
})

describe('remote-control banner', () => {
  it('announces an active remote session with a labelled Stop button', async () => {
    await render(<ControlledBanner />)
    expect(container.querySelector('[role="alert"]')).toBeNull()

    await emit(hostMock.cbs, true)
    const alert = container.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toContain('Someone is controlling this PC remotely')
    expect(container.querySelector('.animate-ping')?.closest('[aria-hidden="true"]')).not.toBeNull()
    const stop = container.querySelector('button[aria-label="Stop remote control"]')
    expect(stop).not.toBeNull()
    await scan('ControlledBanner')
    await click(stop)
    expect(hostMock.end).toHaveBeenCalled()
  })
})

describe('remote file browser', () => {
  it('uses real buttons for folders and per-file labels for repeated actions', async () => {
    await render(<RemoteFiles deviceId="laptop" deviceName="Studio Laptop" />)

    const folder = container.querySelector('button[aria-label="Open folder Projects"]')
    expect(folder).not.toBeNull()
    expect(folder!.getAttribute('type')).toBe('button')

    // Non-actionable file names are plain text, not disabled buttons.
    const fileButtons = [...container.querySelectorAll('button')].filter((b) =>
      b.textContent?.trim().endsWith('report.pdf')
    )
    expect(fileButtons).toEqual([])
    expect(container.textContent).toContain('report.pdf')

    const get = container.querySelector('button[aria-label="Download report.pdf from Studio Laptop"]')
    expect(get).not.toBeNull()
    expect(get!.textContent?.trim()).toBe('Get')
    expect(container.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull()
    await scan('RemoteFiles')

    await click(folder)
    expect(filesMock.list).toHaveBeenLastCalledWith('laptop', 'documents', 'Projects')
    const back = container.querySelector('button[aria-label="Back to documents root"]')
    expect(back).not.toBeNull()
    await scan('RemoteFiles inside folder')
  })
})

describe('microphone picker', () => {
  it('selects radios with arrow keys, announces the live test, and hides the visual meter', async () => {
    await render(<MicPicker />)

    const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios).toHaveLength(3)
    expect(radios[0].getAttribute('aria-checked')).toBe('true')
    expect(radios[0].getAttribute('type')).toBe('button')

    await act(async () => {
      radios[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      )
    })
    await flush()

    // Arrow key both moves focus AND selects the radio, so the live test follows.
    expect(radios[1].getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(radios[1])
    expect(audioMock.starts.at(-1)).toBe('mic-1')

    const live = container.querySelector('[role="status"][aria-live="polite"][aria-atomic="true"]')
    expect(live).not.toBeNull()
    expect(live!.textContent).toContain('Say something')
    // The animated level meter is decorative; the live text carries the state.
    expect(container.querySelector('.ds-well .h-2')?.closest('[aria-hidden="true"]')).not.toBeNull()
    await scan('MicPicker')

    const confirm = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Use this microphone')
    )
    expect(confirm?.getAttribute('type')).toBe('button')
  })
})
