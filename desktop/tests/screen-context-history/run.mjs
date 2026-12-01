// Windows-only, offline. Invoke from any directory with PASEO_PORT2 set.
import { build } from 'esbuild'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import tailwindConfig from '../../tailwind.config.js'
import { createServer } from 'node:http'
import { createHash, randomUUID, randomInt } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'

const here = fileURLToPath(new URL('.', import.meta.url))
const desktop = resolve(here, '../..')
const port = Number(process.env.PASEO_PORT2)
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'PASEO_PORT2 must be assigned')
const origin = `http://127.0.0.1:${port}`
const prefix = `/${randomUUID()}/`
const exe = process.env.HISTORY_ELECTRON || createRequire(import.meta.url)('electron')
const temp = await mkdtemp(join(process.env.TMPDIR || join(process.env.LOCALAPPDATA, 'Temp/opencode'), 'senti-history-'))
const output = join(temp, 'artifacts')
const visionCalls = []
let child, server
try {
  await mkdir(output)
  const { outputFiles } = await build({
    absWorkingDir: desktop, entryPoints: [join(here, 'renderer.jsx')], bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    jsx: 'automatic', minify: true, target: 'chrome120',
    // Settings imports the wake store; its off-path voice model isn't required.
    plugins: [{ name: 'no-speech-model', setup(b) {
      b.onResolve({ filter: /\/speechRecognition$/ }, () => ({ path: 'speech', namespace: 'excluded' }))
      b.onLoad({ filter: /.*/, namespace: 'excluded' }, () => ({ contents:
        'const unavailable=()=>{throw Error("Voice disabled in history test")}; export { unavailable as loadSpeechRecognition, unavailable as transcribeRaw }' }))
    } }],
  })
  const css = await postcss([tailwind({ ...tailwindConfig, content: [join(desktop, 'src/**/*.{js,jsx,ts,tsx}').replaceAll('\\','/')] })])
    .process(await readFile(join(desktop, 'src/index.css'), 'utf8'), { from: join(desktop, 'src/index.css') })
  const ticket = randomInt(20000, 90000)
  // These pages are capture stimuli, NOT inputs to the OCR endpoint.
  const scenes = [
    ['Field Journal', 'Reading the survey', `Reviewing lake samples for batch ${ticket}.`],
    ['Build Monitor', 'Checking the release', `Running build ${ticket + 1} for the desktop client.`],
    ['Draft Notes', 'Writing a follow up', `Preparing report ${ticket + 2} after the review.`],
  ]
  const ui = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="ui.css"><title>Sentinel Settings</title></head><body><div id="root"></div><script defer src="ui.js"></script></body></html>'
  server = createServer(async (req, res) => {
    const send = (status, type, body) => res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src blob:; img-src data:",
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' }).end(body)
    try {
      if (req.headers.host !== `127.0.0.1:${port}` || !req.url.startsWith(prefix)) return send(404, 'text/plain', '')
      const file = req.url.slice(prefix.length)
      if (req.method === 'GET') {
        if (file === 'ui') return send(200, 'text/html', ui)
        if (file === 'ui.js') return send(200, 'text/javascript', outputFiles[0].contents)
        if (file === 'ui.css') return send(200, 'text/css', css.css)
        if (file === 'source') return send(200, 'text/html', `<!doctype html><meta charset="utf-8"><title>Owned capture page</title><style>body{padding:5vh 4vw;background:#fafafa;color:#101820;font:28px 'Segoe UI',sans-serif}header{font-size:32px;border-bottom:4px solid #277978;padding-bottom:22px}h1{font-size:44px;margin-top:65px}</style><header></header><h1></h1><p></p>`)
      }
      if (req.method !== 'POST' || file !== 'api/device/vision' || req.headers.origin !== origin) return send(404, 'text/plain', '')
      const chunks = []; let size = 0
      for await (const chunk of req) { size += chunk.length; assert(size < 1024*1024); chunks.push(chunk) }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert(body.context === true && body.image.startsWith('data:image/jpeg;base64,'))
      const jpeg = Buffer.from(body.image.split(',')[1], 'base64')
      const name = `watcher-${visionCalls.length + 1}.jpg`
      await writeFile(join(output, name), jpeg)
      // OCR receives only the exact image bytes posted by the unmodified watcher.
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'ocr.ps1'), join(output, name)], { windowsHide: true, timeout: 20000 })
      const { lines, language } = JSON.parse(stdout.replace(/^\uFEFF/, ''))
      assert(lines.length >= 3, `OCR did not recognize the document: ${JSON.stringify(lines)}`)
      const [app, label, ...rest] = lines
      const summary = rest.join(' ')
      const activity = /^reading/i.test(label) ? 'reading' : /^writing/i.test(label) ? 'writing' : 'unknown'
      const context = { summary, label, apps: [app], activity }
      visionCalls.push({ jpeg: name, sha256: createHash('sha256').update(jpeg).digest('hex'), language, lines, context })
      console.log(`${name}: ${lines.join(' | ')}`)
      send(200, 'application/json', JSON.stringify({ context }))
    } catch (err) { console.error(err); if (!res.headersSent) send(500, 'application/json', JSON.stringify({ error: String(err) })) }
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok)) // no fallback port
  const env = { ...process.env, HISTORY_BASE: origin + prefix, HISTORY_TEMP: temp, HISTORY_SCENES: JSON.stringify(scenes) }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(exe, [join(here, 'browser.cjs')], { env, windowsHide: true, stdio: 'inherit' })
  const code = await new Promise((ok, fail) => { child.once('exit', ok); child.once('error', fail) })
  assert.equal(code, 0, 'Isolated browser run failed')
  assert.equal(visionCalls.length, 3)
  // Independently check the saved bitmaps, not just the DOM, before publishing.
  for (const when of ['before', 'after']) {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'ocr.ps1'), join(output, when + '.png')], { windowsHide: true, timeout: 20000 })
    const text = JSON.parse(stdout.replace(/^\uFEFF/, '')).lines.join(' ')
    if (when === 'before') assert(text.includes(String(ticket + 1)), 'Before screenshot lacks the observed build')
    else assert(/No screen summaries/i.test(text) && !text.includes(String(ticket + 1)), 'After screenshot is stale')
  }
  await writeFile(join(output, 'ocr.json'), JSON.stringify(visionCalls, null, 2) + '\n')
  const evidence = join(here, 'evidence')
  await mkdir(evidence, { recursive: true })
  for (const f of await readdir(output)) await copyFile(join(output, f), join(evidence, f))
  console.log(`Verified; evidence: ${evidence}`)
} finally {
  if (child && child.exitCode === null && child.pid) child.kill()
  if (server?.listening) { server.closeAllConnections(); await new Promise(ok => server.close(ok)) }
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
