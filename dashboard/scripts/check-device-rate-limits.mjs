// Run against a fresh local Next.js server without Clerk or DATABASE_URL.
// These requests are unauthenticated and must never create a device or set a PIN.
import assert from 'node:assert/strict'

const port = Number(process.env.PASEO_PORT || process.env.PORT || 3000)
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid local dashboard port')
const base = `http://127.0.0.1:${port}`

async function request(path, method, { body, headers } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body && { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(45_000), // Next dev may need to compile the route on first use.
  })
  return {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
    body: await response.json(),
  }
}

function assertUnconfigured(response) {
  assert.equal(response.status, 503, 'Use a fresh local dashboard with no Clerk or database configuration')
  assert.deepEqual(response.body, { error: 'Accounts not configured' })
}

for (const { path, limit, body } of [
  { path: '/api/device/link', limit: 10 },
  { path: '/api/device/remote/pin', limit: 5, body: { pin: '' } },
]) {
  for (let i = 0; i < limit; i++) assertUnconfigured(await request(path, 'POST', { body }))
  const blocked = await request(path, 'POST', { body })
  assert.equal(blocked.status, 429, `POST ${path} must reject request #${limit + 1}`)
  const retryAfter = Number(blocked.headers.get('retry-after'))
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60)
  assert.equal(blocked.headers.get('cache-control'), 'no-store')
  assert.deepEqual(blocked.body, { error: 'Too many requests' })

  console.log(`POST ${path}: requests #1–${limit} returned 503; request #${limit + 1}:`)
  console.log(`HTTP ${blocked.status} ${blocked.statusText}\nRetry-After: ${retryAfter}\nCache-Control: ${blocked.headers.get('cache-control')}\n\n${JSON.stringify(blocked.body)}\n`)
  assertUnconfigured(await request(path, 'GET')) // Exhausting writes must not throttle reads.
}

// Per-device vision throttle: 15/min keyed on the Bearer token hash.
const visionLimit = 15
const deviceA = { Authorization: 'Bearer smoke-test-vision-device-a' }
const deviceB = { Authorization: 'Bearer smoke-test-vision-device-b' }
const visionBody = { image: 'data:image/jpeg;base64,test', context: true }

for (let i = 0; i < visionLimit; i++) {
  assertUnconfigured(await request('/api/device/vision', 'POST', { body: visionBody, headers: deviceA }))
}
const visionBlocked = await request('/api/device/vision', 'POST', { body: visionBody, headers: deviceA })
assert.equal(visionBlocked.status, 429, `POST /api/device/vision must reject request #${visionLimit + 1}`)
const visionRetryAfter = Number(visionBlocked.headers.get('retry-after'))
assert.ok(Number.isInteger(visionRetryAfter) && visionRetryAfter >= 1 && visionRetryAfter <= 60)
assert.equal(visionBlocked.headers.get('cache-control'), 'no-store')
assert.deepEqual(visionBlocked.body, { error: 'Too many requests' })

console.log(`POST /api/device/vision: requests #1–${visionLimit} returned 503; request #${visionLimit + 1}:`)
console.log(
  `HTTP ${visionBlocked.status} ${visionBlocked.statusText}\nRetry-After: ${visionRetryAfter}\nCache-Control: ${visionBlocked.headers.get('cache-control')}\n\n${JSON.stringify(visionBlocked.body)}\n`
)
// Exhausting device A's vision budget must not throttle device B.
assertUnconfigured(await request('/api/device/vision', 'POST', { body: visionBody, headers: deviceB }))
