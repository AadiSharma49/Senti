import { useEffect, useState } from 'react'
import { listRemote, downloadRemote, FILE_ROOTS, type FileRoot, type RemoteItem } from '../../services/remoteFiles'

/**
 * Browsing another machine's folders and pulling a file across.
 *
 * The answer to "I'm out and I need that document off my PC". Navigation is
 * root key + relative path throughout, so there's never an absolute path for
 * the other machine to be talked into opening.
 */
export default function RemoteFiles({ deviceId, deviceName }: { deviceId: string; deviceName: string }) {
  const [root, setRoot] = useState<FileRoot>('documents')
  const [rel, setRel] = useState('')
  const [items, setItems] = useState<RemoteItem[]>([])
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    let alive = true
    setBusy(true)
    setMsg('')
    void listRemote(deviceId, root, rel)
      .then((r) => alive && setItems(r.items))
      .catch((e) => alive && setMsg(e instanceof Error ? e.message : 'Could not list that folder.'))
      .finally(() => alive && setBusy(false))
    return () => {
      alive = false
    }
  }, [deviceId, root, rel])

  const enter = (name: string) => setRel(rel ? `${rel}/${name}` : name)
  const up = () => setRel(rel.split('/').slice(0, -1).join('/'))

  const get = async (name: string) => {
    setMsg(`Fetching ${name}…`)
    try {
      await downloadRemote(deviceId, root, rel ? `${rel}/${name}` : name)
      setMsg(`Saved ${name}.`)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Couldn't fetch that file.")
    }
    setTimeout(() => setMsg(''), 8000)
  }

  const size = (n: number) =>
    n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`

  return (
    <div className="ds-well mt-3 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="ds-label">Files on {deviceName}</span>
        <select
          value={root}
          aria-label="Folder root"
          onChange={(e) => {
            setRoot(e.target.value as FileRoot)
            setRel('')
          }}
          className="ds-select w-auto px-2.5 py-1 text-xs capitalize"
        >
          {FILE_ROOTS.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        {rel && (
          <button onClick={up} className="ds-btn ds-btn-secondary ds-btn-sm">
            ← Back
          </button>
        )}
        <span className="truncate font-mono text-xs text-muted">/{rel}</span>
      </div>

      <div
        role="status"
        className={msg ? 'mb-2 font-mono text-xs text-accent' : 'sr-only font-mono text-xs'}
      >
        {msg}
      </div>

      {busy ? (
        <div role="status" className="py-4 text-center text-xs text-muted">Asking {deviceName}…</div>
      ) : items.length === 0 ? (
        <div role="status" className="py-4 text-center text-xs text-muted">Nothing here.</div>
      ) : (
        <div className="max-h-72 overflow-auto">
          {items.map((it) => (
            <div
              key={it.name}
              className="flex items-center justify-between gap-3 border-b border-line-subtle py-2 last:border-0"
            >
              <button
                onClick={() => it.dir && enter(it.name)}
                disabled={!it.dir}
                className={`min-w-0 flex-1 truncate text-left text-sm ${
                  it.dir ? 'font-medium text-accent hover:underline' : 'cursor-default text-primary'
                }`}
              >
                <span aria-hidden="true">{it.dir ? '📁 ' : ''}</span>
                {it.name}
              </button>
              {!it.dir && (
                <>
                  <span className="shrink-0 font-mono text-xs text-muted">{size(it.size)}</span>
                  <button
                    onClick={() => void get(it.name)}
                    className="ds-btn ds-btn-accent ds-btn-sm shrink-0"
                  >
                    Get
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
