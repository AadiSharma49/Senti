import type { SystemSnapshot } from '../vite-env'
import { habitsContext } from './reflection'
import { authorizeAction, logAttempt, recheckActionAuthorization } from './actionConsent'
import { normalizeCommand } from './localCommands'

const SYSTEM_VITALS_RE =
  /^(?:why is (?:my |this )(?:computer|pc|laptop) (?:so )?slow|(?:check|show me|tell me) (?:my |the |this )?(?:pc vitals|system vitals|system performance|memory usage|disk usage))$/

export function isSystemContextQuery(text: string): boolean {
  return SYSTEM_VITALS_RE.test(normalizeCommand(text))
}

/** Cloud diagnostics are purpose-bound; a general chat must not collect activity history or foreground titles. */
export async function systemContextForRequest(text: string, signal?: AbortSignal): Promise<{ system?: string; denied?: string }> {
  if (!isSystemContextQuery(text)) return {}
  const action = 'read_system_context'
  const check = () => recheckActionAuthorization({ action, source: 'voice', auditTarget: 'PC vitals', signal })
  const denied = await authorizeAction({
    action, source: 'voice', target: 'PC vitals', signal,
    summary: 'Read PC vitals, including process names, and use them to answer this question on the server.',
  }) ?? check()
  if (denied) return { denied }
  try {
    const snap = await window.senti?.systemInfo?.(false)
    const interrupted = check()
    if (interrupted) return { denied: interrupted }
    if (snap) {
      // Only vitals, not active-window details or the local activity journal.
      const system = describeSystem({ ...snap, activeWindow: undefined, habits: undefined })
      logAttempt(action, 'PC vitals', 'voice', 'executed', 'Read PC vitals for this answer.')
      return { system }
    }
  } catch {
    // Not all platform bridges can supply vitals.
  }
  logAttempt(action, 'PC vitals', 'voice', 'failed', 'Could not read PC vitals.')
  return {}
}

/**
 * systemInfo — a factual snapshot of THIS machine, gathered in the Electron
 * main process.
 *
 * This is Senti's real advantage over a cloud chatbot: it can look at the
 * computer it lives on. "Why is my PC slow?" gets answered with your actual
 * numbers instead of generic advice.
 *
 * Read-only and deliberately narrow — memory, disk, top processes, startup
 * count. No file contents, no screen, no history.
 */
export async function getSystemSnapshot(allowed?: () => boolean): Promise<SystemSnapshot | null> {
  try {
    if (allowed && !allowed()) return null
    const snap = await window.senti?.systemInfo?.(!!allowed)
    if ((allowed && !allowed()) || !snap) return null
    // Fetched alongside, not inside, systemInfo: it shells out to PowerShell
    // and shouldn't be able to delay or fail the vitals everything else needs.
    try {
      const win = await window.senti?.activeWindow?.(!!allowed)
      if (allowed && !allowed()) return null
      if (win) snap.activeWindow = win
    } catch {
      // Not knowing the focused window is survivable.
    }
    try {
      if (allowed && !allowed()) return null
      const habits = await habitsContext()
      if (allowed && !allowed()) return null
      if (habits) snap.habits = habits
    } catch {
      if (allowed && !allowed()) return null
      // No journal yet, or it failed to read — Senti just knows less.
    }
    return snap
  } catch {
    return null
  }
}

/**
 * Compact the snapshot into a few lines of plain text for the assistant's
 * prompt. Sending prose rather than raw JSON keeps the token cost low and the
 * model's answers natural.
 */
export function describeSystem(s: SystemSnapshot): string {
  const lines: string[] = [
    `OS: ${s.os}`,
    `CPU: ${s.cpu} (${s.cores} cores)`,
    `Memory: ${s.ramUsedGB}GB used of ${s.ramTotalGB}GB (${s.ramUsedPct}%)`,
    `Uptime: ${s.uptimeHours}h`,
  ]

  if (s.disks?.length) {
    lines.push(
      'Disks: ' +
        s.disks.map((d) => `${d.drive} ${d.freeGB}GB free of ${d.totalGB}GB (${d.usedPct}% used)`).join('; ')
    )
  }
  if (s.topProcesses?.length) {
    lines.push('Top memory: ' + s.topProcesses.map((p) => `${p.name} ${p.memMB}MB`).join(', '))
  }
  if (typeof s.startupApps === 'number') {
    lines.push(`Startup apps: ${s.startupApps}`)
  }
  // What they're actually looking at, so "what am I doing?" and "why is my PC
  // slow?" can be answered about the real, current situation.
  if (s.activeWindow) {
    lines.push(`Focused right now: "${s.activeWindow.title}" (${s.activeWindow.process})`)
  }
  if (s.habits) {
    lines.push('', s.habits)
  }

  return lines.join('\n')
}
