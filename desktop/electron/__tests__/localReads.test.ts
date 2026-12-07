import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BATTERY_PS, VOLUME_LEVEL_PS, parseBatteryOutput, parseVolumeOutput } from '../localReads'

describe('parseBatteryOutput', () => {
  it('reads percent and charging flag from the last non-empty line', () => {
    expect(parseBatteryOutput('76,1\r\n')).toEqual({ percent: 76, charging: true })
    expect(parseBatteryOutput('18,0\n')).toEqual({ percent: 18, charging: false })
    expect(parseBatteryOutput('\n  100,1  \n')).toEqual({ percent: 100, charging: true })
  })

  it('ignores noise printed before the value', () => {
    expect(parseBatteryOutput('Get-WmiObject : warning\n42,0')).toEqual({ percent: 42, charging: false })
  })

  it('reports no battery rather than a fake one', () => {
    expect(parseBatteryOutput('none')).toBeNull()
    expect(parseBatteryOutput('')).toBeNull()
    expect(parseBatteryOutput('\n\n')).toBeNull()
    expect(parseBatteryOutput('none\n')).toBeNull()
  })

  it('rejects values Windows could plausibly hand back instead of a percent', () => {
    expect(parseBatteryOutput(',1')).toBeNull()
    expect(parseBatteryOutput('unknown,1')).toBeNull()
    expect(parseBatteryOutput('-5,1')).toBeNull()
    expect(parseBatteryOutput('101,0')).toBeNull()
    expect(parseBatteryOutput('NaN,0')).toBeNull()
  })

  it('treats an unrecognised charging state as not charging', () => {
    expect(parseBatteryOutput('55,')).toEqual({ percent: 55, charging: false })
    expect(parseBatteryOutput('55,x')).toEqual({ percent: 55, charging: false })
  })
})

describe('parseVolumeOutput', () => {
  it('reads a plain percentage', () => {
    expect(parseVolumeOutput('58\n')).toBe(58)
    expect(parseVolumeOutput('0')).toBe(0)
    expect(parseVolumeOutput('100')).toBe(100)
  })

  it('uses the value after Add-Type warnings', () => {
    expect(parseVolumeOutput('Add-Type : warning about line 3\n47')).toBe(47)
  })

  it('returns null for an unreadable value so the caller falls through', () => {
    expect(parseVolumeOutput('')).toBeNull()
    expect(parseVolumeOutput('err')).toBeNull()
    expect(parseVolumeOutput('compile failed\nerr')).toBeNull()
    expect(parseVolumeOutput('101')).toBeNull()
    expect(parseVolumeOutput('-1')).toBeNull()
    expect(parseVolumeOutput('48.5')).toBeNull()
  })
})

/**
 * The renderer talks to these reads over named IPC channels. A channel renamed
 * on either side fails at runtime with "no handler registered" — invisible to
 * every behavioural test above, because they call the parsers directly.
 */
describe('local fast-path IPC wiring', () => {
  const preload = readFileSync(join(__dirname, '..', 'preload.ts'), 'utf8')
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  const rendererTypes = readFileSync(join(__dirname, '..', '..', 'src', 'vite-env.d.ts'), 'utf8')

  it('exposes battery and volumeLevel on window.senti with the right channel names', () => {
    expect(preload).toContain("battery: () => ipcRenderer.invoke('senti:battery')")
    expect(preload).toContain("volumeLevel: () => ipcRenderer.invoke('senti:volume-level')")
    expect(rendererTypes).toContain('battery: () => Promise<{ percent: number; charging: boolean } | null>')
    expect(rendererTypes).toContain('volumeLevel: () => Promise<number | null>')
  })

  it('handles both channels in main through the tested parsers and scripts', () => {
    expect(main).toContain("ipcMain.handle('senti:battery', () => readBattery())")
    expect(main).toContain("ipcMain.handle('senti:volume-level', () => readVolumeLevel())")
    expect(main).toContain("from './localReads'")
    expect(main).toMatch(/parseBatteryOutput\(String\(stdout \?\? ''\)\)/)
    expect(main).toMatch(/parseVolumeOutput\(String\(stdout \?\? ''\)\)/)
    expect(main).toContain("'-Command', BATTERY_PS]")
    expect(main).toContain("'-Command', VOLUME_LEVEL_PS]")
    // The scripts themselves are the ones imported from localReads, not copies.
    expect(BATTERY_PS).toContain('Win32_Battery')
    expect(VOLUME_LEVEL_PS).toContain('GetMasterVolumeLevelScalar')
  })
})