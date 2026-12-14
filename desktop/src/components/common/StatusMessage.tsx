import { memo } from 'react'

type Tone = 'accent' | 'success' | 'danger'

const TONE: Record<Tone, string> = {
  accent: 'text-accent',
  success: 'text-status-success-ink',
  danger: 'text-status-danger-ink',
}

interface StatusMessageProps {
  /** Current text, or '' while there is nothing to report. */
  message: string
  tone?: Tone
  className?: string
  testId?: string
}

/**
 * A status line a screen reader actually hears.
 *
 * The live region stays mounted and empty until there is something to say.
 * Inserting a `role="status"` node *together with* its text is announced
 * inconsistently, because the assistive technology never saw the region
 * exist; keeping the region present and changing only its content is the
 * reliable shape. Unreadable-but-urgent failures use a conditionally
 * rendered `role="alert"` where one already exists.
 */
export function StatusMessage({ message, tone = 'accent', className = '', testId }: StatusMessageProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className={`${message ? `mt-2.5 ${TONE[tone]}` : 'sr-only'} text-xs ${className}`.trim()}
    >
      {message}
    </div>
  )
}

export default memo(StatusMessage)
