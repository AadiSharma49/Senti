import { askSenti, type ChatTurn } from './assistantService'
import { getSystemSnapshot, describeSystem } from './systemInfo'
import { say, deviceLang } from './greetingService'
import { useWakeStore, type WakeStore } from '../state/wakeStore'
import { useSettingsStore } from '../state/settingsStore'
import { reflect } from './reflection'
import { noteVisit, noteDwell, looksStuck, type Attention } from './stuckSignal'

/**
 * Senti speaking first.
 *
 * Everything so far has been you talking and Senti answering. This is the
 * other half: it notices what you're doing — the game you launched, the video
 * you're watching, the file you've had open for three hours — and occasionally
 * says something unprompted, the way a friend in the room would.
 *
 * The entire design problem here is NOT being annoying. An assistant that
 * pipes up every few minutes gets muted on day one, so restraint is built in
 * at four levels:
 *
 *   - a long cooldown between anything it says unprompted,
 *   - it only speaks when something actually CHANGED, or you've been at one
 *     thing long enough to be worth a word,
 *   - never while you're mid-conversation with it, and
 *   - never twice about the same thing.
 *
 * What it knows is the foreground window's TITLE — which is how it can say
 * "still on that video?" without reading your screen. Screen content is never
 * captured or sent; the title is what Windows already shows in the taskbar.
 */
const CHECK_MS = 30_000
/** Never speak unprompted more often than this. */
const COOLDOWN_MS = 12 * 60_000
/** How long on one thing before it's worth remarking on. */
const DWELL_MS = 25 * 60_000
/** Nothing at all for this long after startup — let the user settle in. */
const WARMUP_MS = 3 * 60_000


interface Focus {
  title: string
  process: string
  since: number
}

// Each tick guards its speech start, follow-up, and delayed HUD hide.
interface Tick { speech?: string; hudShown?: boolean }
let active: Tick | null = null
let timer: number | null = null
let unsubscribeWake: (() => void) | undefined
let startedAt = 0
let lastSpokeAt = 0
let current: Focus | null = null
/** Things already remarked on, so it never repeats itself. */
const mentioned = new Set<string>()
/** Per-window attention, for spotting the shape of being stuck. */
const attention = new Map<string, Attention>()

/** Windows that are noise, not activity. */
function isBoring(f: { title: string; process: string }): boolean {
  const p = f.process.toLowerCase()
  const t = f.title.trim().toLowerCase()
  if (!t) return true
  if (p === 'senti' || p === 'electron') return true // talking about itself
  return ['explorer', 'shellexperiencehost', 'searchhost', 'applicationframehost', 'textinputhost'].includes(p)
}

/** A stable key for "the same thing", so we don't repeat ourselves. */
function keyOf(f: Focus): string {
  return `${f.process}::${f.title}`.toLowerCase()
}


function ownsWake(owner: Tick, wake: WakeStore): boolean {
  return !wake.hidden && !wake.talking && (owner.speech !== undefined
    ? wake.state === 'speaking' && wake.detail === owner.speech
    : wake.state === 'listening' || wake.state === 'off')
}

function mayContinue(owner: Tick): boolean {
  return active === owner && useSettingsStore.getState().permissions.proactive && ownsWake(owner, useWakeStore.getState())
}

function rest(wake: WakeStore): void {
  useWakeStore.setState({ state: wake.enabled && wake.micNotice?.kind !== 'paused' ? 'listening' : 'off', detail: '' })
}

function release(owner: Tick): void {
  if (active !== owner) return
  // Invalidate the continuation, not global audio: another speaker may already own it.
  active = null
  const wake = useWakeStore.getState()
  if (!ownsWake(owner, wake)) return
  if (owner.hudShown) void window.senti?.hudHide?.()
  if (owner.speech !== undefined) rest(wake)
}

async function tick(): Promise<void> {
  if (timer === null || active) return
  const owner: Tick = {}
  active = owner
  try {
    const now = Date.now()
    if (now - startedAt < WARMUP_MS || !mayContinue(owner)) return

    // Reflect on the journal now and then — this is Senti forming its own
    // sense of you rather than waiting to be told things.
    void reflect().catch(() => {})

    const win = await window.senti?.activeWindow?.()
    if (!mayContinue(owner) || !win || isBoring(win)) return

    // Every tick you stay put is time spent on that app; fold it in.
    if (current && current.title === win.title && current.process === win.process) {
      void window.senti?.activityRecord?.(win.process, win.title, CHECK_MS / 60_000)
    }

    // Track how long this window has held focus, and how often you return to
    // it — coming back repeatedly is what distinguishes "stuck on this" from
    // "working through this".
    if (!current || current.title !== win.title || current.process !== win.process) {
      current = { title: win.title, process: win.process, since: now }
      noteVisit(attention, keyOf(current), now)
    } else {
      noteDwell(attention, keyOf(current), CHECK_MS, now)
    }

    if (now - lastSpokeAt < COOLDOWN_MS) return

    const key = keyOf(current)
    if (mentioned.has(key)) return

    const dwell = now - current.since
    const stuck = looksStuck(attention, key, dwell, now)
    // Either you just switched to something interesting, you've been on one
    // thing a long while, or you look stuck. Anything in between isn't worth
    // interrupting for.
    const worthIt = stuck || dwell < CHECK_MS * 2 || dwell > DWELL_MS
    if (!worthIt) return

    mentioned.add(key)
    if (mentioned.size > 200) mentioned.clear()
    lastSpokeAt = now
    await speakAbout(owner, current, dwell, stuck)
  } catch {
    // Never let an unprompted remark break anything.
  } finally {
    release(owner)
  }
}

async function speakAbout(owner: Tick, focus: Focus, dwellMs: number, stuck: boolean): Promise<void> {
  const lang = deviceLang()
  const snap = await getSystemSnapshot()
  if (!mayContinue(owner)) return
  const minutes = Math.round(dwellMs / 60_000)

  // When it looks like you're stuck, offer something concrete. Phrased as a
  // question because the evidence is circumstantial — a long stretch on one
  // window is a decent guess, never a fact, and an assistant that ANNOUNCES
  // you're stuck when you're just concentrating is worse than a quiet one.
  const prompt = stuck
    ? `[This is you speaking FIRST — the user didn't ask you anything. They've been on ` +
      `"${focus.title}" (${focus.process}) for a long stretch, or keep coming back to it. They might ` +
      `be stuck. Say ONE short line offering to help with THAT specific thing — you can search the ` +
      `web for a guide, a walkthrough, or an answer if they want. Ask; don't assume they're stuck, ` +
      `and don't be smug about it. One sentence, like a friend leaning over.]`
    : `[This is you speaking FIRST — the user didn't ask you anything. They're currently in ` +
      `"${focus.title}" (${focus.process})${minutes >= 5 ? `, for about ${minutes} minutes` : ', just switched to it'}. ` +
      `Say ONE short, natural line to them about it — a comment, a bit of banter, or a genuinely useful ` +
      `nudge if something's worth flagging. Talk like a friend in the room. Keep it to one sentence, ` +
      `and don't ask what they need — just say the thing.]`

  const turns: ChatTurn[] = [{ role: 'user', content: prompt }]
  const reply = await askSenti(turns, lang, snap ? describeSystem(snap) : null)
  // Unprompted means unprompted: never let it trigger an action.
  const text = reply.text?.trim()
  if (!text || !mayContinue(owner)) return

  owner.speech = text
  useWakeStore.setState({ state: 'speaking', detail: text })
  if (!mayContinue(owner)) return
  owner.hudShown = true
  try {
    void window.senti?.hudShow?.()
  } catch {
    // no bridge outside Electron
  }
  if (!mayContinue(owner)) return
  await say({ text, audio: reply.audio }, lang)
  if (!mayContinue(owner)) return
  owner.speech = undefined

  // Having just ASKED you something, Senti has to be ready for the answer.
  // Making you say "hey Senti" first to reply to its own question is exactly
  // the kind of seam that makes an assistant feel like software.
  if (stuck) {
    useWakeStore.getState().engage()
    if (active !== owner) return // the conversation took over the HUD
  }

  rest(useWakeStore.getState())
  await new Promise(resolve => window.setTimeout(resolve, 1200))
}

export function startProactive(): void {
  if (timer !== null || !useSettingsStore.getState().permissions.proactive) return
  // A dismiss/restore (or a whole conversation) can happen within one await.
  // Revoke ownership at the transition, even if wake looks idle again later.
  unsubscribeWake = useWakeStore.subscribe(wake => {
    if (active && !ownsWake(active, wake)) release(active)
  })
  startedAt = Date.now()
  lastSpokeAt = 0
  current = null
  mentioned.clear()
  attention.clear()
  timer = window.setInterval(() => void tick(), CHECK_MS)
}

export function stopProactive(): void {
  unsubscribeWake?.()
  unsubscribeWake = undefined
  if (active) release(active)
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  current = null
  attention.clear()
}
