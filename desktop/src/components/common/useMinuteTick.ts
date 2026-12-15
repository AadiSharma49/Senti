import { useEffect, useReducer } from 'react'

export function useMinuteTick(enabled: boolean): void {
  const [minuteTick, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!enabled) return
    const timer = setTimeout(tick, 60_000 - (Date.now() % 60_000))
    return () => clearTimeout(timer)
  }, [enabled, minuteTick])
}
