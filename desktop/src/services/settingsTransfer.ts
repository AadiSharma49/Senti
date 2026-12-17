import type { MicrophoneSecret, TransferLocalState, TurnSecret } from '../../../shared/settingsBundleTypes'
import { useUiStore } from '../state/uiStore'
import { AudioCapture } from './audioCapture'
import { collectSettings } from './backupSettings'
import { getTurn, setTurn } from './webrtc'

/**
 * The renderer's half of settings export and import: what lives in this
 * window's storage rather than in a file main owns — the preferences a backup
 * also carries (`backupSettings.ts` collects and applies those), plus the two
 * credentials kept here: the TURN relay and the microphone device id.
 *
 * Everything is handed to main, credentials included. Whether any of it
 * reaches a file is main's decision, made after the opt-in and a native
 * prompt; nothing here can write a file or see the device token.
 */

/** Chromium's alias ids are a Windows routing choice, not a device — there is nothing to carry. */
const isRealDevice = (id: string) => id !== '' && id !== 'default' && id !== 'communications'

export function collectTransferState(): TransferLocalState {
  const turn = getTurn()
  const mic = AudioCapture.savedMic()
  return {
    settings: collectSettings(),
    turn: turn
      ? {
          urls: turn.urls,
          ...(turn.username ? { username: turn.username } : {}),
          ...(turn.credential ? { credential: turn.credential } : {}),
        }
      : null,
    microphone: isRealDevice(mic.id) ? { deviceId: mic.id, label: mic.label } : null,
  }
}

/**
 * Store the credentials this window keeps, once main has applied its half.
 * Main hands them over only with the result of an import that was confirmed
 * with the file's credentials — a preview never carries them — so an unticked
 * box means there is nothing here to store. Returns what was stored.
 */
export function applyTransferSecrets(
  handed: { turn?: TurnSecret; microphone?: MicrophoneSecret } | undefined,
): Array<'turn' | 'microphone'> {
  const stored: Array<'turn' | 'microphone'> = []
  if (handed?.turn) {
    setTurn({ ...handed.turn })
    stored.push('turn')
  }
  if (handed?.microphone) {
    AudioCapture.chooseMic(handed.microphone.deviceId, handed.microphone.label)
    stored.push('microphone')
  }
  // The Control Center shows both; let it re-read them.
  if (stored.length) useUiStore.getState().bumpSettingsEpoch()
  return stored
}
