import { NextResponse } from 'next/server'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { readJson } from '@/lib/http'
import {
  CRASH_REPORT_LIMITS,
  sanitizeCrashReport,
  toCrashSubmission,
  type CrashReportSubmission,
} from '../../../../../shared/crashReportTypes'

/**
 * Crash report inbox. The desktop posts a report ONLY after the person at
 * the PC has looked at it in Settings and confirmed a native dialog; the
 * server never asks for one and the desktop never sends one on its own.
 *
 * What arrives is treated as untrusted text, exactly like anything else that
 * crosses the wire: the whole body is validated against the report shape and
 * every string is scrubbed again here, so a modified client cannot use this
 * route to store personal information — or anything that is not a report.
 *
 * Nothing is written to the database. Reports are kept in a small in-memory
 * ring for the operator's logs and are gone on the next deploy; there is no
 * account, device or user attached to a report.
 */

export const runtime = 'nodejs'

/** A report is small by construction; anything larger is not a report. */
const MAX_BODY = 16 * 1024

/** Reports remembered per server process, for the operator's log only. */
const RING_LIMIT = 200
const ring: CrashReportSubmission[] = []

const log = (line: string) => console.log(`[crash-report] ${line}`)

export async function POST(req: Request) {
  // Token-authed (the desktop's linked device token), never callable from a browser.
  // Its own small budget: a report is a once-in-a-while, human-confirmed event.
  const auth = await authenticateDevice(req, 'crashReport')
  if (!auth.ok) return auth.response

  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response

  // The server never trusts a client's `sent` flag or anything outside the shape.
  const report = sanitizeCrashReport({ ...(read.body as object), sent: false, sentAt: null })
  if (!report || typeof (read.body as { env?: unknown })?.env !== 'object') {
    return NextResponse.json({ error: 'Not a crash report' }, { status: 400, headers: NO_STORE })
  }

  const stored = toCrashSubmission(report)
  ring.push(stored)
  if (ring.length > RING_LIMIT) ring.splice(0, ring.length - RING_LIMIT)

  log(`${report.kind} v${report.appVersion} ${report.env.platform}/${report.env.arch} ${report.env.runtime}: ${report.message.slice(0, CRASH_REPORT_LIMITS.messageMax)}`)
  for (const frame of report.stack.slice(0, 5)) log(`  ${frame}`)

  return NextResponse.json({ ok: true, id: stored.id }, { headers: NO_STORE })
}
