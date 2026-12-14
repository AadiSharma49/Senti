import { useDeviceStore } from '../state/deviceStore'
import { useSettingsStore } from '../state/settingsStore'
import { startCommandPolling, stopCommandPolling } from './commandPoller'

/** Observe setup and pairing directly so React cannot batch away a revocation. */
export function watchLinkedCommandPolling(): () => void {
  const sync = () => {
    const { linked, changingServer } = useDeviceStore.getState()
    if (useSettingsStore.getState().setupCompleted && linked && !changingServer) startCommandPolling()
    else stopCommandPolling()
  }
  const offSetup = useSettingsStore.subscribe((state, previous) => {
    if (state.setupCompleted !== previous.setupCompleted) sync()
  })
  const offDevice = useDeviceStore.subscribe((state, previous) => {
    if (state.linked !== previous.linked) stopCommandPolling({ discardReceipt: true })
    if (state.linked !== previous.linked || state.changingServer !== previous.changingServer) sync()
  })
  sync()
  return () => {
    offSetup()
    offDevice()
    stopCommandPolling()
  }
}
