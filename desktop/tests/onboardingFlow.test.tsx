// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Onboarding must never reach the network or load the speech model.
const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../src/services/api', () => ({
  api: apiMock,
  isLinked: vi.fn(async () => false),
  saveToken: vi.fn(async () => true),
  clearToken: vi.fn(async () => {}),
}))
vi.mock('../src/services/speechRecognition', () => ({
  loadSpeechRecognition: vi.fn(async () => ({})),
  transcribeRaw: vi.fn(async () => ''),
}))

import SetupWizard from '../src/components/onboarding/SetupWizard'
import {
  DEFAULT_DAILY_BRIEFING,
  DEFAULT_PERMISSIONS,
  useSettingsStore,
} from '../src/state/settingsStore'
import { useOnboardingStore } from '../src/state/onboardingStore'
import { useDeviceStore } from '../src/state/deviceStore'
import { DEFAULT_QUIET_HOURS } from '../../shared/proactiveTypes'

/**
 * The same walkthrough, driven through its real buttons. The node-environment
 * suite covers the rules; this one proves the buttons actually reach them —
 * above all that the microphone is opened only after the consent click.
 */

let container: HTMLDivElement
let root: Root
let getUserMedia: ReturnType<typeof vi.fn>

const text = () => container.textContent ?? ''
const progress = () => useOnboardingStore.getState().progress

/** Step transitions animate out before the next step mounts. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
}

async function click(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(label),
  )
  if (!button) throw new Error(`No button containing "${label}" on: ${text().slice(0, 200)}`)
  await act(async () => {
    button.click()
  })
  await settle()
}

describe('first-run onboarding — driven through its own buttons', () => {
  beforeEach(async () => {
    apiMock.mockResolvedValue({ ok: true, status: 200, data: {} })
    getUserMedia = vi.fn(async () => ({
      getAudioTracks: () => [],
      getTracks: () => [{ stop: vi.fn() }],
    }))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    ;(window as unknown as { senti: unknown }).senti = {
      persistSetupCompleted: vi.fn().mockResolvedValue(true),
    }

    localStorage.clear()
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      setupCompleted: false,
      permissionsReviewed: false,
      dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
      quietHours: { ...DEFAULT_QUIET_HOURS },
      proactivePolicySaveFailed: false,
    })
    useOnboardingStore.setState({
      progress: { version: 1, step: 'account', consented: {}, skipped: [], completed: false },
    })
    useDeviceStore.setState({ linked: false, loading: false })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(<SetupWizard />)
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('walks every step, skipping as it goes, and opens the microphone only after consent', async () => {
    expect(text()).toContain('Your Account')
    await click('Skip (assistant stays off)')
    expect(progress().skipped).toContain('account')

    expect(text()).toContain('What Sentinel may do')
    await click('Skip — decide later')
    expect(progress().skipped).toContain('permissions')
    expect(useSettingsStore.getState().permissionsReviewed).toBe(false)

    expect(text()).toContain('Optional features')
    await click('Skip')
    expect(progress().skipped).toContain('features')

    expect(text()).toContain('Voice & language')
    await click('Skip')
    expect(progress().skipped).toContain('voice')

    // Nothing has opened a microphone so far, and the step says so.
    expect(text()).toContain('Your Microphone')
    expect(text()).toContain('Turn on the microphone and choose a device')
    expect(getUserMedia).not.toHaveBeenCalled()

    // Consent inside the step is what opens it.
    await click('Turn on the microphone and choose a device')
    expect(getUserMedia).toHaveBeenCalled()
    expect(progress().consented.microphone).toBe(true)

    // Changing their mind afterwards still leaves the microphone shut.
    await click('Skip — keep the microphone off')
    expect(progress().skipped).toContain('microphone')
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(false)

    expect(text()).toContain('Quiet hours')
    await click('Continue')
    expect(text()).toContain('Review')

    await click('Finish Setup')
    expect(useSettingsStore.getState().setupCompleted).toBe(true)
    expect(progress().completed).toBe(true)
  })

  it('resumes on the step that was left open, and keeps the microphone shut when it was never consented to', async () => {
    await click('Skip (assistant stays off)')
    await click('Skip — decide later')
    await click('Skip') // features
    expect(progress().step).toBe('voice')

    // "Closed early": unmount, then come back to a fresh wizard.
    await act(async () => {
      root.unmount()
    })
    root = createRoot(container)
    await act(async () => {
      root.render(<SetupWizard />)
    })

    expect(text()).toContain('Voice & language')
    expect(getUserMedia).not.toHaveBeenCalled()

    await click('Skip') // voice
    await click('Skip — keep the microphone off') // microphone
    await click('Continue') // quiet hours
    await click('Finish Setup')

    expect(useSettingsStore.getState().setupCompleted).toBe(true)
    expect(getUserMedia).not.toHaveBeenCalled()
  })
})
