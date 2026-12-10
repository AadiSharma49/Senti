import {
  describeMoment,
  describeRemaining,
  timerName,
  type Reminder,
} from '../../../shared/reminderTypes'
import type { UpdateSnapshot } from '../../../shared/updateTypes'
import { screenContextAllowed } from './permissionCatalog'
import { deviceLang } from './greetingService'
import { useReminderStore } from '../state/reminderStore'
import { useScreenContextStore, type ScreenContext } from '../state/screenContextStore'
import { useSettingsStore } from '../state/settingsStore'
import { useUpdateStore } from '../state/updateStore'

/**
 * dailyBriefing — a concise, once-a-day summary of things genuinely worth a
 * heads-up: pending reminders/timers, low disk space or a pending update, and
 * recent notable screen context (only when background screen watching is on).
 *
 * Built deterministically on-device so it works offline, never leaks private
 * context just to ask whether anything is notable, never becomes a wall of
 * text, and returns `null` (silent skip) when nothing needs attention.
 */

/** Warn when free space drops below 15 GB or disk usage reaches 95%+. */
export const LOW_DISK_FREE_GB = 15
export const LOW_DISK_USED_PCT = 95
/** Look back up to 12 hours for notable screen context observations. */
export const RECENT_SCREEN_CONTEXT_MS = 12 * 60 * 60_000
/** Hard bounds so a briefing stays a short spoken/toast line, never a wall of text. */
export const MAX_NOTIFICATION_CHARS = 220
export const MAX_BRIEFING_CHARS = 240

export type DailyBriefingTopic = 'reminders' | 'disk' | 'update' | 'screen'

export interface DiskHealthSample {
  drive: string
  freeGB: number
  totalGB?: number
  usedPct?: number
}

export type UpdateHealthSample = Pick<
  UpdateSnapshot,
  'status' | 'availableVersion' | 'stagedReady' | 'stagedVersion'
>

export interface DailyBriefingInput {
  now?: number
  briefingTime?: string
  locale?: string
  reminders?: Reminder[]
  disks?: DiskHealthSample[]
  update?: UpdateHealthSample | null
  screenContextEnabled?: boolean
  screenObservations?: ScreenContext[]
}

export interface DailyBriefingSummary {
  /** Spoken line (also shown on the HUD and logged in proactive history). */
  spoken: string
  /** Toast notification body (title is already "Daily briefing"). */
  notification: string
  /** Plain-language audit reason for Recent Proactive Activity. */
  reason: string
  /** Categories that had something notable to report. */
  topics: DailyBriefingTopic[]
}

const IDLE_SCREEN_PATTERN =
  /\b(?:empty desktop|desktop wallpaper|lock screen|screensaver|blank screen|no active windows?|nothing notable)\b/i
const TRIVIAL_SCREEN_LABEL =
  /^(?:idle|nothing|none|unknown|desktop|empty desktop|blank screen|lock screen|screensaver)\.?$/i
const SELF_APP_PATTERN = /^(?:senti|sentinel|electron)$/i

function cleanInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/[.?!;,\s]+$/, '')
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text
}

/** Word-boundary clamp so long titles or summaries never turn into a wall of text. */
function clampWords(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  const slice = normalized.slice(0, Math.max(1, maxChars - 1))
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[.?!;,\s]+$/, '')}…`
}

function ensureSentenceEnd(text: string): string {
  if (!text) return text
  return /[.?!…]$/.test(text) ? text : `${text}.`
}

function formatDueWhen(reminder: Reminder, now: number, locale?: string): string {
  const delta = reminder.dueAt - now
  if (reminder.kind === 'timer' || delta < 60 * 60_000) {
    const remaining = describeRemaining(delta)
    return remaining === 'now' ? 'now' : `in ${remaining}`
  }
  return describeMoment(reminder.dueAt, now, locale)
}

function summarizeReminders(reminders: Reminder[] | undefined, now: number, locale?: string): string | null {
  if (!Array.isArray(reminders) || reminders.length === 0) return null
  const upcoming = reminders
    .filter((r): r is Reminder => Boolean(r && typeof r === 'object' && Number.isFinite(r.dueAt) && r.dueAt > now))
    .sort((a, b) => a.dueAt - b.dueAt)

  if (upcoming.length === 0) return null

  const first = upcoming[0]
  const labelText = clampWords(cleanInline(first.text || ''), 40)
  const when = formatDueWhen(first, now, locale)

  if (upcoming.length === 1) {
    if (first.kind === 'timer') {
      const name = capitalize(timerName({ text: labelText, durationMs: first.durationMs }))
      return `${name} due ${when}.`
    }
    if (first.kind === 'alarm') {
      return labelText ? `Alarm ${when}: ${labelText}.` : `Alarm set ${when}.`
    }
    return labelText ? `Reminder ${when}: ${labelText}.` : `1 reminder due ${when}.`
  }

  const allTimers = upcoming.every((r) => r.kind === 'timer')
  const allReminders = upcoming.every((r) => r.kind === 'reminder')
  const noun = allTimers ? 'timers' : allReminders ? 'reminders' : 'reminders and timers'
  const firstDesc =
    first.kind === 'timer'
      ? `${timerName({ text: labelText, durationMs: first.durationMs })} ${when}`
      : first.kind === 'alarm'
        ? `${labelText ? `alarm (${labelText})` : 'alarm'} ${when}`
        : `${labelText || 'reminder'} ${when}`

  return `${upcoming.length} ${noun} pending, next is ${firstDesc}.`
}

function findLowDisks(disks: DiskHealthSample[] | undefined): DiskHealthSample[] {
  if (!Array.isArray(disks)) return []
  return disks
    .filter((d): d is DiskHealthSample => {
      if (!d || typeof d.drive !== 'string' || !d.drive.trim()) return false
      if (typeof d.freeGB !== 'number' || !Number.isFinite(d.freeGB) || d.freeGB < 0) return false
      if (typeof d.totalGB === 'number' && (!Number.isFinite(d.totalGB) || d.totalGB <= 0)) return false
      const lowFree = d.freeGB < LOW_DISK_FREE_GB
      const highUsed = typeof d.usedPct === 'number' && Number.isFinite(d.usedPct) && d.usedPct >= LOW_DISK_USED_PCT
      return lowFree || highUsed
    })
    .sort((a, b) => a.freeGB - b.freeGB)
}

function formatFreeGB(freeGB: number): string {
  return `${Number(freeGB.toFixed(1))} GB free`
}

function summarizeDisk(disks: DiskHealthSample[] | undefined): string | null {
  const low = findLowDisks(disks)
  if (low.length === 0) return null
  if (low.length === 1) {
    return `Low disk space on ${low[0].drive.trim()} (${formatFreeGB(low[0].freeGB)})`
  }
  return `Low disk space on ${low[0].drive.trim()} (${formatFreeGB(low[0].freeGB)}) and ${low[1].drive.trim()} (${formatFreeGB(low[1].freeGB)})`
}

function formatVersion(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`
}

function summarizeUpdate(update: UpdateHealthSample | null | undefined): string | null {
  if (!update || typeof update !== 'object') return null
  const stagedVersion = typeof update.stagedVersion === 'string' ? update.stagedVersion.trim() : ''
  const availableVersion = typeof update.availableVersion === 'string' ? update.availableVersion.trim() : ''

  if (update.stagedReady && stagedVersion) {
    return `update ${formatVersion(stagedVersion)} is ready to install`
  }
  if (update.status === 'ready' && (stagedVersion || availableVersion)) {
    return `update ${formatVersion(stagedVersion || availableVersion)} is ready to install`
  }
  if ((update.status === 'available' || update.status === 'downloading') && availableVersion) {
    return `update ${formatVersion(availableVersion)} is available`
  }
  return null
}

function isSelfObservation(obs: ScreenContext, text: string): boolean {
  const apps = Array.isArray(obs.apps) ? obs.apps.filter((a) => typeof a === 'string' && a.trim()) : []
  if (apps.length > 0 && apps.every((a) => SELF_APP_PATTERN.test(a.trim()))) return true
  return apps.length === 0 && /\b(?:sentinel|control center)\b/i.test(text)
}

function firstSentence(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  const match = compact.match(/^(.+?)(?:[.!?](?:\s|$)|$)/)
  return cleanInline(match ? match[1] : compact)
}

function summarizeScreenContext(
  enabled: boolean | undefined,
  observations: ScreenContext[] | undefined,
  now: number,
): string | null {
  if (!enabled || !Array.isArray(observations) || observations.length === 0) return null

  const notable = observations.filter((obs): obs is ScreenContext => {
    if (!obs || typeof obs !== 'object') return false
    if (typeof obs.ts !== 'number' || !Number.isFinite(obs.ts)) return false
    if (obs.fresh === false) return false
    const age = now - obs.ts
    if (age > RECENT_SCREEN_CONTEXT_MS || age < -60_000) return false
    if (obs.activity === 'idle') return false

    const rawText = cleanInline(String(obs.summary || obs.label || ''))
    if (!rawText || TRIVIAL_SCREEN_LABEL.test(rawText) || IDLE_SCREEN_PATTERN.test(rawText)) return false
    if (isSelfObservation(obs, rawText)) return false
    return true
  })

  if (notable.length === 0) return null
  const latest = notable[notable.length - 1]
  const rawNote = firstSentence(String(latest.summary || '')) || cleanInline(String(latest.label || ''))
  if (!rawNote) return null

  const note = clampWords(rawNote, 68)
  return ensureSentenceEnd(`Recent screen focus: ${note}`)
}

export function buildDailyBriefingSummary(input: DailyBriefingInput): DailyBriefingSummary | null {
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const topics: DailyBriefingTopic[] = []
  const sentences: string[] = []

  const reminderLine = summarizeReminders(input.reminders, now, input.locale)
  if (reminderLine) {
    topics.push('reminders')
    sentences.push(reminderLine)
  }

  const diskClause = summarizeDisk(input.disks)
  const updateClause = summarizeUpdate(input.update)
  if (diskClause) topics.push('disk')
  if (updateClause) topics.push('update')
  if (diskClause && updateClause) {
    sentences.push(`${diskClause}, and ${updateClause}.`)
  } else if (diskClause) {
    sentences.push(`${diskClause}.`)
  } else if (updateClause) {
    sentences.push(`${capitalize(updateClause)}.`)
  }

  const screenLine = summarizeScreenContext(input.screenContextEnabled, input.screenObservations, now)
  if (screenLine) {
    topics.push('screen')
    sentences.push(screenLine)
  }

  if (sentences.length === 0) return null

  const notification = ensureSentenceEnd(clampWords(sentences.join(' '), MAX_NOTIFICATION_CHARS))
  const spoken = ensureSentenceEnd(clampWords(`Daily briefing: ${notification}`, MAX_BRIEFING_CHARS))
  const reason = input.briefingTime
    ? `Scheduled daily briefing (${input.briefingTime}).`
    : 'Scheduled daily briefing.'

  return { spoken, notification, reason, topics }
}

/**
 * Gather pending reminders, disk/update health, and (when permitted) recent
 * screen context. Aborts immediately and returns `null` if `allowed()` flips
 * false at any point before or during the reads.
 */
export async function collectDailyBriefing(
  allowed: () => boolean,
  now = Date.now(),
): Promise<DailyBriefingSummary | null> {
  if (!allowed()) return null
  const bridge = globalThis.window?.senti

  let reminders: Reminder[] = []
  try {
    if (typeof bridge?.reminderList === 'function') {
      const list = await bridge.reminderList()
      if (!allowed()) return null
      reminders = Array.isArray(list) ? list : []
    } else {
      reminders = useReminderStore.getState().pending
    }
  } catch {
    reminders = useReminderStore.getState().pending
  }
  if (!allowed()) return null

  let disks: DiskHealthSample[] = []
  try {
    if (typeof bridge?.systemInfo === 'function') {
      const snap = await bridge.systemInfo(true)
      if (!allowed()) return null
      if (Array.isArray(snap?.disks)) disks = snap.disks
    } else if (typeof bridge?.statusVitals === 'function') {
      const vitals = await bridge.statusVitals()
      if (!allowed()) return null
      if (vitals?.disk) disks = [vitals.disk]
    }
  } catch {
    disks = []
  }
  if (!allowed()) return null

  let update: UpdateHealthSample | null = null
  try {
    if (typeof bridge?.updateGetState === 'function') {
      const snap = await bridge.updateGetState()
      if (!allowed()) return null
      update = snap ?? useUpdateStore.getState().snapshot
    } else {
      update = useUpdateStore.getState().snapshot
    }
  } catch {
    update = useUpdateStore.getState().snapshot
  }
  if (!allowed()) return null

  const settings = useSettingsStore.getState()
  const screenEnabled = screenContextAllowed(settings.permissions)
  const screenState = useScreenContextStore.getState()
  const screenObservations = screenEnabled
    ? screenState.history.length > 0
      ? screenState.history
      : screenState.current
        ? [screenState.current]
        : []
    : []

  return buildDailyBriefingSummary({
    now,
    briefingTime: settings.dailyBriefing.time,
    locale: deviceLang(),
    reminders,
    disks,
    update,
    screenContextEnabled: screenEnabled,
    screenObservations,
  })
}
