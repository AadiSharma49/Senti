// Two hidden, sandboxed Chromium renderers in an ephemeral Electron process.
// No desktopCapturer enumeration, OS input, debugger socket, or monitor source.
const { app, BrowserWindow, session } = require('electron')
const { writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const assert = require('node:assert/strict')

const base = process.env.HISTORY_BASE, temp = process.env.HISTORY_TEMP
const scenes = JSON.parse(process.env.HISTORY_SCENES)
const out = join(temp, 'artifacts')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const save = (name, value) => writeFile(join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n')
assert.equal(new URL(base).origin, `http://127.0.0.1:${Number(process.env.PASEO_PORT2)}`)
app.setPath('userData', join(temp, 'profile'))
app.setPath('sessionData', join(temp, 'profile'))
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
for (const flag of ['no-proxy-server', 'disable-background-networking', 'disable-component-update', 'disable-sync', 'disable-extensions', 'disable-renderer-backgrounding', 'disable-background-timer-throttling']) app.commandLine.appendSwitch(flag)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
const watchdog = setTimeout(() => { console.error('Browser test timed out'); app.exit(1) }, 90000)

async function run() {
  const ses = session.fromPartition('history-proof') // Not persistent
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith(base) }))
  // Electron 30 checks generic 'media' for display capture. HTTP Permissions-
  // Policy independently denies camera and microphone on every served page.
  const allowCapture = p => p === 'media' || p === 'display-capture'
  ses.setPermissionRequestHandler((_, permission, cb) => cb(allowCapture(permission)))
  ses.setPermissionCheckHandler((_, permission) => allowCapture(permission))
  const window = (w,h,offscreen = false) => new BrowserWindow({ show: false, width: w, height: h, useContentSize: true, autoHideMenuBar: true,
    webPreferences: { session: ses, offscreen, backgroundThrottling: false, contextIsolation: true, sandbox: true, nodeIntegration: false } })
  const source = window(920, 570), ui = window(840, 680, true)
  const wc = ui.webContents
  wc.on('console-message', (_, level, message) => { if (level >= 2 && !message.startsWith('Permissions policy violation:')) console.log('Renderer:', message) })
  const ev = code => wc.executeJavaScript(code)
  const cdp = (cmd, args = {}) => wc.debugger.sendCommand(cmd, args)
  wc.debugger.attach('1.3') // in-process, not a debugging port
  wc.debugger.on('message', (_, method) => {
    if (method === 'Page.javascriptDialogOpening') { console.error('Unexpected dialog'); app.exit(1) }
  })
  console.log('Browser initialized')
  let captureRequests = 0
  ses.setDisplayMediaRequestHandler((req, done) => {
    if (req.frame !== wc.mainFrame || req.frame.url !== base + 'ui') return done({})
    captureRequests++
    console.log('Granted controlled page capture')
    // Only pixels of THIS owned document, no sharing of system or mic audio.
    done({ video: source.webContents.mainFrame })
  })
  const draw = scene => source.webContents.executeJavaScript(`[...document.querySelectorAll('header,h1,p')].forEach((el,i)=>el.textContent=${JSON.stringify(scene)}[i]); true`)
  await source.loadURL(base + 'source')
  await draw(scenes[0])
  console.log('Controlled source ready')
  await ui.loadURL(base + 'ui')
  console.log('Settings renderer loaded')
  await cdp('Page.enable')
  const state = () => ev('window.inspectHistoryState()')
  const waitFor = async (expr, timeout = 24000) => {
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      const value = await ev(expr); if (value) return value
      await sleep(80)
    }
    throw Error(`Timed out: ${expr}\nstate: ${JSON.stringify(await state())}`)
  }
  const toggle = `document.querySelector('button[aria-label="Watch my screen in the background"]')`
  const section = `document.getElementById('screen-history-title').closest('section')`
  const clear = `${section}.querySelector('button')`
  async function click(target) {
    const {x,y} = await ev(`(()=>{const el=${target}; el.scrollIntoView({block:'nearest'}); const r=el.getBoundingClientRect(); const x=r.x+r.width/2,y=r.y+r.height/2;if(!el.contains(document.elementFromPoint(x,y)))throw Error('Covered button'); return {x,y}})()`)
    await cdp('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',buttons:1,clickCount:1,x,y})
    await cdp('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',buttons:0,clickCount:1,x,y})
  }
  const shot = async name => {
    // getState/DOM can update a frame before the offscreen compositor does.
    // Wait for painting; an immediate capturePage() can return the old bitmap.
    await ev('new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(true))))')
    wc.invalidate()
    await sleep(200)
    const image = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true })
    assert(!image.isEmpty(), 'Empty renderer screenshot')
    await writeFile(join(out, name + '.png'), image.toPNG())
    console.log(`${name} UI screenshot:`, image.getSize())
  }
  await waitFor(`!!${toggle}`)
  assert.deepEqual(await state(), { history: [], current: null, watching: false, justUpdated: false })
  await click(toggle)
  console.log('Clicked watch toggle:', await state())
  await waitFor('window.inspectHistoryState().history.length === 1')
  await draw(scenes[1])
  await waitFor('window.inspectHistoryState().history.length === 2')
  // Align screenshots on the watch toggle and its real history controls.
  await ev(`${toggle}.parentElement.parentElement.scrollIntoView({block:'start'})`)
  await sleep(200)
  const before = await state()
  assert.equal(before.watching, true)
  assert.deepEqual(before.current, before.history[1])
  const list = await ev(`Array.from(${section}.querySelectorAll('li'),li=>li.innerText)`)
  assert.equal(list.length, 2)
  for (const [i, row] of before.history.entries()) {
    assert(row.summary.includes(scenes[i][2].match(/\d+/)[0]), 'Missing randomized ticket in OCR result')
    assert(list[1 - i].includes(row.summary), 'UI must render the observed summary newest first')
  }
  await shot('before')
  await save('before', before)
  await click(clear)
  const after = await state()
  assert.deepEqual(after, { history: [], current: null, watching: true, justUpdated: false })
  await waitFor(`${clear}.disabled && ${section}.innerText.includes('No screen summaries')`)
  assert.equal(await ev(`${toggle}.getAttribute('aria-pressed')`), 'true')
  await shot('after')
  await save('after', after)
  await draw(scenes[2])
  await waitFor('window.inspectHistoryState().history.length === 1')
  const continued = await state()
  assert(continued.current.summary.includes(scenes[2][2].match(/\d+/)[0]))
  assert.equal(continued.watching, true)
  assert.equal(captureRequests, 1, 'Clear must not restart capture')
  await save('continued', continued)
  console.log(`Verified two observations, one browser click, empty store, and one new observation on the same capture (Electron ${process.versions.electron}).`)
  wc.debugger.detach()
  ui.destroy(); source.destroy()
}
app.whenReady().then(run).then(() => { clearTimeout(watchdog); app.exit(0) }).catch(err => { console.error(err); app.exit(1) })
