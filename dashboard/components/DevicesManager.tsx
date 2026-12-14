'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

interface Device {
  id: string
  name: string
  os: string
  status: string
  linked: boolean
  lastSeen: string
}

const toneClass: Record<string, { badge: string; dot: string }> = {
  online: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  idle: { badge: 'ds-badge-success', dot: 'bg-status-success' },
  working: { badge: 'ds-badge-accent', dot: 'bg-accent' },
  offline: { badge: 'ds-badge-neutral', dot: 'bg-line-strong' },
}

export default function DevicesManager() {
  const [devices, setDevices] = useState<Device[]>([])
  const [loading, setLoading] = useState(true)
  const [token, setToken] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  // Removing a device is a two-step action: "Remove" only opens the
  // confirmation for that device; nothing is deleted until it is confirmed.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const removeButtonRef = useRef<HTMLButtonElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const linkButtonRef = useRef<HTMLButtonElement | null>(null)
  // One persistent status line for everything that appears here after a click:
  // the region is mounted (and empty) before there is anything to say, which
  // is what makes the later change audible to a screen reader.
  const [notice, setNotice] = useState('')
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    []
  )

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/device/link')
      if (res.ok) setDevices(await res.json())
    } catch {
      // ignore
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const linkDevice = async () => {
    setCreating(true)
    try {
      const res = await fetch('/api/device/link', { method: 'POST' })
      const data = await res.json()
      if (data.token) {
        setToken(data.token)
        setNotice('Pairing token created — copy it now, it won’t be shown again.')
      }
      await load()
    } finally {
      setCreating(false)
    }
  }

  // Land on the safe choice when the confirmation opens, so a second Enter or
  // Space press after "Remove" can't delete the device.
  useEffect(() => {
    if (confirmingId) cancelButtonRef.current?.focus()
  }, [confirmingId])

  // Escape closes the open confirmation from anywhere on the page, not only
  // while focus happens to be inside the panel.
  useEffect(() => {
    if (!confirmingId) return
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      cancelRemove()
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmingId, removing])

  const cancelRemove = () => {
    if (removing) return
    setConfirmingId(null)
    setRemoveError(null)
    removeButtonRef.current?.focus()
  }

  const unlink = async (device: Device) => {
    if (removing) return
    setRemoving(true)
    setRemoveError(null)
    try {
      const res = await fetch('/api/device/link', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: device.id }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setRemoveError(
          res.status === 429
            ? `Too many requests. ${device.name} was not removed — wait a minute and try again.`
            : `${data?.error || 'Something went wrong'}. ${device.name} was not removed.`
        )
        return
      }
      setConfirmingId(null)
      setDevices((current) => current.filter((d) => d.id !== device.id))
      // The row is gone, so focus would fall to <body>: send it somewhere
      // useful instead.
      linkButtonRef.current?.focus()
      await load()
    } catch {
      setRemoveError(`Network error. ${device.name} may not have been removed — check your connection and try again.`)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className="grid gap-4">
      {/* Always mounted: token/copy updates change only its text. */}
      <div role="status" aria-live="polite" className="sr-only">
        {notice}
      </div>
      <div className="flex items-center justify-between gap-4">
        <div role="status" className="font-mono text-xs uppercase tracking-[0.12em] text-muted">
          {loading ? 'Loading…' : `${devices.length} device${devices.length === 1 ? '' : 's'}`}
        </div>
        <button
          ref={linkButtonRef}
          onClick={linkDevice}
          disabled={creating}
          className="ds-btn ds-btn-primary"
        >
          {creating ? 'Creating…' : 'Link a device'}
        </button>
      </div>

      {token && (
        <div className="ds-callout-accent p-5">
          <div className="ds-eyebrow mb-1">One-time key</div>
          <div className="text-sm font-semibold text-primary">Pairing token</div>
          <p className="mt-1 text-xs leading-relaxed text-secondary">
            In Sentinel on your computer, open Settings → Link to account, and paste this token.
            It won&apos;t be shown again.
          </p>
          <div className="mt-3.5 flex items-center gap-2.5">
            <code className="ds-well flex-1 overflow-x-auto px-3.5 py-2.5 font-mono text-xs text-accent">
              {token}
            </code>
            <button
              onClick={async () => {
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
                try {
                  await navigator.clipboard.writeText(token)
                  setNotice('Token copied to clipboard.')
                } catch {
                  setNotice('Could not copy automatically — select the token and copy it manually.')
                }
                copyTimerRef.current = setTimeout(() => setNotice(''), 4000)
              }}
              className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
            >
              Copy
            </button>
          </div>
          {notice && <div className="mt-2 text-xs text-secondary">{notice}</div>}
        </div>
      )}

      {devices.length === 0 && !loading && (
        <div className="ds-card border-dashed p-8 text-center text-sm text-secondary">
          No devices yet. Click “Link a device”, then paste the token into Sentinel on your computer.
        </div>
      )}

      {devices.map((d) => {
        const confirming = confirmingId === d.id
        const confirmPanelId = `remove-device-${d.id}`
        const tone = d.linked ? (toneClass[d.status] ?? toneClass.offline) : toneClass.offline
        return (
          <div key={d.id} className="ds-card p-5">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div className="flex items-center gap-4">
                <div
                  aria-hidden="true"
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-ds-md border border-line-accent bg-accent-soft font-mono text-base text-accent"
                >
                  ▢
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-semibold text-primary">{d.name}</span>
                    <span className={`ds-badge ${tone.badge}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} aria-hidden="true" />
                      {d.linked ? d.status : 'not linked'}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-muted">
                    {d.os} · last seen {new Date(d.lastSeen).toLocaleString()}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={removing}
                  aria-label={`Remove ${d.name}`}
                  aria-expanded={confirming}
                  aria-controls={confirming ? confirmPanelId : undefined}
                  onClick={(e) => {
                    removeButtonRef.current = e.currentTarget
                    setRemoveError(null)
                    setConfirmingId(confirming ? null : d.id)
                  }}
                  className="ds-btn ds-btn-danger ds-btn-sm"
                >
                  Remove
                </button>
              </div>
            </div>

            {confirming && (
              <div
                id={confirmPanelId}
                role="group"
                aria-label={`Confirm removing ${d.name}`}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') cancelRemove()
                }}
                className="ds-callout-danger mt-4 p-4"
              >
                <p className="break-words text-sm leading-relaxed text-primary">
                  Remove <span className="font-semibold text-primary">{d.name}</span>?{' '}
                  {d.linked
                    ? 'This permanently unlinks it from your account: its device token stops working and any live remote session with it ends. To use it again, you’ll need to link it with a new pairing token.'
                    : 'It hasn’t been linked yet, so this permanently cancels its pairing token. You’ll need to create a new one to link that computer.'}
                </p>
                <div className="mt-3.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={removing}
                    onClick={() => void unlink(d)}
                    className="ds-btn ds-btn-danger-solid ds-btn-sm"
                  >
                    {removing ? 'Removing…' : 'Remove device'}
                  </button>
                  <button
                    ref={cancelButtonRef}
                    type="button"
                    disabled={removing}
                    onClick={cancelRemove}
                    className="ds-btn ds-btn-secondary ds-btn-sm"
                  >
                    Cancel
                  </button>
                </div>
                {removeError && (
                  <p role="alert" className="mt-3 break-words text-xs text-status-danger-ink">
                    {removeError}
                  </p>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
