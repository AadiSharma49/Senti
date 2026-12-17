import { memo, useEffect, useRef, useState } from 'react'
import { BACKUP_LIMITS, type BackupInspectResult, type BackupPlan } from '../../../../shared/backupTypes'
import { applySettings, collectSettings, restoreSettings, snapshotSettings } from '../../services/backupSettings'
import { useConversationLogStore } from '../../state/conversationLogStore'
import { useProactiveLogStore } from '../../state/proactiveLogStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'
import StatusMessage from './StatusMessage'

/**
 * Save everything Sentinel keeps on this PC to one file, and restore it.
 *
 * Restoring never happens on a click alone: choosing a file validates it and
 * produces a plan — exactly what would be added, what is already here, and
 * which preferences would be overwritten — and nothing is applied until that
 * plan has been read and confirmed.
 */

type Preview = Extract<BackupInspectResult, { ok: true }>

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

const KINDS = [
  { key: 'memories', one: 'memory', many: 'memories', limit: BACKUP_LIMITS.memories },
  { key: 'reminders', one: 'reminder', many: 'reminders', limit: BACKUP_LIMITS.reminders },
  { key: 'conversations', one: 'conversation turn', many: 'conversation turns', limit: BACKUP_LIMITS.conversations },
] as const

/** One line per kind of data: what is added, what is left alone, what did not fit. */
function planLines(plan: BackupPlan): string[] {
  const lines: string[] = []
  for (const kind of KINDS) {
    const add = plan.add[kind.key]
    const present = plan.present[kind.key]
    const notAdded = plan.notAdded[kind.key]
    if (add) lines.push(`Add ${plural(add, kind.one, kind.many)}.`)
    if (present) lines.push(`${plural(present, kind.one, kind.many)} already on this PC — left as ${present === 1 ? 'it is' : 'they are'}.`)
    if (notAdded) lines.push(`${plural(notAdded, kind.one, kind.many)} could not be added: this PC already holds the maximum of ${kind.limit}.`)
  }
  if (plan.pastReminders) {
    lines.push(`${plural(plan.pastReminders, 'reminder', 'reminders')} already past ${plan.pastReminders === 1 ? 'its' : 'their'} time — not restored.`)
  }
  if (plan.unchangedSettings) {
    lines.push(`${plural(plan.unchangedSettings, 'setting', 'settings')} already match this PC.`)
  }
  return lines
}

function BackupSection() {
  const [busy, setBusy] = useState<'export' | 'choose' | 'apply' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const importRef = useRef<HTMLButtonElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  // The safe choice gets focus when the preview opens, so a stray Enter cannot restore.
  useEffect(() => {
    if (preview) cancelRef.current?.focus()
  }, [preview])

  const closePreview = () => {
    setPreview(null)
    importRef.current?.focus()
  }

  const saveBackup = async () => {
    setBusy('export')
    setError('')
    setNotice('')
    try {
      const result = await window.senti?.backupExport?.(collectSettings())
      if (!result) setError('Backups can only be saved from the Sentinel desktop app.')
      else if (result.ok && result.counts) {
        const { memories, reminders, conversations } = result.counts
        setNotice(`Backup saved with ${plural(memories, 'memory', 'memories')}, ${plural(reminders, 'reminder', 'reminders')} and ${plural(conversations, 'conversation turn', 'conversation turns')}.`)
      } else if (!result.canceled) {
        setError(result.error ?? 'No backup was saved.')
      }
    } catch (err) {
      setError(`No backup was saved: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const chooseBackup = async () => {
    setBusy('choose')
    setError('')
    setNotice('')
    try {
      const result = await window.senti?.backupInspect?.(collectSettings())
      if (!result) setError('Backups can only be restored from the Sentinel desktop app.')
      else if (result.ok) setPreview(result)
      else if (!result.canceled) setError(result.error)
    } catch (err) {
      setError(`That file could not be opened: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const cancelPreview = () => {
    if (preview) void window.senti?.backupCancel?.(preview.token)
    closePreview()
  }

  const restore = async () => {
    if (!preview) return
    setBusy('apply')
    setError('')
    setNotice('')
    const { token, settings, plan } = preview
    // Preferences first, because they are the half that can fail here and be
    // put back in this process; main applies its files only once they are in.
    const snapshot = snapshotSettings()
    try {
      applySettings(settings)
    } catch (err) {
      setBusy(null)
      setError(`Nothing was imported: ${err instanceof Error ? err.message : String(err)}.`)
      return
    }
    try {
      const result = await window.senti?.backupApply?.(token)
      if (!result?.ok) {
        restoreSettings(snapshot)
        setPreview(null)
        setError(result?.error ?? 'Nothing was imported.')
        return
      }
      const applied = result.applied ?? plan.add
      const parts: string[] = []
      if (applied.memories) parts.push(`added ${plural(applied.memories, 'memory', 'memories')}`)
      if (applied.reminders) parts.push(`added ${plural(applied.reminders, 'reminder', 'reminders')}`)
      if (applied.conversations) parts.push(`added ${plural(applied.conversations, 'conversation turn', 'conversation turns')}`)
      if (plan.settings.length) parts.push(`overwrote ${plural(plan.settings.length, 'setting', 'settings')}`)
      setNotice(parts.length ? `Restored: ${parts.join(', ')}.` : 'Restored. Everything in that backup was already on this PC.')
      // Main owns the policy and the files; take in what it now holds.
      useSettingsStore.getState().refreshFromMain()
      void useConversationLogStore.getState().refresh()
      useProactiveLogStore.getState().refresh()
      useUiStore.getState().bumpSettingsEpoch()
      setPreview(null)
      importRef.current?.focus()
    } catch (err) {
      restoreSettings(snapshot)
      setPreview(null)
      setError(`Nothing was imported: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const grants = preview?.plan.settings.filter((change) => change.grants) ?? []

  return (
    <section aria-labelledby="sentinel-backup-title" data-testid="backup-section" className="ds-card p-5">
      <div className="mb-3.5">
        <h4 id="sentinel-backup-title" className="section-title">
          Backup &amp; restore
        </h4>
        <p className="section-sub mt-1">
          Save what Sentinel keeps on this PC to one file — memories, pending reminders, conversation
          history and your preferences — and restore it here or on another PC. Restoring shows you
          exactly what would change before anything is applied, adds what is missing, and never
          deletes what is already here.
        </p>
      </div>

      <div className="flex flex-wrap gap-2.5">
        <button
          type="button"
          onClick={() => void saveBackup()}
          disabled={busy !== null}
          data-testid="backup-export"
          className="ds-btn ds-btn-primary"
        >
          {busy === 'export' ? 'Saving…' : 'Save a backup…'}
        </button>
        <button
          type="button"
          ref={importRef}
          onClick={() => void chooseBackup()}
          disabled={busy !== null}
          aria-expanded={preview !== null}
          aria-controls="sentinel-backup-preview"
          data-testid="backup-import"
          className="ds-btn ds-btn-secondary"
        >
          {busy === 'choose' ? 'Checking…' : 'Restore from a backup…'}
        </button>
      </div>

      {error && (
        <p role="alert" data-testid="backup-error" className="mt-3 text-xs text-status-danger-ink">
          {error}
        </p>
      )}
      <StatusMessage message={notice} tone="success" testId="backup-status" />

      {preview && (
        <div
          id="sentinel-backup-preview"
          role="group"
          aria-label="Review this backup before restoring"
          data-keep-open-on-escape=""
          data-testid="backup-preview"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            // Escape backs out of the preview; the Control Center stays open.
            event.preventDefault()
            event.stopPropagation()
            cancelPreview()
          }}
          className="ds-callout-accent mt-4 p-4"
        >
          <div className="ds-eyebrow mb-1">Review before restoring</div>
          <p className="break-all text-sm font-semibold text-primary" data-testid="backup-preview-file">
            {preview.fileName}
          </p>
          {Number.isFinite(preview.exportedAt) && (
            <p className="mt-0.5 text-xs text-muted">Made {WHEN.format(preview.exportedAt)}</p>
          )}

          <p className="mt-3 text-sm font-medium text-primary" data-testid="backup-plan-summary">
            {preview.summary}
          </p>
          {planLines(preview.plan).length > 0 && (
            <ul className="mt-2 grid gap-1 text-xs leading-relaxed text-secondary" data-testid="backup-plan-lines">
              {planLines(preview.plan).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}

          {preview.plan.settings.length > 0 && (
            <div className="mt-3">
              <div className="ds-label mb-1.5">Settings that will be overwritten</div>
              <ul className="grid gap-1 text-xs">
                {preview.plan.settings.map((change) => (
                  <li key={change.key} data-testid="backup-setting-change" className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-primary">{change.label}</span>
                    <span className="font-mono text-muted">{change.from}</span>
                    <span aria-hidden="true" className="text-muted">→</span>
                    <span className="sr-only">to</span>
                    <span className="font-mono text-accent">{change.to}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {grants.length > 0 && (
            <p className="ds-callout-warning mt-3 p-3 text-xs leading-relaxed text-status-warning-ink" data-testid="backup-grants">
              This turns on access Sentinel does not have on this PC right now:{' '}
              {grants.map((change) => change.label).join(', ')}.
            </p>
          )}

          <div className="mt-4 flex flex-wrap gap-2.5">
            <button
              type="button"
              ref={cancelRef}
              onClick={cancelPreview}
              data-testid="backup-cancel"
              className="ds-btn ds-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void restore()}
              disabled={busy !== null}
              data-testid="backup-confirm"
              className="ds-btn ds-btn-primary"
            >
              {busy === 'apply' ? 'Restoring…' : 'Restore these changes'}
            </button>
          </div>
        </div>
      )}

      <p className="mt-3.5 text-xs leading-relaxed text-muted">
        Never included: the device token, the VS Code pairing key, TURN credentials, the server
        address, your microphone choice, first-run setup, macros (they may hold typed text — move
        them with “Move settings to another PC” instead), and this PC&apos;s action and proactive
        history.
      </p>
    </section>
  )
}

export default memo(BackupSection)
