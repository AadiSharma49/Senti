import { memo, useEffect, useId, useRef, useState } from 'react'
import {
  SECRET_KEYS,
  SECRET_LABEL,
  SETTINGS_SECTION_LABEL,
  type MacroChange,
  type SettingsImportPreview,
  type TransferPlan,
  type TransferSettingChange,
} from '../../../../shared/settingsBundleTypes'
import { applySettings, restoreSettings, snapshotSettings } from '../../services/backupSettings'
import { applyTransferSecrets, collectTransferState } from '../../services/settingsTransfer'
import { useDeviceStore } from '../../state/deviceStore'
import { useMacroStore } from '../../state/macroStore'
import { useSettingsStore } from '../../state/settingsStore'
import { useUiStore } from '../../state/uiStore'
import StatusMessage from './StatusMessage'

/**
 * Move how Sentinel is set up to another PC: one file holding voice, quiet
 * hours, feature switches and macro definitions.
 *
 * Two choices are never made for the user. Credentials are left out of an
 * export unless the box is ticked — and ticking it says, there and then, what
 * that means. And an import changes nothing on a click: choosing a file
 * validates it and shows what would change, the credentials in a file stay
 * untouched unless a second box is ticked, and only then is anything applied.
 */

type Preview = Extract<SettingsImportPreview, { ok: true }>

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
const list = (items: readonly string[]) => items.join('; ')

const SECTIONS = ['voice', 'quiet', 'features'] as const

const MACRO_ACTION_LABEL: Record<MacroChange['action'], string> = {
  add: 'Add',
  replace: 'Replace steps',
  unchanged: 'No change',
  kept: 'Kept as it is',
  empty: 'Not added',
  'no-room': 'Not added',
}

/** The plan that will actually be applied, given the credentials box. */
export function activePlan(preview: Pick<Preview, 'plan' | 'planWithSecrets'>, applySecrets: boolean): TransferPlan {
  return applySecrets && preview.planWithSecrets ? preview.planWithSecrets : preview.plan
}

/** "Imported: changed 5 settings, added 2 macros." */
export function importedNotice(plan: TransferPlan, stored: readonly string[]): string {
  const added = plan.macros.filter((m) => m.action === 'add').length
  const replaced = plan.macros.filter((m) => m.action === 'replace').length
  const parts: string[] = []
  if (plan.settings.length) parts.push(`changed ${plural(plan.settings.length, 'setting', 'settings')}`)
  if (added) parts.push(`added ${plural(added, 'macro', 'macros')}`)
  if (replaced) parts.push(`replaced the steps of ${plural(replaced, 'macro', 'macros')}`)
  if (stored.length) parts.push(`applied ${plural(stored.length, 'credential', 'credentials')}`)
  return parts.length ? `Imported: ${parts.join(', ')}.` : 'Imported. Everything in that file was already on this PC.'
}

function SettingChanges({ changes }: { changes: TransferSettingChange[] }) {
  return (
    <>
      {SECTIONS.map((section) => {
        const rows = changes.filter((change) => change.section === section)
        if (rows.length === 0) return null
        return (
          <div key={section} className="mt-3" data-testid={`transfer-changes-${section}`}>
            <div className="ds-label mb-1.5">{SETTINGS_SECTION_LABEL[section]}</div>
            <ul className="grid gap-1 text-xs">
              {rows.map((change) => (
                <li key={change.key} data-testid="transfer-setting-change" className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-primary">{change.label}</span>
                  <span className="font-mono text-muted">{change.from}</span>
                  <span aria-hidden="true" className="text-muted">→</span>
                  <span className="sr-only">to</span>
                  <span className="font-mono text-accent">{change.to}</span>
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </>
  )
}

function SettingsTransferSection() {
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [busy, setBusy] = useState<'export' | 'choose' | 'apply' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [applySecrets, setApplySecrets] = useState(false)
  /** This window's settings as the preview was computed against them. */
  const baseline = useRef('')
  const importRef = useRef<HTMLButtonElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const warningId = useId()
  const importWarningId = useId()

  // The safe choice gets focus when the preview opens, so a stray Enter cannot import.
  useEffect(() => {
    if (preview) cancelRef.current?.focus()
  }, [preview])

  const closePreview = () => {
    setPreview(null)
    setApplySecrets(false)
    importRef.current?.focus()
  }

  const exportSettings = async () => {
    setBusy('export')
    setError('')
    setNotice('')
    try {
      const result = await window.senti?.settingsExport?.(collectTransferState(), { includeSecrets })
      if (!result) setError('Settings can only be exported from the Sentinel desktop app.')
      else if (result.ok) {
        const included = result.included ?? []
        const leftOut = result.leftOut ?? []
        if (included.length) {
          setNotice(`Settings exported WITH credentials — ${list(included)}. Keep that file private, and delete it once the other PC is set up.`)
        } else if (leftOut.length) {
          setNotice(`Settings exported. Left out: ${list(leftOut)}.`)
        } else {
          setNotice('Settings exported. This PC has no credentials, so nothing was left out.')
        }
        // Opting in is for one file. The next export starts from the safe choice again.
        setIncludeSecrets(false)
      } else if (!result.canceled) {
        setError(result.error ?? 'No settings file was written.')
      }
    } catch (err) {
      setError(`No settings file was written: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const chooseFile = async () => {
    setBusy('choose')
    setError('')
    setNotice('')
    try {
      const local = collectTransferState()
      const result = await window.senti?.settingsImportInspect?.(local)
      if (!result) setError('Settings can only be imported from the Sentinel desktop app.')
      else if (result.ok) {
        baseline.current = JSON.stringify(local)
        // Every preview starts with the file's credentials left alone.
        setApplySecrets(false)
        setPreview(result)
      } else if (!result.canceled) setError(result.error)
    } catch (err) {
      setError(`That file could not be opened: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const cancelPreview = () => {
    if (preview) void window.senti?.settingsImportCancel?.(preview.token)
    closePreview()
  }

  const importSettings = async () => {
    if (!preview) return
    setError('')
    setNotice('')
    const { token, apply } = preview
    const withSecrets = applySecrets && preview.planWithSecrets !== null
    const plan = activePlan(preview, withSecrets)
    // Main re-checks its half against the preview; this is the same check for ours.
    if (JSON.stringify(collectTransferState()) !== baseline.current) {
      void window.senti?.settingsImportCancel?.(token)
      closePreview()
      setError('Something changed in Settings after the preview was shown, so nothing was imported. Choose the file again to see a fresh preview.')
      return
    }
    setBusy('apply')
    // Preferences first, because they are the half that can fail here and be
    // put back in this process; main applies its files only once they are in.
    const snapshot = snapshotSettings()
    try {
      applySettings(apply.settings)
    } catch (err) {
      setBusy(null)
      setError(`Nothing was imported: ${err instanceof Error ? err.message : String(err)}.`)
      return
    }
    try {
      const result = await window.senti?.settingsImportApply?.(token, { applySecrets: withSecrets })
      if (!result?.ok) {
        restoreSettings(snapshot)
        // Declining main's own prompt is not an error: the preview is still
        // good, and the import can go ahead without the credentials.
        if (result?.canceled) return
        closePreview()
        setError(result?.error ?? 'Nothing was imported.')
        return
      }
      // The credentials this window stores go in last: nothing can fail after them.
      const stored: string[] = [...(result.applied?.secrets ?? []).filter((key) => key === 'deviceLink' || key === 'macroText')]
      stored.push(...applyTransferSecrets(result.renderer))
      setNotice(importedNotice(plan, stored))
      // Main owns the policy, the macros and the device link; take in what it now holds.
      useSettingsStore.getState().refreshFromMain()
      void useMacroStore.getState().refresh()
      if (result.applied?.secrets.includes('deviceLink')) void useDeviceStore.getState().refresh()
      useUiStore.getState().bumpSettingsEpoch()
      closePreview()
    } catch (err) {
      restoreSettings(snapshot)
      closePreview()
      setError(`Nothing was imported: ${err instanceof Error ? err.message : String(err)}.`)
    } finally {
      setBusy(null)
    }
  }

  const plan = preview ? activePlan(preview, applySecrets) : null
  const grants = plan?.settings.filter((change) => change.grants) ?? []

  return (
    <section aria-labelledby="sentinel-transfer-title" data-testid="settings-transfer-section" className="ds-card p-5">
      <div className="mb-3.5">
        <h4 id="sentinel-transfer-title" className="section-title">
          Move settings to another PC
        </h4>
        <p className="section-sub mt-1">
          Export how Sentinel is set up — voice and language, quiet hours and the proactive schedule,
          every feature switch, and your macros — to one file, and import it on another PC. This is
          not a backup: memories, reminders and conversations are not in it. Importing shows you
          exactly what would change before anything is applied, and never deletes what is already here.
        </p>
      </div>

      <label className="flex items-start gap-2 text-sm text-primary">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={includeSecrets}
          onChange={(event) => setIncludeSecrets(event.currentTarget.checked)}
          disabled={busy !== null}
          aria-describedby={includeSecrets ? warningId : undefined}
          data-testid="transfer-include-secrets"
        />
        <span>
          Also include sign-in and credentials
          <span className="block text-xs text-muted">
            Off by default. Without it the file holds nothing that could sign in as this PC.
          </span>
        </span>
      </label>

      {includeSecrets && (
        <div
          id={warningId}
          role="alert"
          data-testid="transfer-secrets-warning"
          className="ds-callout-warning mt-3 p-3 text-xs leading-relaxed text-status-warning-ink"
        >
          <p className="font-semibold">This file will contain secrets, and it is not encrypted.</p>
          <ul className="mt-1.5 list-disc pl-4">
            {SECRET_KEYS.map((key) => (
              <li key={key}>{SECRET_LABEL[key]}</li>
            ))}
          </ul>
          <p className="mt-1.5">
            Anyone who gets the file can act as this PC on your account and read what your macros type.
            Do not email it, sync it or leave it on a shared drive, and delete it once the other PC is
            set up. Sentinel will ask you to confirm once more before it writes the file.
          </p>
        </div>
      )}

      <div className="mt-3.5 flex flex-wrap gap-2.5">
        <button
          type="button"
          onClick={() => void exportSettings()}
          disabled={busy !== null}
          data-testid="transfer-export"
          className="ds-btn ds-btn-primary"
        >
          {busy === 'export' ? 'Exporting…' : includeSecrets ? 'Export settings with credentials…' : 'Export settings…'}
        </button>
        <button
          type="button"
          ref={importRef}
          onClick={() => void chooseFile()}
          disabled={busy !== null}
          aria-expanded={preview !== null}
          aria-controls="sentinel-transfer-preview"
          data-testid="transfer-import"
          className="ds-btn ds-btn-secondary"
        >
          {busy === 'choose' ? 'Checking…' : 'Import settings…'}
        </button>
      </div>

      {error && (
        <p role="alert" data-testid="transfer-error" className="mt-3 text-xs text-status-danger-ink">
          {error}
        </p>
      )}
      <StatusMessage message={notice} tone="success" testId="transfer-status" />

      {preview && plan && (
        <div
          id="sentinel-transfer-preview"
          role="group"
          aria-label="Review these settings before importing"
          data-keep-open-on-escape=""
          data-testid="transfer-preview"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            // Escape backs out of the preview; the Control Center stays open.
            event.preventDefault()
            event.stopPropagation()
            cancelPreview()
          }}
          className="ds-callout-accent mt-4 p-4"
        >
          <div className="ds-eyebrow mb-1">Review before importing</div>
          <p className="break-all text-sm font-semibold text-primary" data-testid="transfer-preview-file">
            {preview.fileName}
          </p>
          <p className="mt-0.5 text-xs text-muted">
            {Number.isFinite(preview.exportedAt) ? `Made ${WHEN.format(preview.exportedAt)}` : 'Made at an unknown time'}
            {preview.appVersion ? ` by Sentinel ${preview.appVersion}` : ''}
          </p>

          {preview.versionNote && (
            <p className="ds-callout-warning mt-3 p-3 text-xs leading-relaxed text-status-warning-ink" data-testid="transfer-version-note">
              {preview.versionNote}
            </p>
          )}

          {preview.planWithSecrets && (
            <div className="mt-3" data-testid="transfer-file-secrets">
              <p className="text-xs leading-relaxed text-secondary">
                This file also contains credentials: {list(preview.secretLabels)}. They are left alone unless you tick the box.
              </p>
              <label className="mt-2 flex items-start gap-2 text-sm text-primary">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={applySecrets}
                  onChange={(event) => setApplySecrets(event.currentTarget.checked)}
                  disabled={busy !== null}
                  aria-describedby={applySecrets ? importWarningId : undefined}
                  data-testid="transfer-apply-secrets"
                />
                <span>Also import the sign-in and credentials in this file</span>
              </label>
              {applySecrets && (
                <p
                  id={importWarningId}
                  role="alert"
                  data-testid="transfer-apply-secrets-warning"
                  className="ds-callout-warning mt-2 p-3 text-xs leading-relaxed text-status-warning-ink"
                >
                  Only do this with a file you exported yourself. It can sign this PC in as another device
                  and decides what your macros type. What each credential will do is listed below.
                </p>
              )}
            </div>
          )}

          <p className="mt-3 text-sm font-medium text-primary" data-testid="transfer-plan-summary">
            {plan.summary}
          </p>

          <SettingChanges changes={plan.settings} />

          {plan.macros.length > 0 && (
            <div className="mt-3">
              <div className="ds-label mb-1.5">{SETTINGS_SECTION_LABEL.macros}</div>
              <ul className="grid gap-1.5 text-xs">
                {plan.macros.map((macro) => (
                  <li key={macro.name} data-testid="transfer-macro-change" data-action={macro.action}>
                    <span className="font-semibold text-primary">{macro.name}</span>{' '}
                    <span className={macro.action === 'add' || macro.action === 'replace' ? 'text-accent' : 'text-muted'}>
                      — {MACRO_ACTION_LABEL[macro.action]}
                    </span>
                    <span className="block leading-relaxed text-secondary">{macro.detail}</span>
                    {(macro.action === 'add' || macro.action === 'replace') && macro.steps.length > 0 && (
                      <ol className="mt-0.5 list-decimal pl-5 text-muted">
                        {macro.steps.map((step, index) => (
                          <li key={`${index}-${step}`}>{step}</li>
                        ))}
                      </ol>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {plan.secrets.length > 0 && (
            <div className="mt-3">
              <div className="ds-label mb-1.5">Sign-in and credentials</div>
              <ul className="grid gap-1.5 text-xs">
                {plan.secrets.map((secret) => (
                  <li key={secret.key} data-testid="transfer-secret-change" data-action={secret.action}>
                    <span className="font-semibold text-primary">{secret.label}</span>
                    <span className="block leading-relaxed text-secondary">{secret.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.skipped.length > 0 && (
            <div className="mt-3" data-testid="transfer-skipped">
              <div className="ds-label mb-1.5">Left out of this import</div>
              <ul className="grid gap-1 text-xs leading-relaxed text-secondary">
                {preview.skipped.map((field) => (
                  <li key={field.path}>
                    {field.label} {field.reason}.
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ul className="mt-3 grid gap-1 text-xs leading-relaxed text-muted" data-testid="transfer-plan-lines">
            {plan.unchangedSettings > 0 && <li>{plural(plan.unchangedSettings, 'setting', 'settings')} already match this PC.</li>}
            {preview.notInFile > 0 && (
              <li>
                {plural(preview.notInFile, 'setting is', 'settings are')} not in this file and {preview.notInFile === 1 ? 'stays' : 'stay'} as{' '}
                {preview.notInFile === 1 ? 'it is' : 'they are'}.
              </li>
            )}
          </ul>

          {grants.length > 0 && (
            <p className="ds-callout-warning mt-3 p-3 text-xs leading-relaxed text-status-warning-ink" data-testid="transfer-grants">
              This turns on access Sentinel does not have on this PC right now:{' '}
              {grants.map((change) => change.label).join(', ')}.
            </p>
          )}

          <div className="mt-4 flex flex-wrap gap-2.5">
            <button
              type="button"
              ref={cancelRef}
              onClick={cancelPreview}
              data-testid="transfer-cancel"
              className="ds-btn ds-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void importSettings()}
              disabled={busy !== null}
              data-testid="transfer-confirm"
              className="ds-btn ds-btn-primary"
            >
              {busy === 'apply' ? 'Importing…' : applySecrets ? 'Import these changes and credentials' : 'Import these changes'}
            </button>
          </div>
        </div>
      )}

      <p className="mt-3.5 text-xs leading-relaxed text-muted">
        Never in this file: the VS Code pairing key (pair again on the new PC), the server address,
        first-run setup, macro run history and approvals — an imported macro asks before its first
        run — and this PC&apos;s logs. Memories, reminders and conversations belong to Backup &amp; restore.
      </p>
    </section>
  )
}

export default memo(SettingsTransferSection)
