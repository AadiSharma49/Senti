import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_QUIET_HOURS } from '../../../shared/proactiveTypes'
import { proactivePreferences } from '../proactivePreferences'

const on = { enabled: true, quietHours: DEFAULT_QUIET_HOURS }
const off = { ...on, enabled: false }
let dir: string
let file: string
const launch = () => proactivePreferences(() => file)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'senti-policy-'))
  mkdirSync(join(dir, 'userData'))
  file = join(dir, 'userData', 'proactive.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('blocks the old opt-in across restarts after a failed opt-out until an explicit policy save succeeds', () => {
  const prefs = launch()
  expect(prefs.savePolicy(on)).toBe(true)
  const previous = readFileSync(file, 'utf8')
  mkdirSync(file + '.tmp') // The normal atomic replace fails, but the containing directory is writable.
  expect(prefs.savePolicy(off)).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(previous)
  expect(prefs.allowsProactiveAction()).toBe(false)

  const restarted = launch()
  expect(restarted.read()).toMatchObject({ policy: off, policySaveFailed: true })
  expect(restarted.allowsProactiveAction()).toBe(false)
  expect(restarted.savePolicy(on)).toBe(false)
  rmSync(file + '.tmp', { recursive: true })
  expect(restarted.saveLog([])).toBe(true)
  expect(launch().allowsProactiveAction()).toBe(false)
  expect(restarted.savePolicy(on)).toBe(true)
  expect(launch().allowsProactiveAction()).toBe(true)
})

it('remains off in memory if the entire settings directory was unavailable during the edit', () => {
  const prefs = launch()
  expect(prefs.savePolicy(on)).toBe(true)
  const parent = join(dir, 'userData')
  renameSync(parent, parent + '.bak')
  writeFileSync(parent, '') // No policy file or sibling marker can be created here.
  expect(prefs.savePolicy(off)).toBe(false)
  rmSync(parent)
  renameSync(parent + '.bak', parent)
  expect(prefs.read().policy).toEqual(off)
  expect(prefs.allowsProactiveAction()).toBe(false)
})
