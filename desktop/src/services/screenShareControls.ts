import { logAttempt } from './actionConsent'
import { screenShareAllowed } from './permissionCatalog'
import { hasRemoteInput } from './remoteHost'
import { startScreenShare, stopScreenShare } from './screenShare'
import { useSettingsStore } from '../state/settingsStore'

/** A click on the local share control is already deliberate consent. */
export async function startShareFromControls(): Promise<void> {
  if (hasRemoteInput()) {
    logAttempt('screen_share', 'Start', 'local', 'rejected', 'End remote control before starting a manual share.', 'remote-restricted')
    return
  }
  if (!screenShareAllowed(useSettingsStore.getState().permissions)) {
    logAttempt('screen_share', 'Start', 'local', 'rejected', 'Screen sharing is switched off.', 'permission-denied')
    return
  }
  let started = false
  try { started = await startScreenShare() } catch { /* record failure below */ }
  logAttempt('screen_share', 'Start', 'local', started ? 'executed' : 'failed',
    started ? 'Started sharing this screen.' : 'Could not start screen sharing.')
}

/** A local Stop must work even if the permission or confirmations have changed. */
export async function stopShareFromControls(): Promise<void> {
  try {
    const closed = await stopScreenShare()
    logAttempt('screen_share', 'Stop', 'local', closed ? 'executed' : 'failed', closed
      ? 'Stopped screen capture on this PC.'
      : 'Stopped capture on this PC, but the server did not confirm feed closure.')
  } catch {
    logAttempt('screen_share', 'Stop', 'local', 'failed', 'Could not stop screen capture on this PC.')
  }
}
