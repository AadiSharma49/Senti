import React from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useWakeStore } from '../../state/wakeStore'
import { useActionLogStore, type ActionAttemptStatus } from '../../state/actionLogStore'
import { describeConnectivity, useConnectivityStore } from '../../services/connectivity'
import ConnectivityBadge, { ConnectivityGlyph } from '../common/ConnectivityBadge'

/**
 * The orb.
 *
 * Say "Sentinel" anywhere and this floats up in the middle of the screen —
 * concentric rings turning against each other, a core that breathes. It exists
 * so hands-free never feels like guesswork: the moment it appears, you KNOW it
 * heard you, and you can watch it think, act, and answer.
 *
 * The window behind it is transparent, so only the orb is drawn over whatever
 * you're actually working in.
 */

const STATUS: Record<string, string> = {
  heard: 'Listening',
  working: 'Working',
  speaking: 'Sentinel',
}

const ACTION_DOT: Record<ActionAttemptStatus, string> = {
  executed: 'bg-status-success',
  rejected: 'bg-status-danger',
  failed: 'bg-status-warning',
}

/** Evenly spaced ticks around a ring — the "instrument" look. */
function Ticks({ r, count, len, width, opacity }: { r: number; count: number; len: number; width: number; opacity: number }) {
  return (
    <g opacity={opacity}>
      {Array.from({ length: count }).map((_, i) => {
        const a = (i / count) * Math.PI * 2
        const cos = Math.cos(a)
        const sin = Math.sin(a)
        return (
          <line
            key={i}
            x1={150 + cos * r}
            y1={150 + sin * r}
            x2={150 + cos * (r + len)}
            y2={150 + sin * (r + len)}
            stroke="currentColor"
            strokeWidth={width}
            strokeLinecap="round"
          />
        )
      })}
    </g>
  )
}

export default function WakeHud() {
  const state = useWakeStore((s) => s.state)
  const detail = useWakeStore((s) => s.detail)
  const actionEntries = useActionLogStore((s) => s.entries)
  const recentActions = actionEntries.slice(0, 3)
  const connectivity = useConnectivityStore((s) => s.mode)
  const connectivityCause = useConnectivityStore((s) => s.cause)
  const link = describeConnectivity(connectivity, connectivityCause)
  const active = state === 'heard' || state === 'working' || state === 'speaking'

  // Everything speeds up while it's thinking, settles while it speaks.
  const busy = state === 'working'
  const spin = busy ? 6 : 22
  const spinBack = busy ? 9 : 30

  // Idle presence: a small orb in the corner so you always see Sentinel is alive.
  // Accent color + breathing when it's actively listening; dim and still when it's not
  // (so you can tell at a glance whether it can hear you).
  if (!active) {
    const listening = state === 'listening'
    return (
      <div
        className={`pointer-events-none fixed inset-0 flex items-center justify-center ${
          listening ? 'text-accent' : 'text-muted'
        }`}
      >
        <motion.div
          className="relative"
          animate={{ y: [0, -4, 0] }}
          transition={{ duration: 4, repeat: Infinity, ease: 'easeInOut' }}
        >
          <svg
            width="112"
            height="112"
            viewBox="0 0 112 112"
            aria-hidden="true"
            focusable="false"
            className={`relative ${listening ? 'drop-shadow-[0_0_16px_rgba(240,164,41,0.28)]' : ''}`}
          >
            <motion.circle
              cx="56" cy="56" r="44" fill="none" stroke="currentColor" strokeWidth="1.5"
              strokeLinecap="round" strokeDasharray="70 40" opacity="0.75"
              style={{ originX: '56px', originY: '56px' }}
              animate={{ rotate: 360 }} transition={{ duration: 14, repeat: Infinity, ease: 'linear' }}
            />
            <motion.circle
              cx="56" cy="56" r="30" fill="none" stroke="currentColor" strokeWidth="1.1"
              strokeLinecap="round" strokeDasharray="30 30" opacity="0.5"
              style={{ originX: '56px', originY: '56px' }}
              animate={{ rotate: -360 }} transition={{ duration: 18, repeat: Infinity, ease: 'linear' }}
            />
            <motion.circle
              cx="56" cy="56" fill="currentColor"
              animate={listening ? { r: [7, 9.5, 7], opacity: [0.68, 1, 0.68] } : { r: 7, opacity: 0.55 }}
              transition={{ duration: 2.6, repeat: listening ? Infinity : 0, ease: 'easeInOut' }}
            />
          </svg>
          {/* Online or not, at a glance. The orb window ignores the mouse, so
              this cannot be a tooltip: online is a small solid dot, and anything
              less is spelled out underneath. */}
          <div
            role="status"
            aria-live="polite"
            aria-label={`Sentinel is ${link.label.toLowerCase()}`}
            data-testid="hud-connectivity"
            data-connectivity={connectivity}
            className={
              connectivity === 'online'
                ? 'absolute bottom-3 right-3 flex h-4 w-4 items-center justify-center rounded-full border border-line-strong bg-bg-panel'
                : `absolute -bottom-1 left-1/2 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border bg-bg-panel px-2 py-0.5 font-mono text-[0.6rem] font-semibold uppercase tracking-[0.16em] shadow-ds-elevated ${
                    connectivity === 'offline'
                      ? 'border-status-danger text-status-danger-ink'
                      : 'border-status-warning text-status-warning-ink'
                  }`
            }
          >
            <ConnectivityGlyph mode={connectivity} size={connectivity === 'online' ? 8 : 9} />
            {connectivity !== 'online' && link.label}
          </div>
        </motion.div>
      </div>
    )
  }

  return (
    <AnimatePresence>
      {active && (
        <motion.div
          className="pointer-events-none fixed inset-0 flex flex-col items-center justify-center"
          initial={{ opacity: 0, scale: 0.86 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
        >
          {/* Gentle float, so it feels alive rather than pasted on */}
          <motion.div
            className="relative"
            animate={{ y: [0, -7, 0] }}
            transition={{ duration: 4.5, repeat: Infinity, ease: 'easeInOut' }}
          >
            <svg
              width="300"
              height="300"
              viewBox="0 0 300 300"
              aria-hidden="true"
              focusable="false"
              className="relative text-accent drop-shadow-[0_0_28px_rgba(240,164,41,0.3)]"
            >
              {/* Outer ring, turning slowly */}
              <motion.g
                style={{ originX: '150px', originY: '150px' }}
                animate={{ rotate: 360 }}
                transition={{ duration: spin, repeat: Infinity, ease: 'linear' }}
              >
                <circle cx="150" cy="150" r="128" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.35" />
                <circle
                  cx="150"
                  cy="150"
                  r="128"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeDasharray="120 680"
                  opacity="0.92"
                />
                <Ticks r={112} count={48} len={7} width={1.2} opacity={0.4} />
              </motion.g>

              {/* Middle ring, counter-rotating */}
              <motion.g
                style={{ originX: '150px', originY: '150px' }}
                animate={{ rotate: -360 }}
                transition={{ duration: spinBack, repeat: Infinity, ease: 'linear' }}
              >
                <circle cx="150" cy="150" r="92" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.32" />
                <circle
                  cx="150"
                  cy="150"
                  r="92"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray="60 220 140 160"
                  opacity="0.78"
                />
                <Ticks r={78} count={24} len={5} width={1} opacity={0.45} />
              </motion.g>

              {/* Inner ring — pulses with the breath of the core */}
              <motion.circle
                cx="150"
                cy="150"
                r="58"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                animate={{ opacity: [0.38, 0.85, 0.38], r: [58, 62, 58] }}
                transition={{ duration: busy ? 1.1 : 2.6, repeat: Infinity, ease: 'easeInOut' }}
              />

              {/* Core */}
              <motion.circle
                cx="150"
                cy="150"
                r="26"
                fill="currentColor"
                animate={{ opacity: [0.62, 1, 0.62], r: [24, 29, 24] }}
                transition={{ duration: busy ? 0.9 : 2.2, repeat: Infinity, ease: 'easeInOut' }}
              />
            </svg>
          </motion.div>

          {/* What it's doing / what it heard */}
          <div className="-mt-2 flex max-w-[340px] flex-col items-center gap-1.5 text-center">
            <div className="flex items-center gap-1.5">
              <div
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="rounded-full border border-line-accent bg-bg-panel px-3 py-0.5 font-mono text-[0.65rem] font-semibold uppercase tracking-[0.28em] text-accent backdrop-blur-md"
              >
                {STATUS[state] ?? 'Sentinel'}
              </div>
              <ConnectivityBadge testId="hud-connectivity" className="bg-bg-panel" />
            </div>
            {detail && (
              <motion.div
                key={detail}
                role="status"
                aria-live="polite"
                aria-atomic="true"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                className="line-clamp-2 text-sm font-medium text-primary drop-shadow-[0_2px_12px_rgba(0,0,0,0.92)]"
              >
                {detail}
              </motion.div>
            )}
            {recentActions.length > 0 && (
              <div
                role="list"
                aria-label="Recent desktop actions"
                data-testid="hud-recent-actions"
                className="mt-1.5 flex w-full max-w-[320px] flex-col gap-1.5 rounded-ds-lg border border-line-strong bg-bg-panel px-3.5 py-2.5 text-left shadow-ds-elevated backdrop-blur-md"
              >
                {recentActions.map((entry) => (
                  <div
                    key={entry.id}
                    role="listitem"
                    className="flex items-center gap-2 text-xs text-secondary"
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${ACTION_DOT[entry.status]}`}
                    />
                    <span className="truncate font-medium text-primary">{entry.label}</span>
                    {entry.target && (
                      <span className="truncate font-mono text-accent">· {entry.target}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
