import { SCREENSHOTS_FOLDER_NAME } from '../../../shared/screenshots'
import { logAttempt } from './actionConsent'

/**
 * Saved screenshots — what you're told when one lands on disk, and how to get
 * to the folder from Settings.
 *
 * The capture itself is the `take_screenshot` action, so the `seeScreen`
 * permission, the confirmation prompt and the action log all apply exactly as
 * they do when the model asks for one. Nothing here captures anything.
 */

/** Spoken name of the folder, for the one time you are told where it is. */
export const SCREENSHOTS_FOLDER_LABEL = `Pictures\\${SCREENSHOTS_FOLDER_NAME}`

/** Set once the user has been told where screenshots go, so they aren't told every time. */
const LOCATION_TOLD_KEY = 'senti:screenshotsFolderTold'

/** Casual one-liners once a screenshot is saved. None mention the location. */
export const SCREENSHOT_SAVED_REPLIES = ['Got it.', 'Done — saved.', 'Snapped and saved.', 'Saved that one.'] as const

export const SCREENSHOT_FIRST_REPLY = `Got it — saved in your Pictures folder, under ${SCREENSHOTS_FOLDER_NAME}.`

function locationTold(): boolean {
  try {
    return localStorage.getItem(LOCATION_TOLD_KEY) === '1'
  } catch {
    return false
  }
}

function rememberLocationTold(): void {
  try {
    localStorage.setItem(LOCATION_TOLD_KEY, '1')
  } catch {
    // storage unavailable — they will simply be told again next time
  }
}

/**
 * What to say after a screenshot was saved: where it went the first time,
 * a short acknowledgment every time after that.
 */
export function screenshotSavedReply(): string {
  if (!locationTold()) {
    rememberLocationTold()
    return SCREENSHOT_FIRST_REPLY
  }
  return SCREENSHOT_SAVED_REPLIES[Math.floor(Math.random() * SCREENSHOT_SAVED_REPLIES.length)]
}

/** Open the screenshots folder in Explorer (created first if it isn't there yet). */
export async function openScreenshotsFolder(): Promise<boolean> {
  let opened = false
  try {
    opened = (await window.senti?.openScreenshotsFolder?.()) === true
  } catch {
    // An unavailable bridge is recorded the same as an Explorer failure.
  }
  logAttempt('open_folder', SCREENSHOTS_FOLDER_LABEL, 'local', opened ? 'executed' : 'failed',
    opened ? 'Opened the screenshots folder.' : 'Could not open the screenshots folder.')
  return opened
}
