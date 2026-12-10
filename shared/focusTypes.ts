/**
 * Focus mode — detected, never asked for.
 *
 * Quiet hours are a schedule the user writes down. Focus mode is the other
 * half: noticing, from the same window title and rectangle Windows already
 * publishes, that this is a bad moment to interrupt — a fullscreen game or
 * video, a call on Zoom or Teams, a slide show — and holding every proactive
 * action until it is over.
 *
 * The rules live here so the main process (which sees the window), the
 * renderer (which shows why it is paused) and the tests all apply one rule.
 */

/** Why proactive actions are being held right now. */
export type FocusReason = 'fullscreen' | 'call' | 'presentation'

/** What the main process last saw. `reason: null` means "not in focus mode". */
export interface FocusState {
  reason: FocusReason | null
  /** The process that triggered it, lowercased ("zoom", "powerpnt"), when known. */
  app: string | null
  /** Epoch ms of the sample that started (or last confirmed) the current state. */
  since: number
}

export const NO_FOCUS: FocusState = { reason: null, app: null, since: 0 }

/** What one probe of the foreground window reports. */
export interface ForegroundWindow {
  title: string
  process: string
  className: string
  /** Screen coordinates of the window's outer rectangle. */
  rect: { x: number; y: number; width: number; height: number } | null
}

export interface DisplayBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Conferencing apps: when one of these owns the foreground window, a call is
 * very likely on. Chat apps (Slack, Discord) are deliberately absent — having
 * them open says nothing about a call, and a wrong pause is worse than none.
 */
export const CALL_APP_PROCESSES: readonly string[] = [
  'zoom',
  'ms-teams',
  'teams',
  'webex',
  'webexmta',
  'gotomeeting',
  'skype',
  'skypeapp',
  'bluejeans',
  'ringcentral',
]

/** Titles a meeting window carries inside a browser, where the process says nothing. */
const CALL_TITLE =
  /\b(?:zoom (?:group )?meeting|microsoft teams (?:meeting|call)|webex meeting|gotomeeting session|google meet)\b/i

/** Windows classes that exist only while a slide show is running. */
const PRESENTATION_CLASSES: readonly string[] = ['screenclass', 'pptlivess', 'pptslideview']

/** A window counts as fullscreen once it covers this share of one display. A maximized window leaves ~4% for the taskbar. */
const FULLSCREEN_COVERAGE = 0.985

const normalize = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '')

export function isCallProcess(process: string): boolean {
  return CALL_APP_PROCESSES.includes(normalize(process))
}

export function isPresentationWindow(className: string, title = ''): boolean {
  return PRESENTATION_CLASSES.includes(normalize(className)) || /\bpowerpoint slide show\b/i.test(title)
}

/** A call is on when a conferencing app is in front, or a meeting tab is. */
export function isCallWindow(win: Pick<ForegroundWindow, 'process' | 'title'>): boolean {
  if (isCallProcess(win.process)) return true
  return CALL_TITLE.test(win.title)
}

/** True when the window covers essentially all of any one display. */
export function isFullscreenWindow(win: Pick<ForegroundWindow, 'rect'>, displays: readonly DisplayBounds[]): boolean {
  const r = win.rect
  if (!r || r.width <= 0 || r.height <= 0) return false
  return displays.some((d) => {
    if (d.width <= 0 || d.height <= 0) return false
    const overlapX = Math.max(0, Math.min(r.x + r.width, d.x + d.width) - Math.max(r.x, d.x))
    const overlapY = Math.max(0, Math.min(r.y + r.height, d.y + d.height) - Math.max(r.y, d.y))
    return (overlapX * overlapY) / (d.width * d.height) >= FULLSCREEN_COVERAGE
  })
}

/**
 * Decide the focus reason for one foreground window. The most specific reason
 * wins: a slide show is also fullscreen, but "presentation" is the truth.
 */
export function detectFocus(
  win: ForegroundWindow | null | undefined,
  displays: readonly DisplayBounds[],
): FocusReason | null {
  if (!win || typeof win !== 'object') return null
  const title = typeof win.title === 'string' ? win.title : ''
  const process = normalize(win.process)
  const className = normalize(win.className)
  if (!process && !title && !className) return null

  if (isPresentationWindow(className, title)) return 'presentation'
  if (isCallWindow({ process, title })) return 'call'
  if (isFullscreenWindow({ rect: win.rect ?? null }, displays)) return 'fullscreen'
  return null
}

/** The next state after seeing `win`: a new reason starts the clock, the same reason keeps it. */
export function nextFocusState(
  previous: FocusState,
  win: ForegroundWindow | null | undefined,
  displays: readonly DisplayBounds[],
  now: number,
): FocusState {
  const reason = detectFocus(win, displays)
  if (reason === null) return { reason: null, app: null, since: 0 }
  const app = normalize(win?.process) || null
  if (previous.reason === reason && previous.app === app) return { reason, app, since: previous.since }
  return { reason, app, since: now }
}

/** Accept only a well-formed state from across the IPC bridge. */
export function validFocusState(value: unknown): FocusState {
  if (!value || typeof value !== 'object') return { ...NO_FOCUS }
  const { reason, app, since } = value as Partial<FocusState>
  if (reason !== 'fullscreen' && reason !== 'call' && reason !== 'presentation') return { ...NO_FOCUS }
  return {
    reason,
    app: typeof app === 'string' && app ? app.slice(0, 60) : null,
    since: typeof since === 'number' && Number.isFinite(since) ? since : 0,
  }
}

/** How a reason reads in Settings and in the tray. */
export function describeFocus(state: FocusState): string {
  const app = state.app ? ` (${state.app})` : ''
  switch (state.reason) {
    case 'presentation':
      return `Presentation${app}`
    case 'call':
      return `Video call${app}`
    case 'fullscreen':
      return `Fullscreen app${app}`
    default:
      return 'Focus mode'
  }
}
