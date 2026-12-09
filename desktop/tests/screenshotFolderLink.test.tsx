import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import ScreenshotFolderLink from '../src/components/common/ScreenshotFolderLink'
import { openScreenshotsFolder, SCREENSHOTS_FOLDER_LABEL } from '../src/services/screenshots'

const settingsSource = () =>
  fs.readFileSync(path.join(__dirname, '../src/components/common/SettingsPanel.tsx'), 'utf8')

afterEach(() => vi.unstubAllGlobals())

it('labels the folder the files are really saved to', () => {
  expect(SCREENSHOTS_FOLDER_LABEL).toBe('Pictures\\Sentinel Screenshots')
})

it('is a quick way to the folder from Settings, without needing anything else first', () => {
  // One click under the screen permission in the Control Center.
  expect(settingsSource()).toContain("{key === 'seeScreen' && <ScreenshotFolderLink />}")
  const html = renderToStaticMarkup(React.createElement(ScreenshotFolderLink))
  expect(html).toContain('data-testid="open-screenshots-folder"')
  expect(html).toContain('Open screenshots folder')
  expect(html).toContain('Pictures\\Sentinel Screenshots')
  expect(html).not.toContain('role="alert"')
})

it('opens the folder through the desktop bridge', async () => {
  const open = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('window', { senti: { openScreenshotsFolder: open } })
  expect(await openScreenshotsFolder()).toBe(true)
  expect(open).toHaveBeenCalledTimes(1)
})

it('reports a failure rather than pretending the folder opened', async () => {
  vi.stubGlobal('window', { senti: { openScreenshotsFolder: vi.fn().mockRejectedValue(new Error('no shell')) } })
  expect(await openScreenshotsFolder()).toBe(false)
  vi.stubGlobal('window', { senti: {} }) // older main process without the bridge
  expect(await openScreenshotsFolder()).toBe(false)
})
