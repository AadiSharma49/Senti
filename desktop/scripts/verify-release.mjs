import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const installerName = 'Sentinel-Setup.exe'
const releaseDir = 'release'
const manifestName = 'latest.yml'
// Keep in sync with MAX_UPDATE_BYTES in shared/updateTypes.ts (the updater's limit).
const MAX_UPDATE_BYTES = 512 * 1024 * 1024
const releaseTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function parseManifest(text, version) {
  // Accept only the single-file NSIS shape emitted by electron-builder for this
  // project, not general YAML (e.g. duplicate keys, aliases, or extra entries).
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  if ((lines.length !== 7 && lines.length !== 8) || lines[1] !== 'files:') {
    throw new Error(`${manifestName} does not have the expected single-file layout`)
  }

  function field(index, prefix) {
    if (!lines[index].startsWith(prefix)) {
      throw new Error(`${manifestName} line ${index + 1}: expected ${prefix.trim()}`)
    }
    return lines[index].slice(prefix.length)
  }

  if (field(0, 'version: ') !== version) {
    throw new Error(`${manifestName} version does not match ${version}`)
  }
  if (field(2, '  - url: ') !== installerName || field(5, 'path: ') !== installerName) {
    throw new Error(`${manifestName} files[0].url and path must both be ${installerName}`)
  }

  const sha512 = field(3, '    sha512: ')
  if (!/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(sha512) || sha512 !== field(6, 'sha512: ')) {
    throw new Error(`${manifestName} must contain matching base64 SHA-512 digests`)
  }
  const rawSize = field(4, '    size: ')
  const size = Number(rawSize)
  if (!Number.isSafeInteger(size) || size <= 0 || String(size) !== rawSize) {
    throw new Error(`${manifestName} files[0].size must be a positive safe integer`)
  }
  if (size > MAX_UPDATE_BYTES) {
    throw new Error(`${manifestName} files[0].size exceeds the ${MAX_UPDATE_BYTES}-byte update limit`)
  }
  if (lines.length === 8) {
    const rawDate = field(7, 'releaseDate: ')
    const date = rawDate.slice(1, -1)
    if (!Number.isFinite(Date.parse(date)) || `'${new Date(date).toISOString()}'` !== rawDate) {
      throw new Error(`${manifestName} has an invalid releaseDate`)
    }
  }
  return { sha512, size }
}

async function requireNonemptyFile(path) {
  const info = await lstat(path)
  if (!info.isFile() || info.size === 0) {
    throw new Error(`${path} must be a non-empty regular file`)
  }
  return info.size
}

async function verifyRelease(tag) {
  const match = releaseTag.exec(tag ?? '')
  if (!match || match[0] !== tag || match[1]?.split('.').some((part) => /^0\d+$/.test(part))) {
    throw new Error('Expected a release tag vX.Y.Z[-prerelease]')
  }
  const version = tag.slice(1)
  const app = JSON.parse(await readFile('package.json', 'utf8'))
  if (app?.version !== version) {
    throw new Error(`Tag ${tag} does not match package.json version (${app?.version})`)
  }

  const manifest = parseManifest(await readFile(join(releaseDir, manifestName), 'utf8'), version)
  const installer = join(releaseDir, installerName)
  const installerSize = await requireNonemptyFile(installer)
  if (installerSize > MAX_UPDATE_BYTES) {
    throw new Error(`${installerName} exceeds the ${MAX_UPDATE_BYTES}-byte update limit`)
  }
  await requireNonemptyFile(`${installer}.blockmap`)

  const hash = createHash('sha512')
  let size = 0
  for await (const chunk of createReadStream(installer)) {
    hash.update(chunk)
    size += chunk.length
  }
  if (size !== manifest.size) {
    throw new Error(`${installerName} size mismatch: expected ${manifest.size}, read ${size}`)
  }
  if (hash.digest('base64') !== manifest.sha512) {
    throw new Error(`${installerName} SHA-512 mismatch`)
  }
  console.log(`Verified ${tag} release artifacts`)
}

try {
  await verifyRelease(process.argv[2])
} catch (error) {
  console.error(`Release verification failed: ${error.message}`)
  process.exitCode = 1
}
