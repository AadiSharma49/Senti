import React from 'react'
import PermissionList from '../common/PermissionList'
import { useSettingsStore } from '../../state/settingsStore'

/**
 * The onboarding permissions step: every capability Sentinel can use, each
 * explained in plain language, each switchable right here. Nothing is granted
 * silently later — features check these exact switches, and the same list lives
 * in the Control Center for changing your mind at any time.
 */
export default function PermissionsStep() {
  const voiceOn = useSettingsStore((s) => s.permissions.alwaysListening)

  return (
    <div>
      <p className="text-sm text-secondary mb-2">
        Here is everything Sentinel can be allowed to do. Each switch says what it lets
        Sentinel do and why you might want it. Turn on only what you&apos;re comfortable
        with — anything left off stays off, and you can change any of these later in the
        Control Center without reinstalling.
      </p>
      <p className="text-xs text-white/40 mb-4">
        Sentinel never asks for a permission outside this list. The microphone and screen
        are only ever opened for a capability you switch on here.
      </p>
      <div className="max-h-[46vh] overflow-auto pr-1 scrollbar-thin scrollbar-thumb-cyan-500/40 scrollbar-track-slate-900/50">
        <PermissionList
          showWhy
          renderExtra={(key) =>
            key === 'alwaysListening' && voiceOn ? (
              <div className="mt-2 border-t border-white/5 pt-2 text-xs text-accent/80">
                You&apos;ll choose and test the microphone in the next step.
              </div>
            ) : key === 'codeBridge' ? (
              <div className="mt-2 border-t border-white/5 pt-2 text-xs text-white/40">
                Pairing the VS Code extension is done later in the Control Center — this
                switch only decides whether voice commands may use it once paired.
              </div>
            ) : null
          }
        />
      </div>
    </div>
  )
}
