/**
 * Shared integration test harness for Sentinel's consolidated security suite.
 *
 * Design rule: NEVER stub the security controls under test.
 *   - Real Electron modules: desktop/electron/csp.ts, apiGuard.ts, navigationGuard.ts
 *   - Real desktop renderer service: desktop/src/services/screenShare.ts (only its
 *     `./api` import, the IPC hop to Electron main, is supplied by the test)
 *   - Real Next.js config & route handlers: next.config.mjs, /api/device/link,
 *     /api/device/remote/pin, /api/device/remote/session, /api/device/vision,
 *     /api/device/screen, /api/commands, /api/account
 *   - Real security libraries: lib/ratelimit.ts, lib/deviceAuth.ts,
 *     lib/remoteAuth.ts (real scrypt), lib/account.ts, lib/db.ts, lib/crypto.ts,
 *     lib/http.ts, lib/validation.ts
 *   - Real React components: components/DevicesManager.tsx,
 *     components/AccountDangerZone.tsx (transpiled from TSX & mounted via
 *     react-dom/client in happy-dom, talking to the real route handlers)
 *
 * Only external credential-backed boundaries (Clerk cloud, Postgres network,
 * paid vision/TTS/email providers) are provided in-process.
 */
import { registerHooks } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import ts from 'typescript'

export const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const repoRoot = path.resolve(dashboardRoot, '..')

// ---------------------------------------------------------------------------
// Shared stateful in-memory database + Clerk + external-provider state
// ---------------------------------------------------------------------------

function matchesWhere(row, where) {
  if (!where) return true
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!Array.isArray(cond) || !cond.some((branch) => matchesWhere(row, branch))) return false
      continue
    }
    if (key === 'NOT') {
      if (matchesWhere(row, cond)) return false
      continue
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) {
        if (!cond.in.includes(row[key])) return false
        continue
      }
      if ('gte' in cond) {
        if (!(row[key] instanceof Date) || row[key].getTime() < cond.gte.getTime()) return false
        continue
      }
      if ('gt' in cond) {
        if (!(row[key] instanceof Date) || row[key].getTime() <= cond.gt.getTime()) return false
        continue
      }
      if ('lte' in cond) {
        if (!(row[key] instanceof Date) || row[key].getTime() > cond.lte.getTime()) return false
        continue
      }
      if ('lt' in cond) {
        if (!(row[key] instanceof Date) || row[key].getTime() >= cond.lt.getTime()) return false
        continue
      }
    }
    if (row[key] !== cond) return false
  }
  return true
}

function createState() {
  const users = []
  const devices = []
  const remoteSessions = []
  const remoteSignals = []
  const deviceCommands = []
  const sharedClipboards = []
  const screenFrames = []
  const fileRequests = []

  let lockTail = Promise.resolve()

  const db = {
    user: {
      findUnique: async ({ where }) => {
        const row = users.find((u) => matchesWhere(u, where))
        return row ? { ...row } : null
      },
      upsert: async ({ where, update, create }) => {
        const existing = users.find((u) => matchesWhere(u, where))
        if (existing) {
          Object.assign(existing, update)
          return { ...existing }
        }
        const row = { createdAt: new Date(), email: null, name: null, ...create }
        users.push(row)
        return { ...row }
      },
      deleteMany: async ({ where }) => {
        const before = users.length
        for (let i = users.length - 1; i >= 0; i--) {
          if (matchesWhere(users[i], where)) users.splice(i, 1)
        }
        return { count: before - users.length }
      },
    },
    device: {
      create: async ({ data }) => {
        const row = {
          id: data.id ?? `dev_${randomUUID().slice(0, 12)}`,
          name: 'New device',
          os: 'unknown',
          status: 'offline',
          linked: false,
          lastSeen: new Date(),
          createdAt: new Date(),
          hardwareIdHash: null,
          activity: null,
          vitals: null,
          reportedAt: null,
          remotePinHash: null,
          remoteAuthFailures: 0,
          remoteAuthExpiresAt: null,
          ...data,
        }
        devices.push(row)
        return { ...row }
      },
      findUnique: async ({ where }) => {
        const row = devices.find((d) => matchesWhere(d, where))
        return row ? { ...row } : null
      },
      findFirst: async ({ where }) => {
        const row = devices.find((d) => matchesWhere(d, where))
        return row ? { ...row } : null
      },
      findMany: async ({ where } = {}) => {
        return devices
          .filter((d) => matchesWhere(d, where))
          .map((d) => ({ ...d }))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      },
      update: async ({ where, data }) => {
        const row = devices.find((d) => matchesWhere(d, where))
        if (!row) throw new Error(`Device not found for update: ${JSON.stringify(where)}`)
        Object.assign(row, data)
        return { ...row }
      },
      deleteMany: async ({ where }) => {
        const before = devices.length
        for (let i = devices.length - 1; i >= 0; i--) {
          if (matchesWhere(devices[i], where)) devices.splice(i, 1)
        }
        return { count: before - devices.length }
      },
    },
    remoteSession: {
      findFirst: async ({ where }) => {
        const matches = remoteSessions.filter((s) => matchesWhere(s, where))
        if (!matches.length) return null
        return { ...matches[matches.length - 1] }
      },
      create: async ({ data }) => {
        const now = new Date()
        const row = {
          id: `ses_${randomUUID().slice(0, 12)}`,
          state: 'pending',
          attempts: 0,
          emailCodeHash: null,
          emailCodeSentAt: null,
          createdAt: now,
          heartbeatAt: now,
          endedAt: null,
          ...data,
        }
        remoteSessions.push(row)
        return { ...row }
      },
      update: async ({ where, data }) => {
        const row = remoteSessions.find((s) => matchesWhere(s, where))
        if (!row) throw new Error(`RemoteSession not found: ${JSON.stringify(where)}`)
        Object.assign(row, data)
        return { ...row }
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const row of remoteSessions) {
          if (matchesWhere(row, where)) {
            Object.assign(row, data)
            count++
          }
        }
        return { count }
      },
      deleteMany: async ({ where }) => {
        const before = remoteSessions.length
        for (let i = remoteSessions.length - 1; i >= 0; i--) {
          if (matchesWhere(remoteSessions[i], where)) remoteSessions.splice(i, 1)
        }
        return { count: before - remoteSessions.length }
      },
    },
    remoteSignal: {
      findFirst: async ({ where: { session, ...where } }) => {
        const row = remoteSignals.find((s) => matchesWhere(s, where) && (!session ||
          remoteSessions.some((r) => r.id === s.sessionId && matchesWhere(r, session))))
        return row ? { ...row } : null
      },
      findMany: async ({ where, take }) => remoteSignals.filter((s) => matchesWhere(s, where)).slice(0, take),
      upsert: async ({ where, update, create }) => {
        const row = remoteSignals.find((s) => matchesWhere(s, where))
        if (row) Object.assign(row, update)
        else remoteSignals.push({ ...create })
        return row ?? create
      },
      deleteMany: async ({ where: { session, ...where } }) => {
        let count = 0
        for (let i = remoteSignals.length - 1; i >= 0; i--) {
          const s = remoteSignals[i]
          if (!matchesWhere(s, where) || (session && !remoteSessions.some((r) => r.id === s.sessionId && matchesWhere(r, session)))) continue
          remoteSignals.splice(i, 1)
          count++
        }
        return { count }
      },
    },
    deviceCommand: {
      create: async ({ data }) => {
        const row = {
          id: `cmd_${randomUUID().slice(0, 12)}`,
          state: 'pending',
          args: '{}',
          result: null,
          createdAt: new Date(),
          ranAt: null,
          ...data,
        }
        deviceCommands.push(row)
        return { ...row }
      },
      findMany: async ({ where, take = 8 }) => {
        return deviceCommands
          .filter((c) => matchesWhere(c, where))
          .slice(-take)
          .reverse()
          .map((c) => ({ ...c }))
      },
    },
    sharedClipboard: {
      deleteMany: async ({ where }) => {
        const before = sharedClipboards.length
        for (let i = sharedClipboards.length - 1; i >= 0; i--) {
          if (matchesWhere(sharedClipboards[i], where)) sharedClipboards.splice(i, 1)
        }
        return { count: before - sharedClipboards.length }
      },
    },
    screenFrame: {
      findUnique: async ({ where }) => {
        const row = screenFrames.find((f) => matchesWhere(f, where))
        return row ? { ...row } : null
      },
      upsert: async ({ where, create, update }) => {
        const existing = screenFrames.find((f) => matchesWhere(f, where))
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() })
          return { ...existing }
        }
        const row = { sharing: true, updatedAt: new Date(), ...create }
        screenFrames.push(row)
        return { ...row }
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const row of screenFrames) {
          if (matchesWhere(row, where)) {
            Object.assign(row, data, { updatedAt: new Date() })
            count++
          }
        }
        return { count }
      },
    },
    fileRequest: {
      create: async ({ data }) => {
        const row = { id: `file_${randomUUID().slice(0, 12)}`, state: 'pending', payload: null, error: null, ...data }
        fileRequests.push(row)
        return { ...row }
      },
      findFirst: async ({ where }) => {
        const row = fileRequests.find((r) => matchesWhere(r, where))
        return row ? { ...row } : null
      },
      findMany: async ({ where, take = fileRequests.length }) => fileRequests
        .filter((r) => matchesWhere(r, where))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, take)
        .map((r) => {
          const { id, kind, root, relPath, createdAt, expiresAt } = r
          return { id, kind, root, relPath, createdAt, expiresAt }
        }),
      updateMany: async ({ where, data }) => {
        const rows = fileRequests.filter((r) => matchesWhere(r, where))
        rows.forEach((r) => Object.assign(r, data))
        return { count: rows.length }
      },
      deleteMany: async ({ where }) => {
        const before = fileRequests.length
        for (let i = fileRequests.length - 1; i >= 0; i--) {
          if (matchesWhere(fileRequests[i], where)) fileRequests.splice(i, 1)
        }
        return { count: before - fileRequests.length }
      },
    },
    $queryRaw: async (sql) => {
      if (!/clock_timestamp\(\)/i.test(sql.join(''))) throw new Error(`Unexpected query: ${sql.join('')}`)
      return [{ now: new Date() }]
    },
    $transaction: async (fnOrOps) => {
      if (Array.isArray(fnOrOps)) {
        return Promise.all(fnOrOps)
      }
      let release
      try {
        return await fnOrOps({
          ...db,
          $queryRaw: async (sql, id, userId) => {
            const text = Array.isArray(sql) ? sql.join('') : String(sql)
            if (!/FROM\s+"Device"[\s\S]+FOR\s+UPDATE/i.test(text)) {
              throw new Error(`Unexpected $queryRaw SQL: ${text}`)
            }
            const prev = lockTail
            lockTail = new Promise((resolve) => { release = resolve })
            await prev
            return devices
              .filter((d) => d.id === id && d.userId === userId)
              .map((d) => ({ ...d }))
          },
        })
      } finally {
        release?.()
      }
    },
  }

  return {
    tables: { users, devices, remoteSessions, remoteSignals, deviceCommands, sharedClipboards, screenFrames, fileRequests },
    prisma: db,
    /** Stands in for Electron main's `apiRequest`; a test points it at a real route handler. */
    deviceApi: null,
    clerk: {
      userId: null,
      sessionId: null,
      email: 'owner@example.com',
      firstName: 'Owner',
      activeSessions: [],
      revokedSessions: [],
      deletedUsers: [],
      browserSignOutCalls: 0,
    },
    visionCalls: 0,
    ttsCalls: 0,
  }
}

export const testEnv = (globalThis.__SENTI_SECURITY_TEST_ENV__ = createState())

export function resetTestData() {
  testEnv.tables.users.length = 0
  testEnv.tables.devices.length = 0
  testEnv.tables.remoteSessions.length = 0
  testEnv.tables.remoteSignals.length = 0
  testEnv.tables.deviceCommands.length = 0
  testEnv.tables.sharedClipboards.length = 0
  testEnv.tables.screenFrames.length = 0
  testEnv.tables.fileRequests.length = 0
  testEnv.deviceApi = null
  testEnv.clerk.userId = null
  testEnv.clerk.sessionId = null
  testEnv.clerk.activeSessions.length = 0
  testEnv.clerk.revokedSessions.length = 0
  testEnv.clerk.deletedUsers.length = 0
  testEnv.clerk.browserSignOutCalls = 0
  testEnv.visionCalls = 0
  testEnv.ttsCalls = 0
}

// ---------------------------------------------------------------------------
// Module loader hooks (installed once)
// ---------------------------------------------------------------------------

const STUBS = {
  'stub:clerk-server': `
    const env = globalThis.__SENTI_SECURITY_TEST_ENV__
    export function auth() {
      return { userId: env.clerk.userId, sessionId: env.clerk.sessionId }
    }
    export async function currentUser() {
      if (!env.clerk.userId) return null
      return {
        id: env.clerk.userId,
        firstName: env.clerk.firstName,
        primaryEmailAddress: { emailAddress: env.clerk.email },
      }
    }
    export async function clerkClient() {
      return {
        sessions: {
          getSessionList: async ({ userId, offset = 0, limit = 100 }) => {
            const matching = env.clerk.activeSessions.filter((s) => s.userId === userId)
            return { data: matching.slice(offset, offset + limit) }
          },
          revokeSession: async (sessionId) => {
            env.clerk.revokedSessions.push(sessionId)
            const idx = env.clerk.activeSessions.findIndex((s) => s.id === sessionId)
            if (idx >= 0) env.clerk.activeSessions.splice(idx, 1)
          },
        },
        users: {
          deleteUser: async (userId) => {
            env.clerk.deletedUsers.push(userId)
          },
        },
      }
    }
  `,
  'stub:clerk-client': `
    const env = globalThis.__SENTI_SECURITY_TEST_ENV__
    export function useClerk() {
      return {
        signOut: async () => {
          env.clerk.browserSignOutCalls++
        },
      }
    }
    export function UserButton() { return null }
    export function SignIn() { return null }
    export function SignUp() { return null }
  `,
  'stub:next-link': `
    export default function Link({ href, children, ...rest }) {
      const React = globalThis.__SENTI_TEST_REACT__
      return React.createElement('a', { href: typeof href === 'string' ? href : '#', ...rest }, children)
    }
  `,
  'stub:next-navigation': `
    export function useRouter() {
      return { push() {}, replace() {}, back() {}, prefetch() {} }
    }
    export function usePathname() { return '/dashboard' }
    export function redirect() {}
  `,
  'stub:auth': `
    export const clerkEnabled = true
    export const clerkBackendEnabled = true
  `,
  'stub:prisma': `
    export const dbEnabled = true
    export const prisma = globalThis.__SENTI_SECURITY_TEST_ENV__.prisma
  `,
  'stub:vision': `
    export async function describeImage() {
      globalThis.__SENTI_SECURITY_TEST_ENV__.visionCalls++
      return 'You have a terminal open.'
    }
    export async function describeScreenContext() {
      globalThis.__SENTI_SECURITY_TEST_ENV__.visionCalls++
      return { summary: 'Editing code', apps: ['VS Code'], activity: 'coding', label: 'editor' }
    }
  `,
  'stub:tts': `
    export async function generateSpeech() {
      globalThis.__SENTI_SECURITY_TEST_ENV__.ttsCalls++
      return 'data:audio/mpeg;base64,SUQz'
    }
  `,
  'stub:email': `
    export const emailEnabled = false
    export async function sendRemoteCode() { return false }
  `,
  // desktop/src/services/api.ts hands every call to Electron main over IPC.
  // There is no main process here, so the test supplies that hop.
  'stub:desktop-api': `
    export async function api(path, opts = {}) {
      return globalThis.__SENTI_SECURITY_TEST_ENV__.deviceApi(path, opts)
    }
  `,
}

function resolveWithExtensions(basePath) {
  for (const ext of ['', '.ts', '.tsx', '.mjs', '.js']) {
    const candidate = `${basePath}${ext}`
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href
    }
  }
  return null
}

if (!globalThis.__SENTI_SECURITY_HOOKS_INSTALLED__) {
  globalThis.__SENTI_SECURITY_HOOKS_INSTALLED__ = true

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@clerk/nextjs/server') return { url: 'stub:clerk-server', shortCircuit: true }
      if (specifier === '@clerk/nextjs') return { url: 'stub:clerk-client', shortCircuit: true }
      if (specifier === 'next/link') return { url: 'stub:next-link', shortCircuit: true }
      if (specifier === 'next/navigation') return { url: 'stub:next-navigation', shortCircuit: true }
      if (specifier === '@/lib/auth') return { url: 'stub:auth', shortCircuit: true }
      if (specifier === '@/lib/prisma') return { url: 'stub:prisma', shortCircuit: true }
      if (specifier === '@/lib/vision') return { url: 'stub:vision', shortCircuit: true }
      if (specifier === '@/lib/tts') return { url: 'stub:tts', shortCircuit: true }
      if (specifier === '@/lib/email') return { url: 'stub:email', shortCircuit: true }

      if (specifier === 'next/server') {
        return {
          url: pathToFileURL(path.join(dashboardRoot, 'node_modules/next/server.js')).href,
          shortCircuit: true,
        }
      }

      // Relative imports inside our own source trees (never intercept node_modules)
      if (context.parentURL?.startsWith('file:')) {
        const parentFile = fileURLToPath(context.parentURL)
        if (!parentFile.includes(`${path.sep}node_modules${path.sep}`) && specifier.startsWith('.')) {
          const target = path.resolve(path.dirname(parentFile), specifier)
          if (target === path.join(dashboardRoot, 'lib', 'auth')) {
            return { url: 'stub:auth', shortCircuit: true }
          }
          if (target === path.join(dashboardRoot, 'lib', 'prisma')) {
            return { url: 'stub:prisma', shortCircuit: true }
          }
          if (target === path.join(repoRoot, 'desktop', 'src', 'services', 'api')) {
            return { url: 'stub:desktop-api', shortCircuit: true }
          }
          if (!path.extname(specifier)) {
            const resolved = resolveWithExtensions(target)
            if (resolved) return { url: resolved, shortCircuit: true }
          }
        }
      }

      if (specifier.startsWith('@/')) {
        const resolved = resolveWithExtensions(path.join(dashboardRoot, specifier.slice(2)))
        if (resolved) return { url: resolved, shortCircuit: true }
      }

      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (STUBS[url]) return { format: 'module', source: STUBS[url], shortCircuit: true }
      if (url.startsWith('file:') && url.endsWith('.tsx')) {
        const source = readFileSync(fileURLToPath(url), 'utf8')
        const { outputText } = ts.transpileModule(source, {
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
          fileName: fileURLToPath(url),
        })
        return { format: 'module', source: outputText, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
}

export function importDashboard(relPath) {
  return import(pathToFileURL(path.join(dashboardRoot, relPath)).href)
}

export function importDesktop(relPath) {
  return import(pathToFileURL(path.join(repoRoot, 'desktop', relPath)).href)
}

// ---------------------------------------------------------------------------
// DOM harness (happy-dom + real react-dom/client)
// ---------------------------------------------------------------------------

export async function createDomHarness(url = 'http://127.0.0.1:3000/dashboard') {
  const { Window } = await import('happy-dom')
  const win = new Window({ url })
  const redirects = []

  // Intercept window.location.assign so AccountDangerZone's redirect is recorded
  // cleanly without happy-dom tearing down the page.
  const origLocation = win.location
  Object.defineProperty(win, 'location', {
    configurable: true,
    value: new Proxy(origLocation, {
      get(target, prop) {
        if (prop === 'assign') return (dest) => redirects.push(String(dest))
        const val = Reflect.get(target, prop)
        return typeof val === 'function' ? val.bind(target) : val
      },
    }),
  })

  // Install DOM globals BEFORE importing react-dom/client so React's module-init
  // `canUseDOM` check sees a real DOM (required for input value tracking / onChange).
  const globals = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLFormElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'CustomEvent',
    'MutationObserver',
    'getComputedStyle',
  ]
  const saved = new Map()
  for (const key of globals) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'window' ? win : win[key],
    })
  }
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevFetch = globalThis.fetch
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const React = (await import('react')).default
  const { act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  globalThis.__SENTI_TEST_REACT__ = React

  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const root = createRoot(container)

  return {
    window: win,
    document: win.document,
    container,
    redirects,
    React,
    act,
    async render(element) {
      await act(async () => {
        root.render(element)
      })
    },
    async flush() {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0))
      })
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0))
      })
    },
    async type(input, value) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set
        setter.call(input, value)
        input.dispatchEvent(new win.Event('input', { bubbles: true }))
        input.dispatchEvent(new win.Event('change', { bubbles: true }))
      })
    },
    async submit(form) {
      await act(async () => {
        form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0))
      })
    },
    async pressKey(el, key) {
      await act(async () => {
        el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      })
    },
    setFetch(fn) {
      globalThis.fetch = fn
      win.fetch = fn
    },
    async cleanup() {
      await act(async () => {
        root.unmount()
      })
      globalThis.fetch = prevFetch
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      await win.happyDOM.close()
    },
  }
}
