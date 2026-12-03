// Demonstrates the per-user rate limit on POST /api/commands.
//
// Unlike check-device-rate-limits.mjs (unauthenticated device routes), this
// route needs a signed-in Clerk user and a database, so it cannot be exercised
// against a bare local server. Instead we drive the REAL route handler with
// real Request objects and the REAL lib/ratelimit.ts — only the Clerk session
// and Prisma (the two credential-backed pieces) are stubbed in-process.
//
// Run: npm run test:commands-rate-limit
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { existsSync } from 'node:fs'

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The signed-in user the stubbed Clerk session reports; the demo flips this
// to prove buckets are per user.
globalThis.__demoUserId = 'user_alice'

const STUBS = {
  'stub:clerk': `
    export function auth() { return { userId: globalThis.__demoUserId } }
  `,
  'stub:auth': `
    export const clerkEnabled = true
    export const clerkBackendEnabled = true
  `,
  'stub:prisma': `
    import { randomUUID } from 'node:crypto'
    const devices = [{ id: 'dev_alice_pc', userId: 'user_alice' }, { id: 'dev_bob_pc', userId: 'user_bob' }]
    const commands = (globalThis.__demoCommands = [])
    export const dbEnabled = true
    export const prisma = {
      device: {
        findFirst: async ({ where }) =>
          devices.find((d) => d.id === where.id && d.userId === where.userId) ?? null,
      },
      deviceCommand: {
        create: async ({ data }) => {
          const cmd = { id: randomUUID(), state: 'queued', result: null, createdAt: new Date(), ...data }
          commands.push(cmd)
          return cmd
        },
        findMany: async ({ where, take }) =>
          commands.filter((c) => c.deviceId === where.deviceId).slice(-take).reverse(),
      },
    }
  `,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@clerk/nextjs/server') return { url: 'stub:clerk', shortCircuit: true }
    if (specifier === 'next/server')
      return { url: pathToFileURL(path.join(dashboardRoot, 'node_modules/next/server.js')).href, shortCircuit: true }
    if (specifier === '@/lib/auth') return { url: 'stub:auth', shortCircuit: true }
    if (specifier === '@/lib/prisma') return { url: 'stub:prisma', shortCircuit: true }
    if (specifier.startsWith('@/')) {
      // Real lib modules (notably ratelimit.ts), resolved like tsconfig paths.
      const file = path.join(dashboardRoot, specifier.slice(2))
      return { url: pathToFileURL(file.endsWith('.ts') ? file : `${file}.ts`).href, shortCircuit: true }
    }
    // Relative TS imports (e.g. lib/commands.ts → './http') have no extension.
    if (specifier.startsWith('.') && !path.extname(specifier)) {
      const url = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (STUBS[url]) return { format: 'module', source: STUBS[url], shortCircuit: true }
    return nextLoad(url, context)
  },
})

const { POST, GET } = await import(pathToFileURL(path.join(dashboardRoot, 'app/api/commands/route.ts')).href)

function post(body) {
  return POST(new Request('http://127.0.0.1/api/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

function postRaw(raw, headers = {}) {
  return POST(new Request('http://127.0.0.1/api/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw,
  }))
}

const LIMIT = 10
const lock = { deviceId: 'dev_alice_pc', action: 'lock_workstation' }

// Requests #1–10: legitimate taps go through and queue commands.
for (let i = 1; i <= LIMIT; i++) {
  const res = await post(lock)
  assert.equal(res.status, 200, `request #${i} should be allowed`)
  assert.equal((await res.json()).queued, true)
}
console.log(`POST /api/commands (user_alice, lock_workstation): requests #1–${LIMIT} → HTTP 200 { queued: true }`)

// Request #11: rejected.
const blocked = await post(lock)
assert.equal(blocked.status, 429, `request #${LIMIT + 1} must be rejected`)
const retryAfter = Number(blocked.headers.get('retry-after'))
assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60)
assert.equal(blocked.headers.get('cache-control'), 'no-store')
assert.deepEqual(await blocked.json(), { error: 'Too many requests' })
console.log(`\nRequest #${LIMIT + 1} (same user, lock_workstation):`)
console.log(`HTTP ${blocked.status} ${blocked.statusText}\nRetry-After: ${retryAfter}\nCache-Control: ${blocked.headers.get('cache-control')}\n\n${JSON.stringify({ error: 'Too many requests' })}\n`)

// Continued spam (power) stays blocked — the budget is per user, not per action.
const spam = await post({ deviceId: 'dev_alice_pc', action: 'power', mode: 'shutdown' })
assert.equal(spam.status, 429)
console.log('Follow-up spam (power/shutdown, same user): HTTP 429 — still blocked')

// A different signed-in user is unaffected.
globalThis.__demoUserId = 'user_bob'
const other = await post({ deviceId: 'dev_bob_pc', action: 'lock_workstation' })
assert.equal(other.status, 200)
console.log('Same moment, different user (user_bob): HTTP 200 — buckets are per user')

// --- Boundary checks on the same handler, as user_bob -------------------
const crossSite = await postRaw(JSON.stringify({ deviceId: 'dev_bob_pc', action: 'lock_workstation' }), {
  origin: 'https://evil.example',
})
assert.equal(crossSite.status, 403)
console.log('Cross-origin POST (Clerk cookie, no same-origin): HTTP 403')

const oversize = await postRaw(JSON.stringify({ deviceId: 'dev_bob_pc', action: 'lock_workstation', pad: 'x'.repeat(5000) }))
assert.equal(oversize.status, 413)
console.log('Oversized body (>4 KiB): HTTP 413')

// No Content-Length at all: this is the case a header-only check would miss.
const chunkedBody = new ReadableStream({
  start(controller) {
    for (let i = 0; i < 4; i++) controller.enqueue(new TextEncoder().encode('x'.repeat(4096)))
    controller.close()
  },
})
const chunked = await POST(
  new Request('http://127.0.0.1/api/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: chunkedBody,
    duplex: 'half',
  })
)
assert.equal(chunked.status, 413)
console.log('Chunked body with no Content-Length (streamed >4 KiB): HTTP 413')

const badAction = await post({ deviceId: 'dev_bob_pc', action: 'rm_rf' })
assert.equal(badAction.status, 400)
console.log('Unknown action (rm_rf): HTTP 400')

const badMode = await post({ deviceId: 'dev_bob_pc', action: 'power', mode: 'format c:' })
assert.equal(badMode.status, 400)
console.log('power with out-of-range mode: HTTP 400')

const missingMode = await post({ deviceId: 'dev_bob_pc', action: 'power' })
assert.equal(missingMode.status, 400)
console.log('power with no mode: HTTP 400')

const volume = await post({ deviceId: 'dev_bob_pc', action: 'set_volume', direction: 'up' })
assert.equal(volume.status, 200)
assert.deepEqual(JSON.parse(globalThis.__demoCommands.at(-1).args), { direction: 'up' })
console.log('set_volume/up: HTTP 200, queued args {"direction":"up"} (junk was dropped, not stored)')

// Exhausting the command budget must not throttle reading history.
globalThis.__demoUserId = 'user_alice'
const history = await GET(new Request('http://127.0.0.1/api/commands?deviceId=dev_alice_pc'))
assert.equal(history.status, 200)
const { commands } = await history.json()
assert.equal(commands.length, 8) // GET caps history at 8; only the 10 allowed writes were ever queued
assert.ok(commands.every((c) => c.action === 'lock_workstation' && c.state === 'queued'))
console.log('GET /api/commands (throttled user): HTTP 200 — reads unaffected, and no spam reached the queue')

console.log('\nAll assertions passed.')
