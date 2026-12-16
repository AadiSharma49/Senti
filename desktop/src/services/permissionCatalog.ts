import { useSettingsStore, type SettingsState } from '../state/settingsStore'

/**
 * permissionCatalog — the ONE list of everything Sentinel can be allowed to do.
 *
 * First-run onboarding and the Control Center render this same catalog, so a
 * permission can never be explained one way during setup and governed by a
 * different switch later. Each entry says, in plain language, what turning it
 * on lets Sentinel do and why you might want it.
 *
 * The gate helpers at the bottom are the only sanctioned way to decide whether
 * an OS-level capture (microphone / screen) may be opened: a feature must never
 * call getUserMedia/getDisplayMedia on its own initiative — the user grants the
 * permission here (onboarding) or in Settings, and the feature checks the gate.
 */

export type PermissionName = keyof SettingsState['permissions']
export type PermissionFlags = SettingsState['permissions']

export interface PermissionInfo {
  key: PermissionName
  title: string
  /** Plain language: what turning this on lets Sentinel do. */
  what: string
  /** Plain language: why you might want it (and why you might not). */
  why: string
  /** The OS-level prompt this capability can trigger, if any. */
  osPrompt: 'microphone' | 'screen' | null
  /** Turning this on also requires this other permission to be on. */
  requires?: PermissionName
}

export const PERMISSION_CATALOG: readonly PermissionInfo[] = [
  {
    key: 'alwaysListening',
    title: 'Talk to Sentinel anywhere',
    what: 'Say its name, say hello, or press Ctrl+Shift+Space — then just talk, like a call. Listening happens only on this PC; audio is never uploaded.',
    why: 'This is how you talk to Sentinel hands-free. With it off, the wake word and voice commands do nothing and the microphone is never opened.',
    osPrompt: 'microphone',
  },
  {
    key: 'openApps',
    title: 'Open & focus apps',
    what: '“Open Chrome”, “switch to VS Code”, “pull up YouTube”. Restricted to allowlisted safe apps.',
    why: 'Launch and switch between your everyday apps by voice instead of hunting for icons.',
    osPrompt: null,
  },
  {
    key: 'files',
    title: 'Open & reveal local files and folders',
    what: '“Open my downloads”, “find my resume”, “show budget in File Explorer”. Scoped to your user folders on this PC — never edits, deletes, or sends them to other devices.',
    why: 'Ask for a document or folder and Sentinel opens it, so you don’t have to dig through File Explorer.',
    osPrompt: null,
  },
  {
    key: 'readDocuments',
    title: 'Read & summarize my documents when I ask',
    what: '“Summarize report.pdf”, “what does my lease say”, or drop a file onto the Control Center. Reads PDF, Word (.docx), text, Markdown and source files from your Desktop, Documents, Downloads, Pictures, Videos and Music folders. Every file asks for your approval first, and only a bounded part of it is sent.',
    why: 'Ask about a document instead of reading it yourself. Long files are split into parts, so you are told which part was read. Turn this off and no file contents are ever read or sent.',
    osPrompt: null,
  },
  {
    key: 'remoteFiles',
    title: 'Let my other devices browse and download files',
    what: 'Your other devices can list files and download copies from this PC’s supported user folders. File names and contents are sent through the Sentinel server. Off by default.',
    why: 'Get a file off this PC when you’re away. Leave this off if you only want to open files locally. If you’ve enabled action confirmations, you must approve each request on this PC.',
    osPrompt: null,
  },
  {
    key: 'seeScreen',
    title: 'Look at my screen when I ask',
    what: '“Take a screenshot”, “help me with this”, “what does this error mean”. A saved screenshot stays on this PC. Screen questions send one frame to the server for analysis.',
    why: 'Needed for “what does this error mean” help. Sentinel only sees the screen at the moment you ask it to look.',
    osPrompt: 'screen',
  },
  {
    key: 'watchScreen',
    title: 'Watch my screen in the background',
    what: 'Sends a downscaled frame to the server for analysis when your screen changes (checks about every 3 seconds). Shows a red stop badge the whole time. Off by default.',
    why: 'Answers are about what you’re actually doing, without re-explaining. Leave it off and you can still ask Sentinel to look when you want.',
    osPrompt: 'screen',
    requires: 'seeScreen',
  },
  {
    key: 'screenShare',
    title: 'Share screen to my devices',
    what: 'Stream this PC live to your own phone/laptop. Shows a red badge while active.',
    why: 'See this PC’s screen from your own phone or laptop. Sharing requests from another device need approval on this PC.',
    osPrompt: 'screen',
  },
  {
    key: 'clipboardSync',
    title: 'Sync clipboard between my devices',
    what: 'Copy on this PC, paste on your laptop (and back). Text only — uploads everything you copy (including passwords) while enabled. Off by default.',
    why: 'Copy here, paste there. Leave it off if you copy passwords — everything you copy is uploaded while it’s on.',
    osPrompt: null,
  },
  {
    key: 'remoteControl',
    title: 'Allow remote control of this PC',
    what: 'Let another of your devices drive this mouse and keyboard. Needs a remote PIN below. A banner shows the whole time, and you can stop it instantly.',
    why: 'Drive this PC from another of your devices, protected by your remote PIN. Off means no device can control this machine.',
    osPrompt: null,
  },
  {
    key: 'proactive',
    title: 'Let Sentinel talk to me first',
    what: 'Sentinel uses the active window title, not a screenshot, to learn your habits and offer occasional nudges. It steps aside during quiet hours, fullscreen apps, video calls, presentations, and sustained work in an IDE or terminal (based on system idle time, not keystrokes). Turn this off to stop automatic observation, learning, and nudges.',
    why: 'Sentinel can offer a timely heads-up instead of only answering when spoken to.',
    osPrompt: null,
  },
  {
    key: 'systemControl',
    title: 'Volume and locking',
    what: '“Turn it up”, “lock my PC”.',
    why: 'Quick hands-free controls — adjust the volume or lock the PC as you walk away.',
    osPrompt: null,
  },
  {
    key: 'closeApps',
    title: 'Close running apps',
    what: '“Close Chrome”. Off by default.',
    why: 'Tidy up running apps on request. Off by default because closing an app can lose unsaved work.',
    osPrompt: null,
  },
  {
    key: 'cleanup',
    title: 'Delete temporary files',
    what: 'Frees disk space. Off by default.',
    why: 'Reclaim disk space on request. Off by default because it deletes files.',
    osPrompt: null,
  },
  {
    key: 'codeBridge',
    title: 'Use the VS Code bridge',
    what: 'Read the active file or your selection to explain or review it, make edits, check Git or run test tasks in one paired VS Code workspace. Pairing happens in the Control Center, and VS Code asks before writes.',
    why: 'Drive your editor by voice while every write stays inside the one workspace you chose to pair.',
    osPrompt: null,
  },
  {
    key: 'typeText',
    title: 'Type text into other windows',
    what: 'A macro step can type up to 500 characters into whichever window is in front — exactly as if you typed it, newlines included. Never into Sentinel\'s own window. Off by default.',
    why: 'Lets a recorded routine fill in a box or a line for you. Leave it off if you record anything private: typed text is kept on this PC only, but it is typed wherever the focus is.',
    osPrompt: null,
  },
]

/** Look up one catalog entry. Throws for an unknown key — a typo must fail loudly. */
export function permissionInfo(key: PermissionName): PermissionInfo {
  const info = PERMISSION_CATALOG.find((p) => p.key === key)
  if (!info) throw new Error(`Unknown permission: ${key}`)
  return info
}

/**
 * The settings patch for flipping one switch, including the screen coupling:
 * background watching needs on-demand looking, and revoking looking also
 * revokes watching. Pure so onboarding, Settings and tests share one rule.
 */
export function permissionPatch(
  perms: PermissionFlags,
  key: PermissionName,
  next: boolean
): Partial<PermissionFlags> {
  if (key === 'watchScreen' && next && !perms.seeScreen) {
    return { watchScreen: true, seeScreen: true }
  }
  if (key === 'seeScreen' && !next && perms.watchScreen) {
    return { seeScreen: false, watchScreen: false }
  }
  return { [key]: next }
}

/**
 * Flip one permission from an explicit user action (onboarding or Settings).
 * Both UIs call THIS, so a toggle behaves identically wherever it is rendered.
 */
export function togglePermission(key: PermissionName, next?: boolean): void {
  const store = useSettingsStore.getState()
  const value = next ?? !store.permissions[key]
  store.setPermissions(permissionPatch(store.permissions, key, value))
  // An explicit toggle IS the user reviewing permissions — in onboarding or
  // in Settings, it counts as consent to the choice being made.
  store.markPermissionsReviewed()
}

// --- OS-capture gates ------------------------------------------------------
//
// A feature may only open the microphone or capture the screen when the user
// has granted the governing permission through the explicit flow. Nothing here
// requests anything — these are checks, and a `false` means "stay off".

export interface ConsentState {
  permissions: PermissionFlags
  setupCompleted: boolean
  permissionsReviewed: boolean
}

/**
 * The microphone may be opened only when voice is on AND the user has been
 * through the permission flow (or finished a legacy setup). A fresh install
 * that has not reached the permissions step must never trigger the OS mic
 * prompt, even though the recommended default for voice is on.
 */
export function micCaptureAllowed(s: ConsentState): boolean {
  return s.permissions.alwaysListening === true && (s.permissionsReviewed || s.setupCompleted)
}

/** Manual screen sharing to the user's own devices. */
export function screenShareAllowed(p: PermissionFlags): boolean {
  return p.screenShare === true
}

/** Background screen context sampling. */
export function screenContextAllowed(p: PermissionFlags): boolean {
  return p.watchScreen === true && p.seeScreen === true
}

/** A verified remote session taking this PC's screen. */
export function remoteScreenAllowed(p: PermissionFlags): boolean {
  return p.remoteControl === true
}
