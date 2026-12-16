/**
 * Pure input validators — no framework imports, so they are cheap to unit test
 * and safe to use from any route or shared helper.
 *
 * Each one checks FORMAT/RANGE, not just `typeof`: "is a string" is not "is a
 * device id", and it is definitely not "is a safe relative path".
 */

/** A string trimmed to `max` characters, or undefined for non-strings/empties. */
export function str(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
}

/** A string sliced to `max` characters without trimming (may be empty). */
export function rawStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' ? v.slice(0, max) : undefined
}

/** `v` if it is one of `allowed`, else undefined. */
export function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined
}

/** true/false, or the literal strings "true"/"false". */
export function boolish(v: unknown): boolean | undefined {
  if (v === true || v === 'true') return true
  if (v === false || v === 'false') return false
  return undefined
}

/** Prisma/DB ids here are cuids; Clerk ids add `_`. Keep it to an opaque token. */
export function isId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)
}

/** An app/folder name: no path separators, control chars, or shell-shaped input. */
export function isSafeName(v: string): boolean {
  return v.length > 0 && v.length <= 60 && !/[\u0000-\u001F\u007F/\\]/.test(v)
}

/**
 * A relative path under a whitelisted root. Rejects absolute paths, drive
 * letters, traversal segments and NUL bytes — the device also normalises and
 * re-checks, but the server must never queue something that escapes the root.
 */
export function isSafeRelativePath(p: string): boolean {
  if (p.length > 400 || p.includes('\u0000')) return false
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false
  return p.split(/[\\/]/).every((seg) => seg !== '.' && seg !== '..')
}

/** A BCP-47-shaped language tag (en, en-US, pt-BR …), bounded in length. */
export function languageTag(v: unknown, fallback = 'en-US'): string {
  return typeof v === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(v) ? v : fallback
}

/**
 * A base64 image data URI of a raster format. Accepting any `data:image/*`
 * would also accept SVG, which is a document (and a script host), not a frame.
 */
export function isImageDataUri(v: string): boolean {
  return /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v)
}

// --- Remote-command contract ---------------------------------------------
//
// Shared by the browser queue (/api/commands), device-to-device queue
// (/api/device/peers), and desktop dispatch before the permission check.

export const COMMAND_ACTIONS = [
  'open_app',
  'focus_window',
  'close_app',
  'open_folder',
  'open_file',
  'reveal_in_explorer',
  'clean_temp',
  'empty_recycle_bin',
  'lock_workstation',
  'power',
  'set_volume',
  'screen_share',
] as const

export const ALLOWED_FILE_ROOTS = [
  'desktop',
  'documents',
  'downloads',
  'pictures',
  'videos',
  'music',
] as const

export const VOLUME_DIRECTIONS = ['up', 'down', 'mute'] as const
export const POWER_MODES = ['sleep', 'restart', 'reboot', 'shutdown'] as const

export type CommandAction = (typeof COMMAND_ACTIONS)[number]

export type CommandArgs = Record<string, string | boolean>

function commandName(v: unknown): string | undefined {
  const name = typeof v === 'string' ? v.trim() : ''
  return isSafeName(name) ? name : undefined
}

const COMMAND_ARG_VALIDATORS = {
  name: commandName,
  query: commandName,
  root: (v: unknown) => oneOf(typeof v === 'string' ? v.trim().toLowerCase() : v, ALLOWED_FILE_ROOTS),
  path: (v: unknown) => {
    const path = typeof v === 'string' ? v.trim() : ''
    return path && !path.includes(':') && isSafeRelativePath(path) ? path : undefined
  },
  direction: (v: unknown) => oneOf(v, VOLUME_DIRECTIONS),
  mode: (v: unknown) => oneOf(v, POWER_MODES),
  on: boolish,
}

/**
 * Validate the action and raw arguments together. Omitted fields are fine
 * unless required by the action, but a malformed supplied field must not turn
 * into an omission (which could trigger a default or a broader operation).
 * Unrelated metadata such as the enqueue request's deviceId is not forwarded.
 */
export function validateCommand(
  rawAction: unknown,
  rawArgs: unknown,
): { action: CommandAction; args: CommandArgs } | null {
  const action = oneOf(rawAction, COMMAND_ACTIONS)
  if (!action || !rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return null

  const body = rawArgs as Record<string, unknown>
  const args: CommandArgs = {}
  for (const [key, validate] of Object.entries(COMMAND_ARG_VALIDATORS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue
    const value = validate(body[key])
    if (value === undefined) return null
    args[key] = value
  }

  return hasRequiredCommandArgs(action, args) ? { action, args } : null
}

function hasRequiredCommandArgs(action: CommandAction, args: CommandArgs): boolean {
  switch (action) {
    case 'open_app':
    case 'focus_window':
    case 'close_app':
      return typeof args.name === 'string'
    case 'open_folder':
      return typeof args.name === 'string' || typeof args.root === 'string'
    case 'open_file':
    case 'reveal_in_explorer':
      return (
        typeof args.query === 'string' ||
        typeof args.name === 'string' ||
        (typeof args.root === 'string' && typeof args.path === 'string')
      )
    case 'set_volume':
      return typeof args.direction === 'string'
    case 'power':
      return typeof args.mode === 'string'
    case 'screen_share':
      return typeof args.on === 'boolean'
    default:
      return true
  }
}
