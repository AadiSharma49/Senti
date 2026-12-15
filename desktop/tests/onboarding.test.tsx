import React from 'react'
import fs from 'fs'
import path from 'path'
import { renderToStaticMarkup } from 'react-dom/server'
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
import MicrophoneStep from '../src/components/onboarding/MicrophoneStep'
import FeaturesStep from '../src/components/onboarding/FeaturesStep'
import MicPicker from '../src/components/common/MicPicker'
import { audioCapture } from '../src/services/audioCapture'
import { startClipboardSync, stopClipboardSync } from '../src/services/clipboardSync'
import { startScreenContext, stopScreenContext } from '../src/services/screenContext'
import * as share from '../src/services/screenShare'
import { ACTION_PERMISSIONS } from '../src/services/actionPermissions'
import {
  micCaptureAllowed,
  remoteScreenAllowed,
  screenContextAllowed,
  togglePermission,
} from '../src/services/permissionCatalog'
import {
  ONBOARDING_KEY,
  loadOnboardingProgress,
  micProbeAllowed,
  onboardingStepOrder,
  type OnboardingStepKey,
} from '../src/services/onboarding'
import {
  DEFAULT_DAILY_BRIEFING,
  DEFAULT_PERMISSIONS,
  useSettingsStore,
} from '../src/state/settingsStore'
import { useOnboardingStore } from '../src/state/onboardingStore'
import { useDeviceStore } from '../src/state/deviceStore'
import { useWakeStore } from '../src/state/wakeStore'
import { DEFAULT_QUIET_HOURS } from '../../shared/proactiveTypes'

/**
 * Sync Zustand's SSR snapshot (`getInitialState`) to client `getState()` for
 * `renderToStaticMarkup` assertions, restoring cleanly afterwards.
 */
function renderClientMarkup(element: React.ReactElement): string {
  const stores = [useSettingsStore, useDeviceStore, useWakeStore, useOnboardingStore]
  const saved = stores.map((store) => {
    const init = store.getInitialState() as unknown as Record<string, unknown>
    const backup = { ...init }
    const current = store.getState() as unknown as Record<string, unknown>
    for (const key of Object.keys(init)) delete init[key]
    Object.assign(init, current)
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

/** Minimal fake display stream, shaped like the ones the capture code uses. */
function fakeDisplayStream() {
  return {
    getVideoTracks: () => [{ addEventListener: vi.fn(), contentHint: '' }],
    getTracks: () => [{ stop: vi.fn() }],
  }
}

const FRESH_PROGRESS = {
  version: 1,
  step: 'account' as OnboardingStepKey,
  consented: {},
  skipped: [] as OnboardingStepKey[],
  completed: false,
}

describe('first-run onboarding — skippable, resumable, and nothing activates before consent', () => {
  let storage: Map<string, string>
  let getUserMedia: ReturnType<typeof vi.fn>
  let display: ReturnType<typeof vi.fn>
  let clipboardRead: ReturnType<typeof vi.fn>
  let micStart: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v)
      },
      removeItem: (k: string) => {
        storage.delete(k)
      },
    })

    getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [], getTracks: () => [{ stop: vi.fn() }] }))
    display = vi.fn(async () => fakeDisplayStream())
    clipboardRead = vi.fn(async () => 'private copied text')
    vi.stubGlobal('window', {
      senti: {
        openApp: vi.fn().mockResolvedValue({ ok: true, label: 'Chrome', focused: false }),
        hudShow: vi.fn().mockResolvedValue(true),
        hudHide: vi.fn().mockResolvedValue(true),
        keepAwake: vi.fn().mockResolvedValue(true),
        persistSetupCompleted: vi.fn().mockResolvedValue(true),
        clipboardRead,
        clipboardWrite: vi.fn().mockResolvedValue(true),
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        getDisplayMedia: display,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        enumerateDevices: vi.fn(async () => []),
      },
    })
    vi.stubGlobal('document', {
      createElement: (tag: string) =>
        tag === 'canvas'
          ? { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }), toDataURL: () => 'data:image/jpeg;base64,x' }
          : { videoWidth: 1920, videoHeight: 1080, muted: false, srcObject: null, play: async () => {} },
    })
    apiMock.mockResolvedValue({ ok: true, status: 200, data: {} })
    micStart = vi.spyOn(audioCapture, 'start').mockResolvedValue(undefined)
    vi.spyOn(audioCapture, 'stop').mockImplementation(() => {})

    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      setupCompleted: false,
      permissionsReviewed: false,
      dailyBriefing: { ...DEFAULT_DAILY_BRIEFING },
      quietHours: { ...DEFAULT_QUIET_HOURS },
      proactivePolicySaveFailed: false,
    })
    useOnboardingStore.setState({ progress: { ...FRESH_PROGRESS, consented: {}, skipped: [] } })
    useDeviceStore.setState({ linked: false, loading: false })
  })

  afterEach(async () => {
    useWakeStore.getState().stop()
    stopClipboardSync()
    stopScreenContext()
    await share.stopScreenShare()
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      setupCompleted: false,
      permissionsReviewed: false,
    })
    useOnboardingStore.setState({ progress: { ...FRESH_PROGRESS, consented: {}, skipped: [] } })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('starts on the account step and offers a way out of every step', () => {
    const html = renderClientMarkup(React.createElement(SetupWizard))
    expect(html).toContain('Welcome to Sentinel')
    expect(html).toContain('Your Account')
    expect(useOnboardingStore.getState().progress.step).toBe('account')

    for (const step of ['account', 'permissions', 'features', 'voice', 'microphone', 'quiet-hours'] as const) {
      const stepHtml = renderClientMarkup(React.createElement(SetupWizard, { initialStep: step }))
      expect(stepHtml, step).toMatch(/Skip/)
    }
  })

  it('resumes on the step the user left off when Sentinel is closed early', () => {
    useOnboardingStore.getState().goTo('voice')

    // Progress is on disk, not just in memory — a relaunch reads it back.
    expect(storage.get(ONBOARDING_KEY)).toContain('"step":"voice"')
    expect(loadOnboardingProgress().step).toBe('voice')
    useOnboardingStore.setState({ progress: loadOnboardingProgress() })

    const html = renderClientMarkup(React.createElement(SetupWizard))
    expect(html).toContain('Reply language')
    expect(html).not.toContain('Your Account')
  })

  it('never opens the microphone before the microphone step is consented to', async () => {
    // Fresh install: the recommended default for voice is on, and setup is unfinished.
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(true)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)
    expect(micProbeAllowed(useOnboardingStore.getState().progress, useSettingsStore.getState())).toBe(false)

    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()

    // The step itself shows a consent control instead of the device picker.
    const html = renderClientMarkup(React.createElement(MicrophoneStep))
    expect(html).toContain('Turn on the microphone and choose a device')
    expect(html).not.toContain('Use this microphone')
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('mounts the mic probe only after explicit consent inside that step', () => {
    useOnboardingStore.getState().consent('microphone')

    expect(micProbeAllowed(useOnboardingStore.getState().progress, useSettingsStore.getState())).toBe(true)
    const html = renderClientMarkup(React.createElement(MicrophoneStep))
    expect(html).toContain('Use this microphone')
  })

  it('keeps the Control Center mic picker closed mid-onboarding, and opens it once setup is done', () => {
    // Permissions reviewed (the permissions step was left), setup still running:
    // opening the Control Center must not start a capture the step has not
    // asked about.
    useSettingsStore.getState().markPermissionsReviewed()
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(true)
    expect(renderClientMarkup(React.createElement(MicPicker))).toContain('Microphone access is off')

    // Once setup is finished the Control Center is the consent.
    useSettingsStore.getState().setSetupCompleted(true)
    expect(renderClientMarkup(React.createElement(MicPicker))).toContain('Use this microphone')
  })

  it('keeps the microphone off when the microphone step is skipped or never consented to', async () => {
    useOnboardingStore.getState().skip('microphone')
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(false)

    useOnboardingStore.getState().finish()
    expect(useSettingsStore.getState().setupCompleted).toBe(true)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)

    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()
  })

  it('leaves every OS capture shut when the permissions step is skipped', async () => {
    useOnboardingStore.getState().skip('permissions')
    useOnboardingStore.getState().finish()

    // Skipping is not consent: the permission review marker is never written.
    expect(useSettingsStore.getState().permissionsReviewed).toBe(false)
    expect(storage.get('senti:permissionsReviewed')).toBeUndefined()
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)

    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('captures no screen and reads no clipboard before the feature step consents', async () => {
    const permissions = useSettingsStore.getState().permissions
    // Background watching and remote screen access are both off until asked for.
    expect(screenContextAllowed(permissions)).toBe(false)
    expect(remoteScreenAllowed(permissions)).toBe(false)

    // Starting the watcher anyway must not open a display stream or call out.
    startScreenContext()
    await Promise.resolve()
    expect(display).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()
    stopScreenContext()

    startClipboardSync()
    await Promise.resolve()
    expect(clipboardRead).not.toHaveBeenCalled()
    stopClipboardSync()

    // Showing the step is not consent either: it persists and changes nothing.
    renderClientMarkup(React.createElement(FeaturesStep))
    expect(useSettingsStore.getState().permissions).toEqual(DEFAULT_PERMISSIONS)
    expect(useSettingsStore.getState().dailyBriefing.enabled).toBe(false)
    expect(storage.get('senti:clipboardSyncOptIn')).toBeUndefined()
    expect(display).not.toHaveBeenCalled()
    expect(clipboardRead).not.toHaveBeenCalled()
  })

  it('reuses the existing feature toggles and invents no new flags', () => {
    const html = renderClientMarkup(React.createElement(FeaturesStep))

    // Screen awareness and clipboard use the catalog switches …
    expect(html).toContain('aria-label="Look at my screen when I ask"')
    expect(html).toContain('aria-label="Watch my screen in the background"')
    expect(html).toContain('aria-label="Sync clipboard between my devices"')
    // … and the briefing uses the existing daily-briefing setting.
    expect(html).toContain('aria-label="Daily briefing"')

    // Recent changes is read-only, so it gets an explanation and no switch.
    expect(html).toContain('Recent changes recap')
    expect(html).toContain('Always on')
    expect(ACTION_PERMISSIONS.recent_changes).toBeNull()

    // No permission key was added by rendering or toggling through the step.
    expect(Object.keys(useSettingsStore.getState().permissions).sort()).toEqual(
      Object.keys(DEFAULT_PERMISSIONS).sort(),
    )

    // The clipboard switch still writes the explicit opt-in marker the rest of
    // the app requires — the step does not bypass it.
    togglePermission('clipboardSync', true)
    expect(storage.get('senti:clipboardSyncOptIn')).toBe('1')
    expect(useSettingsStore.getState().permissions.clipboardSync).toBe(true)
  })

  it('drops the microphone step entirely when voice was declined', () => {
    togglePermission('alwaysListening', false)
    expect(onboardingStepOrder(false).map((s) => s.key)).not.toContain('microphone')
    expect(onboardingStepOrder(true).map((s) => s.key)).toContain('microphone')

    const html = renderClientMarkup(React.createElement(MicrophoneStep))
    expect(html).toContain('Voice is off')
    expect(html).not.toContain('Use this microphone')
  })

  it('redo onboarding suspends everything and walks through it again', async () => {
    useOnboardingStore.getState().consent('microphone')
    useOnboardingStore.getState().finish()
    expect(useSettingsStore.getState().setupCompleted).toBe(true)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(true)

    useOnboardingStore.getState().restart()

    // Nothing may run until each step is consented to again …
    expect(useSettingsStore.getState().setupCompleted).toBe(false)
    expect(useSettingsStore.getState().permissionsReviewed).toBe(false)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)
    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()

    // … existing choices are kept, and the walkthrough starts over.
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(true)
    expect(useOnboardingStore.getState().progress).toMatchObject({
      step: 'account',
      consented: {},
      skipped: [],
      completed: false,
    })
    expect(renderClientMarkup(React.createElement(SetupWizard))).toContain('Your Account')
  })

  it('offers a redo-onboarding control in the Control Center', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/components/common/SettingsPanel.tsx'), 'utf8')
    expect(src).toContain('Redo onboarding')
    expect(src).toContain('useOnboardingStore.getState().restart()')
  })
})
