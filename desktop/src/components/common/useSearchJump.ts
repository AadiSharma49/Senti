import { useEffect, useRef, useState } from 'react'
import { useSearchNavStore, type SearchTargetKind } from '../../state/searchNavStore'

/** How long a jumped-to item stays highlighted. */
export const SEARCH_HIGHLIGHT_MS = 4000

const targetSelector = (kind: SearchTargetKind, id: string) =>
  `[data-search-target="${kind}:${id.replace(/["\\]/g, '\\$&')}"]`

/**
 * Follow search jumps to one kind of item.
 *
 * Returns the container ref to put on the section and the id currently being
 * jumped to. When a jump names this section, the matching item is scrolled
 * into view, highlighted and given focus — so keyboard and screen-reader
 * users land on it, not merely near it.
 *
 * The item may not exist on the very first frame (the section could be
 * expanding to include it, or clearing a filter that hid it), so the lookup
 * is retried for a few frames before giving up.
 */
export function useSearchJump(kind: SearchTargetKind) {
  const target = useSearchNavStore((state) => (state.target?.kind === kind ? state.target : null))
  const [activeId, setActiveId] = useState<string | null>(null)
  const containerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!target) return
    setActiveId(target.id)
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const settle = () => {
      const el = containerRef.current?.querySelector<HTMLElement>(targetSelector(kind, target.id))
      if (el) {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.scrollIntoView?.({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
        el.focus({ preventScroll: true })
        timer = setTimeout(
          () => setActiveId((current) => (current === target.id ? null : current)),
          SEARCH_HIGHLIGHT_MS
        )
        return
      }
      if (++tries < 12) timer = setTimeout(settle, 16)
    }
    settle()
    return () => {
      if (timer !== null) clearTimeout(timer)
    }
  }, [target, kind])

  return { activeId, containerRef }
}

/** Class for an item that a search just jumped to. */
export const searchHighlightClass = (on: boolean) =>
  on ? 'ring-2 ring-accent border-line-accent bg-accent-soft' : ''
