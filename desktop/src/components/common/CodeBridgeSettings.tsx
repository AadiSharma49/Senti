import { useEffect, useState } from 'react'
import { useSettingsStore } from '../../state/settingsStore'
import { useWakeStore } from '../../state/wakeStore'

export default function CodeBridgeSettings() {
  const allowed = useSettingsStore((s) => s.permissions.codeBridge)
  const setPermissions = useSettingsStore((s) => s.setPermissions)
  const latest = useWakeStore((s) => s.editorResult)
  const [status, setStatus] = useState('Checking…')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    const refresh = async () => {
      try {
        const current = await window.senti?.codeBridgeStatus?.()
        if (alive) setStatus(current ?? 'Requires the Sentinel desktop app.')
      } catch {
        if (alive) setStatus('Could not reach the desktop bridge.')
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 2000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [])

  const changePairing = async (pair: boolean) => {
    setBusy(true)
    setMessage('')
    try {
      const result = pair ? await window.senti.codeBridgePair() : await window.senti.codeBridgeDisable()
      if (result.ok || !pair) {
        setPermissions({ codeBridge: pair })
        useWakeStore.setState({ editorResult: '' })
      }
      setMessage(result.text)
      setStatus(await window.senti.codeBridgeStatus())
    } catch {
      setMessage('Cannot change pairing. Check that the Sentinel desktop app is running.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ds-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="section-title">VS Code integration</h4>
        <span className={`ds-badge ${allowed ? 'ds-badge-success' : 'ds-badge-neutral'}`}>
          <span
            className={`h-1.5 w-1.5 rounded-full ${allowed ? 'bg-status-success' : 'bg-line-strong'}`}
            aria-hidden="true"
          />
          {allowed ? 'Voice enabled' : 'Voice off'}
        </span>
      </div>
      <p className="section-sub mt-1">
        Pair the Sentinel extension in one trusted local workspace to read the active file,
        edit files, check Git or run a test task. VS Code asks before writes and test runs.
      </p>
      <div className="ds-well mt-3.5 p-4 text-sm">
        <p role="status" className="text-xs font-medium text-primary">
          {status} · Voice commands {allowed ? 'enabled' : 'off'}
        </p>
        <p className="mt-2 text-xs leading-relaxed text-secondary">
          Install the extension, choose Pair, then run <strong className="text-primary">Sentinel: Pair Workspace Bridge</strong> in the VS Code Command Palette. The key is for this PC only; do not paste it into chat.
        </p>
        <div className="mt-3.5 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void changePairing(true)}
            className="ds-btn ds-btn-accent ds-btn-sm"
          >
            {allowed ? 'Pair again (replace key)' : 'Pair VS Code'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void changePairing(false)}
            className="ds-btn ds-btn-secondary ds-btn-sm"
          >
            Disable &amp; revoke key
          </button>
        </div>
        {message && (
          <p role="status" className="mt-2.5 text-xs text-accent">
            {message}
          </p>
        )}
        {allowed && latest && (
          <details className="mt-3.5 border-t border-line-subtle pt-3">
            <summary className="text-xs font-medium text-secondary hover:text-primary">
              Last VS Code reply (local only)
            </summary>
            <pre
              tabIndex={0}
              role="region"
              aria-label="Code bridge output"
              className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-ds-md border border-line-subtle bg-bg-panel p-2.5 font-mono text-xs text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {latest}
            </pre>
            <button
              type="button"
              onClick={() => useWakeStore.setState({ editorResult: '' })}
              className="mt-2 text-xs font-medium text-accent hover:text-accent-hover"
            >
              Clear reply
            </button>
          </details>
        )}
      </div>
    </section>
  )
}
