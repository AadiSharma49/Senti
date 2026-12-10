import { memo, useState } from 'react'
import { openScreenshotsFolder, SCREENSHOTS_FOLDER_LABEL } from '../../services/screenshots'

/**
 * A quick way to get at the screenshots you've asked for, right under the
 * screen permission. A direct click, like the screen-share button — it opens
 * the folder that already exists and never captures anything.
 */
function ScreenshotFolderLink() {
  const [failed, setFailed] = useState(false)

  const open = async () => {
    setFailed(!(await openScreenshotsFolder()))
  }

  return (
    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-3.5 text-xs">
      <span className="text-muted">
        Screenshots you ask for are saved to <span className="font-mono text-secondary">{SCREENSHOTS_FOLDER_LABEL}</span>.
      </span>
      <button
        type="button"
        onClick={() => void open()}
        data-testid="open-screenshots-folder"
        className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
      >
        Open screenshots folder
      </button>
      {failed && (
        <div role="alert" data-testid="open-screenshots-folder-error" className="w-full text-status-warning-ink">
          Couldn&apos;t open the folder just now. It&apos;s at {SCREENSHOTS_FOLDER_LABEL}.
        </div>
      )}
    </div>
  )
}

export default memo(ScreenshotFolderLink)
