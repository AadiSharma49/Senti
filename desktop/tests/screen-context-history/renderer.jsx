// Isolated renderer entry only; no test globals in the application bundle.
import React from 'react'
import { createRoot } from 'react-dom/client'
import SettingsPanel from '../../src/components/common/SettingsPanel'
import { useUiStore } from '../../src/state/uiStore'
import { startScreenContext } from '../../src/services/screenContext'
import { useScreenContextStore } from '../../src/state/screenContextStore'

// Substitute only the Electron bridge/backend. The incoming body is the JPEG
// and request metadata produced by the actual watcher, not a fixture summary.
window.senti = {
  api: async ({ path, method, body }) => {
    if (path !== '/api/device/vision' || method !== 'POST') throw Error('Unexpected API call: ' + path)
    const res = await fetch('.' + path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
    return { ok: res.ok, status: res.status, data: await res.json() }
  },
}
window.inspectHistoryState = () => JSON.parse(JSON.stringify(useScreenContextStore.getState()))
useUiStore.getState().openSettings()
startScreenContext() // Initially off. The production Settings toggle supplies opt-in.
createRoot(document.getElementById('root')).render(<SettingsPanel />)
