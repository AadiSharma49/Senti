import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { EDITOR_COMMANDS } from '../../../../shared/codeBridgeActions'
import { EDITOR_TOOLS } from '../../../../dashboard/lib/editorChatTools'
import { ACTION_PERMISSIONS, DENIED_PHRASE, SERVICE_ACTION_PERMISSIONS, isActionAllowed, type PermissionKey } from '../actionPermissions'

/**
 * Derived from the table, never hand-written. A fixture listing permissions by
 * hand goes stale the moment one is added — which it did: adding `seeScreen`
 * turned "allows every gated action" red for a permission the fixture had
 * simply never heard of, not for any real fault.
 */
const KEYS = [...new Set(Object.values(ACTION_PERMISSIONS).filter((k): k is PermissionKey => k !== null))]
const ALL_OFF: Record<string, boolean> = Object.fromEntries(KEYS.map((k) => [k, false]))
const ALL_ON: Record<string, boolean> = Object.fromEntries(KEYS.map((k) => [k, true]))

describe('action permissions', () => {
  it('refuses an unknown action', () => {
    // Failing shut is the only safe default for something that acts on a real
    // machine — a typo'd or injected action name must never run.
    expect(isActionAllowed('rm_rf_everything', ALL_ON)).toBe(false)
    expect(isActionAllowed('run_command', ALL_ON)).toBe(false)
    expect(isActionAllowed('', ALL_ON)).toBe(false)
  })

  it('blocks every gated action when its switch is off', () => {
    for (const [action, key] of Object.entries(ACTION_PERMISSIONS)) {
      if (key === null) continue
      expect(isActionAllowed(action, ALL_OFF), `${action} ran with everything off`).toBe(false)
    }
  })

  it('allows every gated action when its switch is on', () => {
    for (const [action, key] of Object.entries(ACTION_PERMISSIONS)) {
      if (key === null) continue
      expect(isActionAllowed(action, ALL_ON), `${action} blocked with everything on`).toBe(true)
    }
  })

  it('only lets an action through on ITS OWN permission', () => {
    // Guards against a copy-paste error wiring two actions to one switch.
    for (const [action, key] of Object.entries(ACTION_PERMISSIONS)) {
      if (key === null) continue
      const onlyThis = { ...ALL_OFF, [key]: true }
      expect(isActionAllowed(action, onlyThis)).toBe(true)

      const allButThis = { ...ALL_ON, [key]: false }
      expect(isActionAllowed(action, allButThis), `${action} slipped past ${key}`).toBe(false)
    }
  })

  it('keeps the destructive actions behind cleanup and systemControl', () => {
    // Named explicitly so a future refactor can't quietly re-point them at a
    // permission the user is likelier to leave on.
    const expected: Record<string, PermissionKey> = {
      clean_temp: 'cleanup',
      empty_recycle_bin: 'cleanup',
      power: 'systemControl',
      lock_workstation: 'systemControl',
      close_app: 'closeApps',
    }
    for (const [action, key] of Object.entries(expected)) {
      expect(ACTION_PERMISSIONS[action]).toBe(key)
    }
  })

  it('routes desktop dispatch through the shared consent gate', () => {
    const src = readFileSync(join(__dirname, '..', 'actions.ts'), 'utf8')
    expect(src).toContain('authorizeAction(')
    expect(src).not.toMatch(/if \(!perms\.\w+\)/)
  })

  it('covers every action runAction can handle, and vice versa', () => {
    const src = readFileSync(join(__dirname, '..', 'actions.ts'), 'utf8')
    // Early returns before the switch: close_current, the reminder gate, and
    // read_document (which owns its per-file consent and audit, so it must not
    // also pass through the generic gate).
    const handled = ['close_current', 'set_reminder', 'read_document', ...Object.keys(EDITOR_COMMANDS), ...[...src.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1])].sort()
    const mapped = Object.keys(ACTION_PERMISSIONS).filter(name => !(name in SERVICE_ACTION_PERMISSIONS)).sort()
    expect(handled).toEqual(mapped)
  })

  it('matches the server tool definitions in dashboard/app/api/device/chat/route.ts', () => {
    const chatRoute = readFileSync(
      join(__dirname, '..', '..', '..', '..', 'dashboard', 'app', 'api', 'device', 'chat', 'route.ts'),
      'utf8'
    )
    const serverTools = [...chatRoute.matchAll(/function:\s*\{\s*name:\s*'([a-z_]+)'/g)].map((m) => m[1])
    // ask_web is answered directly on the server and never sent as a desktop action.
    const clientBoundTools = [...serverTools.filter(name => name !== 'ask_web'), ...EDITOR_TOOLS.map(tool => tool.function.name)].sort()
    expect(clientBoundTools).toEqual(Object.keys(ACTION_PERMISSIONS).filter(name => !(name in SERVICE_ACTION_PERMISSIONS)).sort())
  })

  it('has a refusal phrase for every gated action', () => {
    for (const [action, key] of Object.entries(ACTION_PERMISSIONS)) {
      if (key === null) continue
      expect(DENIED_PHRASE[action], `${action} has no refusal phrase`).toBeTruthy()
    }
  })

  it('only omits a separate Settings switch for these user-requested actions', () => {
    const exempt = Object.entries(ACTION_PERMISSIONS)
      .filter(([, k]) => k === null)
      .map(([a]) => a)
      .sort()
    expect(exempt).toEqual([
      'cancel_reminder',
      'daily_briefing',
      'list_reminders',
      'read_system_context',
      'recent_changes',
      'remember',
      'set_reminder',
      'use_clipboard',
    ])
  })
})
