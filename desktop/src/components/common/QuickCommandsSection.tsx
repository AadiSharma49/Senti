import React, { memo, useEffect, useState } from 'react'
import {
  QUICK_COMMANDS,
  QUICK_COMMAND_HOTKEY_LABEL,
  quickCommandEnabled,
  saveQuickCommandConfig,
  syncQuickCommandHotkey,
  type QuickCommandConfig,
  type QuickCommandId,
} from '../../services/quickCommands'
import { hasRemoteInput, onControlledChange } from '../../services/remoteHost'
import { useQuickCommandStore } from '../../state/quickCommandStore'
import { useWakeStore } from '../../state/wakeStore'

/**
 * "Quick commands" — which instant actions the palette offers, and whether
 * the hotkey opens it.
 *
 * This card chooses what is LISTED. It has no bearing on what an action must
 * go through: every entry still meets its permission switch, and the ones
 * marked "Always asks first" still show the Allow / Deny prompt even when
 * "Ask before running desktop actions" is off.
 */

function QuickCommandsSection() {
  const config = useQuickCommandStore((s) => s.config)
  const hotkeyActive = useQuickCommandStore((s) => s.hotkeyActive)
  const muted = useWakeStore((s) => s.muted)
  const [remoteInput, setRemoteInput] = useState(hasRemoteInput)
  useEffect(() => onControlledChange(setRemoteInput), [])

  const update = (change: (current: QuickCommandConfig) => QuickCommandConfig) => {
    useQuickCommandStore.getState().setConfig(saveQuickCommandConfig(change(useQuickCommandStore.getState().config)))
  }

  const setHotkey = (on: boolean) => {
    update((current) => ({ ...current, hotkey: on }))
    void syncQuickCommandHotkey(on)
  }

  const setEnabled = (id: QuickCommandId, on: boolean) => {
    update((current) => ({
      ...current,
      enabled: on
        ? QUICK_COMMANDS.map((command) => command.id).filter((candidate) => candidate === id || quickCommandEnabled(current, candidate))
        : current.enabled.filter((candidate) => candidate !== id),
    }))
  }

  return (
    <section aria-labelledby="sentinel-quick-commands-title" data-testid="quick-commands-section" className="ds-card p-5">
      <div className="mb-3.5">
        <h4 id="sentinel-quick-commands-title" className="section-title">Quick commands</h4>
        <p className="section-sub mt-1">
          Press <span className="font-mono text-accent">{QUICK_COMMAND_HOTKEY_LABEL}</span> anywhere, or say &ldquo;quick
          command&rdquo;, for a list of things Sentinel can do at once, with no reply to wait for. Each one is the same
          action Sentinel would run for a voice request, and meets the same permissions and prompts.
        </p>
      </div>

      <div className="ds-well mb-3 flex items-start justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-primary">Open with {QUICK_COMMAND_HOTKEY_LABEL}</div>
          <div className="mt-1 text-xs leading-relaxed text-secondary">
            A global shortcut, so it works while another app is in front.
          </div>
          {config.hotkey && hotkeyActive === false && (
            <div role="alert" data-testid="quick-command-hotkey-taken" className="mt-1.5 text-xs text-status-warning-ink">
              Another program is already using {QUICK_COMMAND_HOTKEY_LABEL}, so the hotkey is off. You can still say
              &ldquo;quick command&rdquo;.
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setHotkey(!config.hotkey)}
          aria-pressed={config.hotkey}
          aria-label={`Open quick commands with ${QUICK_COMMAND_HOTKEY_LABEL}`}
          data-testid="quick-command-hotkey"
          className="ds-switch shrink-0"
        >
          <span className="ds-switch-thumb" />
        </button>
      </div>

      {muted && (
        <div role="status" data-testid="quick-command-muted" className="ds-well mb-3 flex items-center justify-between gap-3 px-4 py-3 text-xs text-secondary">
          <span>
            The microphone is muted, so Sentinel is not listening.
            {remoteInput && ' End remote control before unmuting it.'}
          </span>
          <button
            type="button"
            onClick={() => void useWakeStore.getState().setMicMuted(false)}
            disabled={remoteInput}
            data-testid="quick-command-unmute"
            className="ds-btn ds-btn-secondary ds-btn-sm shrink-0"
          >
            Unmute
          </button>
        </div>
      )}

      <fieldset className="grid gap-2">
        <legend className="mb-2 text-xs font-semibold text-secondary">Commands in the palette</legend>
        {QUICK_COMMANDS.map((command) => {
          const on = quickCommandEnabled(config, command.id)
          return (
            <label key={command.id} className="ds-well flex cursor-pointer items-start gap-3 px-4 py-3" data-testid="quick-command-setting" data-command={command.id}>
              <input
                type="checkbox"
                className="mt-0.5"
                checked={on}
                onChange={(event) => setEnabled(command.id, event.currentTarget.checked)}
                aria-label={command.label}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-primary">{command.label}</span>
                <span className="block text-xs leading-relaxed text-secondary">{command.detail}</span>
                {command.kind === 'action' && command.sensitive && (
                  <span className="ds-badge ds-badge-neutral mt-1.5 font-mono uppercase tracking-[0.1em]" data-testid="quick-command-always-asks">
                    Always asks first
                  </span>
                )}
              </span>
            </label>
          )
        })}
      </fieldset>

      {config.enabled.length === 0 && (
        <p role="status" data-testid="quick-command-none" className="ds-callout-warning mt-3 text-xs text-status-warning-ink">
          No quick commands are switched on, so the palette will be empty.
        </p>
      )}
    </section>
  )
}

export default memo(QuickCommandsSection)
