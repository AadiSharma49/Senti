import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_UPDATE_BYTES } from '../../shared/updateTypes'

const verifier = fileURLToPath(new URL('../scripts/verify-release.mjs', import.meta.url))
const version = '0.2.0'
const installerName = 'Sentinel-Setup.exe'
const installer = Buffer.from('fake installer payload')
const sha512 = createHash('sha512').update(installer).digest('base64')
const manifest = [
  `version: ${version}`,
  'files:',
  `  - url: ${installerName}`,
  `    sha512: ${sha512}`,
  `    size: ${installer.length}`,
  `path: ${installerName}`,
  `sha512: ${sha512}`,
  "releaseDate: '2026-12-08T00:00:00.000Z'",
  '',
].join('\n')

describe('release artifact verifier CLI', () => {
  let cwd: string
  let manifestPath: string
  let installerPath: string
  let blockmapPath: string

  function verify(tag = `v${version}`) {
    const result = spawnSync(process.execPath, [verifier, tag], { cwd, encoding: 'utf8' })
    expect(result.error).toBeUndefined()
    return result
  }

  function expectFailure(message: string, tag?: string) {
    const result = verify(tag)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(message)
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'sentinel-release-'))
    const release = join(cwd, 'release')
    mkdirSync(release)
    manifestPath = join(release, 'latest.yml')
    installerPath = join(release, installerName)
    blockmapPath = `${installerPath}.blockmap`
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version }))
    writeFileSync(manifestPath, manifest)
    writeFileSync(installerPath, installer)
    writeFileSync(blockmapPath, 'fake blockmap payload')
  })

  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  it('accepts matching electron-builder metadata and artifacts', () => {
    const result = verify()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Verified v${version}`)
  })

  it('accepts a matching prerelease tag and CRLF manifest', () => {
    const prerelease = `${version}-rc.1`
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: prerelease }))
    writeFileSync(manifestPath, manifest.replace(`version: ${version}`, `version: ${prerelease}`).replaceAll('\n', '\r\n'))
    expect(verify(`v${prerelease}`).status).toBe(0)
  })

  it.each(['', version, 'v01.2.0', 'v0.2.0-rc.01', 'v0.2.0+build'])('rejects invalid tag %j', (tag) => {
    expectFailure('Expected a release tag', tag)
  })

  it('rejects a tag that does not match package.json', () => {
    expectFailure('does not match package.json version', 'v0.2.1')
  })

  it('rejects a missing manifest', () => {
    rmSync(manifestPath)
    expectFailure('latest.yml')
  })

  it('rejects a mismatched manifest version', () => {
    writeFileSync(manifestPath, manifest.replace(`version: ${version}`, 'version: 0.2.1'))
    expectFailure('latest.yml version does not match')
  })

  it.each([
    ['  - url: Sentinel-Setup.exe', '  - url: subdir/Sentinel-Setup.exe', 'files[0].url and path'],
    ['path: Sentinel-Setup.exe', 'path: other.exe', 'files[0].url and path'],
    [`sha512: ${sha512}\nreleaseDate:`, `sha512: ${'A'.repeat(86)}==\nreleaseDate:`, 'matching base64 SHA-512'],
    [`size: ${installer.length}`, `size: ${installer.length + 1}`, 'size mismatch'],
    ['files:', `version: ${version}\nfiles:`, 'single-file layout'],
  ])('rejects modified manifest line %j', (line, replacement, error) => {
    writeFileSync(manifestPath, manifest.replace(line, replacement))
    expectFailure(error)
  })

  it.each([
    [MAX_UPDATE_BYTES, 'size mismatch'],
    [MAX_UPDATE_BYTES + 1, `exceeds the ${MAX_UPDATE_BYTES}-byte update limit`],
  ] as const)('checks the update limit for a manifest size of %i bytes', (size, error) => {
    writeFileSync(manifestPath, manifest.replace(`size: ${installer.length}`, `size: ${size}`))
    expectFailure(error)
  })

  it('rejects a corrupt installer even when its size is unchanged', () => {
    const corrupt = Buffer.from(installer)
    corrupt[0] ^= 1
    writeFileSync(installerPath, corrupt)
    expectFailure('Sentinel-Setup.exe SHA-512 mismatch')
  })

  it('rejects a missing or empty blockmap', () => {
    rmSync(blockmapPath)
    expectFailure('Sentinel-Setup.exe.blockmap')
    writeFileSync(blockmapPath, '')
    expectFailure('must be a non-empty regular file')
  })
})
