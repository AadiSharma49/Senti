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

const toneClass: Record<string, string> = {
  online: 'bg-green-400/15 text-green-300',
  offline: 'bg-white/10 text-white/40',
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
      if (data.token) setToken(data.token)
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
      await load()
    } catch {
      setRemoveError(`Network error. ${device.name} may not have been removed — check your connection and try again.`)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between">
        <div role="status" className="text-sm text-white/50">
          {loading ? 'Loading…' : `${devices.length} device${devices.length === 1 ? '' : 's'}`}
        </div>
        <button
          onClick={linkDevice}
          disabled={creating}
          className="rounded-full bg-accent px-5 py-2.5 text-sm font-semibold text-black transition hover:bg-accent-glow disabled:opacity-60"
        >
          {creating ? 'Creating…' : 'Link a device'}
        </button>
      </div>

      {token && (
        <div className="rounded-2xl border border-accent/30 bg-accent/10 p-4">
          <div className="text-sm font-semibold text-white">Pairing token</div>
          <p className="mt-1 text-xs text-white/60">
            In Sentinel on your computer, open Settings → Link to account, and paste this token.
            It won&apos;t be shown again.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-lg bg-black/40 px-3 py-2 text-xs text-accent">
              {token}
            </code>
            <button
              onClick={() => navigator.clipboard?.writeText(token)}
              className="rounded-lg border border-white/15 px-3 py-2 text-xs text-white/80 transition hover:bg-white/5"
            >
              Copy
            </button>
          </div>
        </div>
      )}

      {devices.length === 0 && !loading && (
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-6 text-center text-sm text-white/45">
          No devices yet. Click “Link a device”, then paste the token into Sentinel on your computer.
        </div>
      )}

      {devices.map((d) => {
        const confirming = confirmingId === d.id
        const confirmPanelId = `remove-device-${d.id}`
        return (
          <div key={d.id} className="glass rounded-3xl p-5">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div className="flex items-center gap-4">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-accent/10 text-white/70">▢</div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-white">{d.name}</span>
                    <span className={`rounded-full px-2 py-0.5 text-xs ${toneClass[d.status] ?? toneClass.offline}`}>
                      {d.linked ? d.status : 'not linked'}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-white/45">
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
                  className="rounded-full border border-red-400/30 px-4 py-2 text-xs text-red-300 transition hover:bg-red-500/10 disabled:opacity-50"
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
                className="mt-4 rounded-2xl border border-red-400/25 bg-red-500/[0.06] p-4"
              >
                <p className="break-words text-sm text-white/85">
                  Remove <span className="font-semibold text-white">{d.name}</span>?{' '}
                  {d.linked
                    ? 'This permanently unlinks it from your account: its device token stops working and any live remote session with it ends. To use it again, you’ll need to link it with a new pairing token.'
                    : 'It hasn’t been linked yet, so this permanently cancels its pairing token. You’ll need to create a new one to link that computer.'}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={removing}
                    onClick={() => void unlink(d)}
                    className="rounded-full bg-red-500/80 px-4 py-2 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
                  >
                    {removing ? 'Removing…' : 'Remove device'}
                  </button>
                  <button
                    ref={cancelButtonRef}
                    type="button"
                    disabled={removing}
                    onClick={cancelRemove}
                    className="rounded-full border border-white/15 px-4 py-2 text-xs text-white/75 transition hover:bg-white/5 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </div>
                {removeError && (
                  <p role="alert" className="mt-3 break-words text-xs text-red-300">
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
