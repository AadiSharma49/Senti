import React from 'react'
import fs from 'fs'
import path from 'path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The permission flow must never reach the network or load the speech model.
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
import PermissionList from '../src/components/common/PermissionList'
import MicPicker from '../src/components/common/MicPicker'
import { audioCapture } from '../src/services/audioCapture'
import { answerLocalCommand } from '../src/services/localCommands'
import * as share from '../src/services/screenShare'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'
import { useDeviceStore } from '../src/state/deviceStore'
import { useWakeStore } from '../src/state/wakeStore'
import {
  PERMISSION_CATALOG,
  micCaptureAllowed,
  remoteScreenAllowed,
  screenContextAllowed,
  screenShareAllowed,
  togglePermission,
} from '../src/services/permissionCatalog'

/**
 * Sync Zustand's SSR snapshot (`getInitialState`) to client `getState()` for
 * `renderToStaticMarkup` assertions, restoring cleanly afterwards.
 */
function renderClientMarkup(element: React.ReactElement): string {
  const stores = [useSettingsStore, useDeviceStore, useWakeStore]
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

describe('unified permission onboarding & Settings control', () => {
  let storage: Map<string, string>
  let openApp: ReturnType<typeof vi.fn>
  let display: ReturnType<typeof vi.fn>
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
    openApp = vi.fn().mockResolvedValue({ ok: true, label: 'Chrome', focused: false })
    display = vi.fn(async () => fakeDisplayStream())
    vi.stubGlobal('window', {
      senti: {
        openApp,
        hudShow: vi.fn().mockResolvedValue(true),
        hudHide: vi.fn().mockResolvedValue(true),
        keepAwake: vi.fn().mockResolvedValue(true),
        persistSetupCompleted: vi.fn().mockResolvedValue(true),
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
    })
    useDeviceStore.setState({ linked: false, loading: false })
  })

  afterEach(async () => {
    useWakeStore.getState().stop()
    await share.stopScreenShare()
    useSettingsStore.setState({
      permissions: { ...DEFAULT_PERMISSIONS },
      setupCompleted: false,
      permissionsReviewed: false,
    })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('the catalog covers EVERY permission exactly once, each with a plain-language what and why', () => {
    const keys = Object.keys(DEFAULT_PERMISSIONS).sort()
    expect(PERMISSION_CATALOG.map((p) => p.key).sort()).toEqual(keys)
    expect(new Set(PERMISSION_CATALOG.map((p) => p.title)).size).toBe(PERMISSION_CATALOG.length)
    for (const p of PERMISSION_CATALOG) {
      expect(p.what.length).toBeGreaterThan(20)
      expect(p.why.length).toBeGreaterThan(20)
    }
  })

  it('onboarding and Settings render the SAME permission list (shared component, shared toggle)', () => {
    const settingsSrc = fs.readFileSync(path.join(__dirname, '../src/components/common/SettingsPanel.tsx'), 'utf8')
    const wizardSrc = fs.readFileSync(path.join(__dirname, '../src/components/onboarding/SetupWizard.tsx'), 'utf8')
    const stepSrc = fs.readFileSync(path.join(__dirname, '../src/components/onboarding/PermissionsStep.tsx'), 'utf8')
    expect(settingsSrc).toContain('<PermissionList')
    expect(wizardSrc).toContain('<PermissionsStep')
    expect(stepSrc).toContain('<PermissionList')
    // Both UIs flip switches through the one shared toggle, not bespoke logic.
    const listSrc = fs.readFileSync(path.join(__dirname, '../src/components/common/PermissionList.tsx'), 'utf8')
    expect(listSrc).toContain('togglePermission(p.key)')
  })

  it('the onboarding permissions step shows every permission with a live on/off toggle', () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, cleanup: true } })
    const html = renderClientMarkup(React.createElement(SetupWizard, { initialStep: 'permissions' }))
    expect(html).toContain('What Sentinel may do')
    // renderToStaticMarkup escapes '&' in titles ("Open & focus apps").
    const esc = (s: string) => s.replace(/&/g, '&amp;')
    for (const p of PERMISSION_CATALOG) {
      expect(html).toContain(esc(p.title))
      expect(html).toContain(`aria-label="${esc(p.title)}"`)
    }
    // The "why" explanation is shown during onboarding.
    expect(html).toContain(PERMISSION_CATALOG[0].why)
    const enabledCount = Object.values({ ...DEFAULT_PERMISSIONS, cleanup: true }).filter(Boolean).length
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(enabledCount)
    expect((html.match(/aria-pressed="false"/g) ?? []).length).toBe(PERMISSION_CATALOG.length - enabledCount)
  })

  it('declining voice during onboarding blocks the microphone — no OS prompt, no listening', async () => {
    // The user flips "Talk to Sentinel anywhere" off on the permissions step.
    togglePermission('alwaysListening')
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(false)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)

    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()
    expect(useWakeStore.getState().state).toBe('off')

    // The mic picker itself refuses to open a device while the permission is off.
    const html = renderClientMarkup(React.createElement(MicPicker))
    expect(html).toContain('Microphone access is off')
    expect(html).not.toContain('Use this microphone')
  })

  it('declining desktop & screen permissions during onboarding blocks the related features', async () => {
    // Decline opening apps: the local fast path must refuse, not act.
    togglePermission('openApps')
    const reply = await answerLocalCommand('open chrome')
    expect(reply?.text).toMatch(/not allowed to open apps/)
    expect(openApp).not.toHaveBeenCalled()
    expect(apiMock).not.toHaveBeenCalled()

    // Screen coupling: watching requires looking; revoking looking revokes watching.
    togglePermission('watchScreen', true)
    expect(useSettingsStore.getState().permissions.watchScreen).toBe(true)
    expect(useSettingsStore.getState().permissions.seeScreen).toBe(true)
    expect(screenContextAllowed(useSettingsStore.getState().permissions)).toBe(true)
    togglePermission('seeScreen', false)
    expect(useSettingsStore.getState().permissions.watchScreen).toBe(false)
    expect(screenContextAllowed(useSettingsStore.getState().permissions)).toBe(false)

    // Declining screen share: getDisplayMedia is never called.
    togglePermission('screenShare')
    expect(screenShareAllowed(useSettingsStore.getState().permissions)).toBe(false)
    expect(await share.startScreenShare()).toBe(false)
    expect(display).not.toHaveBeenCalled()

    // Remote control is off by default: a remote session cannot take the screen.
    expect(remoteScreenAllowed(useSettingsStore.getState().permissions)).toBe(false)
    expect(await share.getScreenStream('verified-session')).toBeNull()
    expect(display).not.toHaveBeenCalled()
  })

  it('a fresh install never triggers the mic prompt before the permission flow, even with recommended defaults on', async () => {
    // Recommended default is voice ON, but setup is not finished and the
    // permissions step has not been reviewed — the OS prompt must stay shut.
    expect(useSettingsStore.getState().permissions.alwaysListening).toBe(true)
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(false)
    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()
  })

  it('finishing onboarding persists the chosen permissions and the consent marker', () => {
    togglePermission('cleanup', true)
    togglePermission('closeApps', true)
    togglePermission('clipboardSync', true)
    useSettingsStore.getState().markPermissionsReviewed()
    useSettingsStore.getState().setSetupCompleted(true)

    expect(storage.get('senti:permissionsReviewed')).toBe('true')
    const saved = JSON.parse(storage.get('senti:permissions') ?? '{}')
    expect(saved.cleanup).toBe(true)
    expect(saved.closeApps).toBe(true)
    expect(saved.clipboardSync).toBe(true)
    expect(storage.get('senti:clipboardSyncOptIn')).toBe('1')
  })

  it('re-enabling a declined permission in Settings works immediately — no reinstall, no restart', async () => {
    // 1. Decline voice and app-opening during onboarding, then finish setup.
    togglePermission('alwaysListening')
    togglePermission('openApps')
    useSettingsStore.getState().markPermissionsReviewed()
    useSettingsStore.getState().setSetupCompleted(true)
    await useWakeStore.getState().start()
    expect(micStart).not.toHaveBeenCalled()

    // 2. Later, in the Control Center, the user flips the SAME switch back on.
    togglePermission('alwaysListening')
    expect(micCaptureAllowed(useSettingsStore.getState())).toBe(true)

    // The running app picks it up right away — the same store/service instances.
    await useWakeStore.getState().start()
    expect(micStart).toHaveBeenCalledTimes(1)
    expect(useWakeStore.getState().state).toBe('listening')
    useWakeStore.getState().stop()

    // The Settings list reflects the re-enabled permission immediately.
    const html = renderClientMarkup(React.createElement(PermissionList))
    const enabledCount = Object.values(useSettingsStore.getState().permissions).filter(Boolean).length
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(enabledCount)

    // 3. App-opening works again too, through the very same toggle path.
    togglePermission('openApps')
    const reply = await answerLocalCommand('open chrome')
    expect(openApp).toHaveBeenCalledWith('chrome')
    expect(reply?.text).not.toMatch(/not allowed/)
  })

  it('re-enabling screen share in Settings lets sharing start again without a restart', async () => {
    togglePermission('screenShare') // decline
    expect(await share.startScreenShare()).toBe(false)
    expect(display).not.toHaveBeenCalled()

    togglePermission('screenShare') // re-grant in Settings
    expect(await share.startScreenShare()).toBe(true)
    expect(display).toHaveBeenCalledTimes(1)
    await share.stopScreenShare()
  })
})
