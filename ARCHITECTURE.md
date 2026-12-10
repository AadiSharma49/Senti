# Sentinel — how it works, end to end

The desktop, its optional local VS Code extension, and the dashboard share one rule: **everything that acts on a
machine happens on that machine**, behind its own local permissions. The server
manages accounts, authenticates devices, runs cloud LLM/TTS/vision calls, and
relays signaling or queued commands.

```
   ┌────────────────────────────────┐        ┌──────────────────────────┐
   │  YOUR PC — desktop app         │        │  DASHBOARD (Vercel)      │
   │  Electron 30 + React 18        │        │  Next.js 14 + Clerk      │
   │                                │        │  Postgres (Neon)         │
   │  • Whisper STT      (on-device)│◄──────►│                          │
   │  • 15 local actions            │  HTTPS │  • accounts & sessions   │
   │  • screen vision (on-demand    │  pinned│  • device API (SHA-256)  │
   │    by default; 3s watch opt-in)│  origin│  • LLM, TTS, web, vision │
   │  • memory + habits  (local)    │        │  • WebRTC signaling      │
   │  • WebRTC remote host/viewer   │        │  • web status/screen UI  │
   │                                │        │                          │
   │  raw audio NEVER leaves ───────┼───X    │  no raw audio, ever      │
   └────────────────────────────────┘        └──────────────────────────┘
              ▲                                        ▲
              │  WebRTC: video + ordered input         │  Clerk-authed web UI
              │  peer-to-peer (or user TURN)           │  (devices, live screen,
              ▼                                        │   queued commands,
   ┌────────────────────────────────┐                  │   account security)
   │  YOUR OTHER PC                 │──────────────────┘
   └────────────────────────────────┘
```

## The desktop app

**Hearing you.** The microphone feeds a voice-activity detector whose threshold
tracks the room's noise floor — a fixed cutoff meant quiet microphones only
registered their loudest syllable, so sentences arrived as fragments. Speech
segments go to Whisper running locally in WebAssembly. Raw audio never leaves
the machine. Sentinel uses the standard OS cursor and runs as a small floating
orb HUD plus a full Control Center window.

**Deciding it was addressed.** `wakeParse` decides whether you were talking to
Sentinel: its name, a greeting, or a bare imperative ("open Chrome") all count;
background chatter doesn't. Once engaged, a multi-turn conversation stays open
until idle timeout or an explicit stop phrase ("stop", "never mind").

**Doing things.** The base `/api/device/chat` toolset includes **15 client-side
actions** (`open_app`, `close_app`, `close_current`, `show_desktop`,
`open_folder`, `open_file`, `clean_temp`, `empty_recycle_bin`, `screen_share`,
`take_screenshot`, `look_at_screen`, `lock_workstation`, `power`, `set_volume`,
and `remember`) plus **1 server-answered tool** (`ask_web`). Every client action
maps through `actionPermissions.ts`, and `actionPermissions.test.ts` parses both
`actions.ts` and `dashboard/app/api/device/chat/route.ts` so no tool can ever
drift out of sync or bypass its permission switch. Unknown actions fail shut,
and there is no arbitrary shell-execution tool.

**Without the network.** Every backend call goes through one function in the
main process (`apiRequest`), and `fetch` has no timeout of its own — so a server
that accepted a connection and then went quiet used to leave a voice turn
"working" until Node gave up five minutes later, with every later utterance
dropped. Now each call is bounded twice: `electron/apiTransport.ts` aborts it at
a per-route deadline (15 s; 25 s for chat; 30 s for screenshots and files; 4 s
for a ping), and the renderer's `api()` adds two seconds of its own in case the
bridge itself never answers. Each response carries what happened on the wire —
`reached`, `unreachable`, `timeout`, or `none` when nothing was sent — and
`services/connectivity.ts` turns that evidence into one of three states:

| State | Meaning | What is said |
| --- | --- | --- |
| `online` | Everything answers | — |
| `degraded` | The server answers; no model behind it does (`degraded: true` from the chat route, a 5xx, or a chat timeout while a ping succeeds) | *"My brain isn't responding right now…"* |
| `offline` | The server cannot be reached | *"I'm offline right now…"* / *"I can't reach my servers right now…"* |

One failed call is confirmed by a ping (`GET /api/device/ping` — no token, no
database, rate limited) before anything is shown. While offline the ping repeats
at 3 s, doubling to 30 s; any ordinary call that gets through also restores
`online` at once, and a question asked while offline takes one quick look
first. `degraded` clears on the next real answer, or after a minute so the next
question is allowed to find out. A question that has waited 8 s triggers a
reachability check, and is abandoned only if that fails too.

Offline, the turn handler in `wakeStore.ts` still runs the local fast path
(time, date, battery, volume, apps, reminders, timers) exactly as before — it
never touched the network — and `services/offlineActions.ts` recognises the
plain wordings of allowlisted actions that the model would otherwise have
chosen. It is a strict, end-anchored phrase table over `ACTION_PERMISSIONS`,
consulted only when the model is unavailable, and every match goes through
`runAction`: permission switch, confirmation prompt, action log and main's own
allowlists unchanged. "I'm offline" lines are spoken but kept out of the
conversation history and out of memory.

On the server, model and voice calls share a budget (`dashboard/lib/deadline.ts`:
12 s per call, 18 s for all model calls in one reply, voice capped to what is
left of 22 s), so an unreachable provider ends in an honest `degraded` reply
before the desktop stops waiting.

**Editor commands.** Eight additional tools target the paired VS Code workspace.
`open_editor_file(path)` uses the editor's `open_file` command; it does not replace
Windows `open_file(query)`. Electron main owns the opt-in `127.0.0.1:9876`
listener. VS Code and Sentinel prove possession of a separate random 256-bit
pairing key with role-specific HMACs over two fresh nonces before a command can
run. The key is stored using Electron safeStorage and VS Code SecretStorage.
Loopback binding alone is not authentication. Only one authenticated window is
served at a time. Requests have IDs, deadlines and bounded replies; a disconnect
is reported as a failure, not retried as a second write. `run_tests` selects a
workspace test task with local approval and returns its exit status; the model
cannot supply a terminal command. See [setup and limits](vscode-extension/README.md).

**Server-pinned token isolation.** The device pairing token is stored in
`userData/device.token` encrypted via Electron `safeStorage` (Windows DPAPI).
Renderer JavaScript can never read the token; it invokes `senti:api` in main.
`apiGuard.ts` normalizes and pins the server origin in `userData/server.json`,
rejects any renderer call whose `baseUrl` or path deviates from the configured
origin and `/api/device/*`, whitelists the HTTP verb (GET/POST/PATCH/DELETE),
and fails shut on redirects (`redirect: 'error'`) so a pinned URL can never
forward the bearer token to another host. Changing the configured server
requires a native main-process confirmation dialog the renderer cannot click,
and automatically clears any stored token when the origin changes.

**Session-enforced Content-Security-Policy.** Every Electron session enforces a
response-header CSP via `webRequest.onHeadersReceived` (`desktop/electron/csp.ts`),
not a `<meta>` tag in `index.html`. `script-src` is restricted to bundled
same-origin code (`'self' 'wasm-unsafe-eval'` for local Whisper WebAssembly,
blocking inline scripts, `blob:`/`data:` scripts, and JS `eval`/`new Function`),
and `connect-src` allows only `'self'` and the configured Sentinel API origin.

**Seeing.** Screen access is split into two explicit switches:
- `seeScreen` (**on by default**): powers one-shot `take_screenshot` and
  `look_at_screen` ONLY when you ask. Nothing runs on a timer.
- `watchScreen` (**off by default**): opt-in 3-second background screen context
  (`screenContext.ts`). When enabled alongside `seeScreen`, it samples downscaled
  stills only when the frame changes, backs off exponentially (`6s` up to `60s`)
  on errors without double-arming timers, pauses automatically while hidden or
  during remote control, and keeps a red **`Watching screen · stop`** pill on
  screen the entire time. **Screen context history** below this switch in the
  Control Center shows the last 40 summaries in memory. **Clear history** also
  forgets the current summary used for chat; watching can still add new ones.

**Knowing you.** Durable facts live in `userData/memories.json`. An aggregated
activity journal (`activity.json` — app, day, rough time-of-day, minutes) lets
Sentinel reflect every few hours without recording timestamped window titles.

**Proactive controls.** The desktop persists the master switch, local-time quiet
hours, and the most recent 25 proactive actions in `userData/proactive.json`,
independent of the renderer port. The renderer invalidates pending automatic
work when permission is withdrawn; main rechecks consent before automatic
requests, HUD display, and journal or memory writes. A new learned fact gets a
durable history entry linked to its exact memory ID before it is saved. During
quiet hours the optional screen watcher pauses too; the status heartbeat only
reads RAM and disk space. User-requested actions keep their own permissions.

## The dashboard

Accounts, device pairing, the cloud AI endpoints, and the web dashboard.

### API security posture

This is the single place that documents what every endpoint under
`dashboard/app/api/` actually enforces. Four things are checked per route:
**authentication** (Clerk session vs device token vs cron secret), **rate
limiting** appropriate to its cost/polling rate, a **body size cap** whenever a
body is accepted, and **input validation** (format/range, not just `typeof`).

Shared machinery:
- `lib/http.ts` — `readJson(req, maxBytes)` reads the stream with a byte
  counter, so a chunked request cannot bypass the cap (`Content-Length` is only
  a fast pre-check). Oversized → `413`, malformed JSON → `400`, empty → `{}`.
- `lib/validation.ts` — the pure validators (`isId`, `isSafeName`,
  `isSafeRelativePath`, `isImageDataUri`, `languageTag`, `oneOf`, `boolish`) and
  the single remote-command contract (`COMMAND_ACTIONS`, `parseCommandArgs`,
  `isValidCommand`) shared by `/api/commands` and `/api/device/peers`. Because
  it has no framework imports it is unit-tested directly.
- `lib/deviceAuth.ts` — the device gate: rejects any request carrying `Origin`
  (the desktop speaks from Electron's main process, so a browser request is by
  definition not legitimate), hashes the bearer token before lookup, and applies
  isolated per-capability budgets.
- `lib/ratelimit.ts` — in-memory, per server instance. It is a speed bump
  against a single abusive client, not a distributed quota; move to Redis when
  traffic justifies it. Every 429 carries `Retry-After`.

**Browser routes are gated by Clerk, device routes by token.**
`middleware.ts` skips Clerk for `/api/device/*` (those are token-authed), so
each route enforces its own gate. `/api/device/link` lives under that prefix but
is deliberately Clerk-authed (a dashboard click), and says so.

| Route | Auth | Rate limit | Body cap | Validation / notes |
|---|---|---|---|---|
| `POST /api/account` | Clerk session + same-origin | 5/min per user | 2 KiB | `action === "sign_out_all"` exactly; returns no secrets. |
| `DELETE /api/account` | Clerk session + same-origin | 5/min per user | 2 KiB | `confirm === "DELETE"` exactly. |
| `POST /api/commands` | Clerk session + same-origin | 10/min per user | 4 KiB | `deviceId` id-shaped; `action` in the shared 8-action set; args enum/format checked; device must belong to the user. Same-origin matters: a Clerk cookie alone must not let another site lock/power a PC. |
| `GET /api/commands` | Clerk session + same-origin | 120/min per user | — | `deviceId` id-shaped; ownership-scoped; returns last 8 only. |
| `GET /api/cron/cleanup` | `CRON_SECRET` bearer, constant-time compare; **fails closed in production** if unset | 5/min per IP | — | Deletes only ended/abandoned sessions and stale frames. |
| `POST /api/device/chat` | Device token (`chat`) | 20/min per token hash | 256 KiB | Messages: role-checked, ≤12 turns, ≤4000 chars each; `language` must be BCP-47-shaped (a non-string used to throw); `system` ≤1500; memories ≤40×300; screen-context fields capped. |
| `GET /api/device/clipboard` | Device token (`stream`) | 300/min per token | — | Account-scoped single row. |
| `POST /api/device/clipboard` | Device token (`stream`) | 300/min per token | 200 KiB | `text` must be a non-empty string, ≤100k chars. |
| `GET /api/device/commands` | Device token (`policy`) | 60/min per token | — | Pending only, ≤5, own device. |
| `PATCH /api/device/commands` | Device token (`policy`) | 60/min per token | 8 KiB | `id` id-shaped; `result` ≤300; device-scoped update; malformed stored args are discarded (and arrays rejected). |
| `POST /api/device/files` | Device token (`policy`) | 60/min per token | 8 KiB | `deviceId` id-shaped and not self; `root` in a folder whitelist; `relPath` rejects absolute paths, drive letters and `..` traversal; target must be same account. |
| `GET /api/device/files` | Device token (`policy`) | 60/min per token | — | `id` id-shaped; answer scoped to the caller's account; delivered payloads deleted. |
| `PATCH /api/device/files` | Device token (`stream`) | 300/min per token | 20 MB + 64 KiB | `id` id-shaped; `payload` ≤20M chars; device-scoped, pending-only update. |
| `GET /api/device/greeting` | Device token (`greeting`) | 20/min per token | — | GET only (no body); `lang` must be BCP-47-shaped. Paid LLM + TTS. |
| `GET /api/device/link` | Clerk session + same-origin | 30/min per IP **and** per user | — | Lists own devices; never returns tokens. |
| `POST /api/device/link` | Clerk session + same-origin | 10/min per IP **and** per user | — | Issues a pairing token once; only its hash is stored. |
| `DELETE /api/device/link` | Clerk session + same-origin | 10/min per IP **and** per user | 2 KiB | `id` id-shaped; ownership-scoped delete. |
| `GET /api/device/peers` | Device token (`policy`) | 60/min per token | — | Same-account devices only; `self` marked. |
| `POST /api/device/peers` | Device token (`policy`) | 60/min per token | 4 KiB | `deviceId` id-shaped and not self; `action` in the shared set; same argument contract as `/api/commands`; target same account. |
| `GET /api/device/peers/screen` | Device token (`frameRead`) | 300/min per token | — | **No change needed** — see below. |
| `GET /api/device/policy` | Device token (`policy`) | 60/min per token | — | Heartbeat; own device only. |
| `POST /api/device/policy` | Device token (`policy`) | 60/min per token | 4 KiB | `status` ∈ `online|offline`; `name` ≤120, `os` ≤40, `hardwareId` ≤200 then hashed; cross-account hardware conflicts rejected. |
| `POST /api/device/remote/input` | Device token (`remoteInput`) | 300/min per token | 512 KiB | Active, PIN-verified session required; viewer-only; ≤64 events, each a plain object ≤2000 chars; ids validated. |
| `GET /api/device/remote/input` | Device token (`remoteInput`) | 300/min per token | — | Target-only active session; stale sessions end; events deleted on delivery, never logged. |
| `GET /api/device/remote/pin` | Device token (`remotePinRead`) + origin reject + per-IP | 20/min IP **and** per token | — | Returns only whether a PIN exists, never the PIN. |
| `POST /api/device/remote/pin` | Device token (`remotePin`) + origin reject + per-IP | 5/min IP **and** per token | 2 KiB | PIN 4–12 characters, control characters rejected; stored as salted scrypt. |
| `DELETE /api/device/remote/pin` | Device token (`remotePin`) + origin reject + per-IP | 5/min IP **and** per token | — | Clears the PIN and ends pending/active sessions for that device. |
| `POST /api/device/remote/session` | Device token (`remoteAuth` / `remoteSession`) + origin reject + per-IP | 10/min IP for start/verify; 10/min `remoteAuth`, 90/min `remoteSession` per token | 4 KiB | `action` ∈ start/verify/heartbeat/end; ids id-shaped; target not self; DB-backed 5-attempt / 10-minute lockout per target. |
| `GET /api/device/remote/session` | Device token (`remoteSession`) | 90/min per token | — | Target-only; stale sessions read as none. |
| `POST /api/device/remote/signal` | Device token (`rtcSignal`) | 240/min per token | 32 KiB | `id` id-shaped; `kind` ∈ offer/answer/ice; payload ≤20k; caller must be an endpoint of an active session. |
| `GET /api/device/remote/signal` | Device token (`rtcSignal`) | 240/min per token | — | Endpoint-scoped; only the other side's messages; consumed rows deleted. |
| `POST /api/device/screen` | Device token (`frameWrite`) | 300/min per token | ≈489 KiB (frame + 1 KiB envelope) | `data` must be a raster `data:image/(jpeg|png|webp);base64,…` URI ≤500k chars (SVG is rejected). Anything larger is a `413` with `code: "frame_too_large"` and the limits as numbers (`maxFrameChars`, `maxBodyBytes`), whether the streamed body cap or the frame check caught it. |
| `DELETE /api/device/screen` | Device token (`frameWrite`) | 300/min per token | — | Marks the feed cold; own device only. |
| `POST /api/device/status` | Device token (`policy`) | 60/min per token | 4 KiB | `activity` ≤200, `vitals` ≤400, `status` ∈ `online|working|idle|offline`. |
| `POST /api/device/vision` | Device token (`vision`) | 15/min per token, 6/min interactive, 120/hour per device | 5 MB | `image` must be a raster data URI ≤4M chars; `question` ≤400; `language` ≤20; paid vision + TTS. |
| `GET /api/devices/live` | Clerk session + same-origin | 60/min per user | — | Own devices only; polled every 4s (≈15/min). |
| `GET /api/screen` | Clerk session + same-origin | 600/min per user | — | `deviceId` id-shaped and owned; polled ≈50/min per device. |

#### Why `GET /api/device/peers/screen` needed no changes

It already met the bar and nothing about it is a real gap:
- **Auth:** device token via `authenticateDevice(req, 'frameRead')`, which
  rejects any request carrying `Origin` and looks the token up by SHA-256.
- **Rate limit:** the dedicated `frameRead` bucket (300/min per token hash),
  separate from streaming/commands so a screen watcher cannot starve control.
- **Body:** GET only, so there is no body and no payload-size surface.
- **Validation:** the single input is `?deviceId=`, used only inside a
  parameterised `findFirst({ where: { id, userId } })`. An unknown or malformed
  value simply fails the ownership predicate and returns `404`; it never
  reaches a path, command, or unparameterised query. Adding an id-shape regex
  would change that `404` into a `400` without changing what is reachable, so
  it would be churn rather than hardening.

#### Screen frame size: one limit, enforced on both ends

`POST /api/device/screen` stores a base64 JPEG in the single `ScreenFrame` row
per device, rewritten up to five times a second. The frame's data URI may be at
most **500,000 characters** (≈366 KiB of JPEG); the request body may be 1 KiB
more for the JSON envelope. `readJson` enforces that while the body streams in,
so an oversized upload is refused from `Content-Length` before any of it is
read, or cut off mid-stream when it is chunked.

The number comes from measuring what the PC actually sends
(`canvas.toDataURL('image/jpeg', 0.5)` at ≤1280px wide, same Chromium encoder):

| Screen | Dense code editor | Web page |
|---|---|---|
| 16:9 | 343k chars | 178k |
| 16:10 | 377k | 217k |
| 21:9 | 255k | 108k |
| 9:16 portrait | 1,080k | 811k |

Every landscape screen fits at full quality. A portrait monitor does not, and
raising the cap to cover it would more than double what one device can write
per second, so the PC fits the frame instead. `desktop/src/services/screenShare.ts`:

- never uploads a frame it knows is over the limit. It falls back through
  1280px q0.5 → 1280px q0.35 → 960px q0.35 → 640px q0.3 until one fits
  (portrait lands on 960px, ≈442k), and tries the sharper encode again after 30
  accepted frames;
- on a `413`, adopts the `maxFrameChars` the server states (or, for a bare
  `413` from a proxy, rules out the size it just sent) and sends a smaller
  frame on the next tick. That is not counted as a failed upload;
- reports what is happening through `onScreenUploadIssue`: `reduced` (still
  streaming, less sharp), `blocked` (nothing fits, so nothing is sent), or
  `stopped` (a manual share ended after 8 consecutive failures, with the
  reason). `ScreenShareIndicator` and the Settings share button show it. A
  remote-control session keeps its capture when the JPEG fallback is blocked,
  because WebRTC is carrying the picture.

Run `npm run test:rate-limits` in `dashboard` against a fresh local dashboard
started with `npm run dev -- -H 127.0.0.1` and no Clerk or database credentials.
Use the same `PORT` in both terminals if not using the default (`3000`). The
smoke test checks that link write #11, PIN write #6, and per-device vision #16
return HTTP `429` with `Retry-After`, and that reads / other devices remain
independent.

`npm run test:commands-rate-limit` drives the real `/api/commands` handler with
stubbed Clerk/Prisma but the real `ratelimit.ts`, proving request #11 is a `429`
while a second user and `GET` remain unaffected.

## Remote control

A session requires a one-time emailed code (when Resend is configured) or a
static remote PIN set on the target PC. Until verified, input is rejected.
Every target has a shared database-backed failure budget across all sessions
and viewers. The fifth wrong PIN or code locks that target for ten minutes;
restarting a session doesn't clear the budget. Successful verification or ten
minutes without a failed attempt clears it. PINs and email codes are stored as
individually salted scrypt hashes. Apply the remote-auth migration as part of
cutting over to the new dashboard; don't leave old versions serving remote
sessions. Pending challenges must be restarted and legacy PINs must be set
again in the target PC's Control Center.

Once verified, single-owner generation-tagged WebRTC signaling (`webrtc.ts`)
connects the two PCs peer-to-peer (or via user-configured TURN), buffering early
ICE candidates until remote description settles. Video and audio ride media
tracks (with HTTP JPEG fallback only while RTC is disconnected), and mouse/key
events ride an ordered reliable data channel (falling back to sequenced HTTP
delivery).

Injected input runs through a single long-lived PowerShell Win32 injector in
Electron main (`remoteKeyboard.ts` + `drainInjector.ts`), tracking held virtual
keys and releasing every held key automatically when a session ends or times out
so keys can never stick on the host. Input rows queued in Postgres are deleted
immediately upon delivery.

## What crosses the boundary

**Never leaves your PC:** raw microphone audio, your full `memories.json` file,
your `activity.json` habits journal, and the raw device token after pairing.

**Leaves by design:** transcribed text once you engage Sentinel, top relevant
memory snippets for prompt context, device status/vitals, one screenshot when
you invoke `look_at_screen` (or downscaled stills every ~3s only if you opt into
`watchScreen`), and screen video/stills while sharing or under verified remote
control. Images are never persisted beyond the single live `ScreenFrame` slot
used during active screen sharing.

## Safety-critical code, and why it's tested

| Suite | What it guards |
| --- | --- |
| `wakeParse.test.ts` | Wake/dismiss detection across greetings, names, imperatives, and noise |
| `actionPermissions.test.ts` | Permission gating + 1-to-1 sync between `actions.ts` and server `TOOLS` |
| `apiGuard.test.ts` | Main-process server-origin pinning, traversal blocking, and token clear on server change |
| `pathSafety.test.ts` | Directory containment and symlink/UNC/traversal rejection for remote file browsing |
| `screenContext.test.ts` | Default-off background vision, single-timer invariant, exponential backoff, and `{ context }` parsing |
| `webrtc.test.ts`, `remoteHost.test.ts`, `remoteFrames.test.ts`, `remoteHeartbeat.test.ts`, `remoteVideoStats.test.ts` | Generation-isolated WebRTC signaling, early ICE buffering, frame pacing, and session liveness |
| `screenFrameLimit.test.ts` | Screen frames are shrunk to the server's size limit before upload, a `413` is adopted and retried smaller, and a blocked or stopped share is reported instead of failing silently |
| `inputDelivery.test.ts`, `remoteKeyboard.test.ts` | Sequenced input ordering, coalescing, and stuck-key release |
| `vadThreshold.test.ts`, `audioNormalize.test.ts` | Adaptive noise-floor speech cutoff and quiet-mic gain normalization |
| `memoryRecall.test.ts`, `stuckSignal.test.ts` | Lexical memory ranking and dwell/revisit stuck detection |
| `apiTransport.test.ts`, `api.test.ts` | Against real sockets: a server that accepts and never answers, a body that stalls half way, and a dead port all resolve by the deadline with a plain outcome — through `fetchWithDeadline`, the `senti:api` handler, and the renderer bridge |
| `connectivity.test.ts`, `offlineMode.test.ts` | One failure is confirmed before "offline" is shown; probing backs off and recovers with no restart; local commands, reminders, timers and allowlisted actions work with the network down; a silent connection is answered, never waited on; "I'm offline" stays out of history |
| `offlineActions.test.ts`, `connectivityIndicator.test.tsx`, `chatRouteDegraded.test.ts` | The offline phrase table accepts plain commands and refuses look-alikes and anything outside the allowlist; the indicator differs by shape and word in all three states; the chat route flags a reply no model produced |
| `security.integration.test.mjs` | Consolidated end-to-end security suite: Electron & dashboard CSP headers, Electron navigation guards, 429 rate limits (`device/link`, `remote/pin`, `vision`, `commands`), PIN lockout surviving session restart, `DevicesManager` / `AccountDangerZone` UI confirmations wired to real API routes, and the `/api/device/screen` frame size cap with the real desktop `screenShare.ts` upload path fitting frames to it |

```bash
cd dashboard && npm run test:security  # Consolidated cross-stack security integration suite
cd dashboard && npm test               # Dashboard unit tests (account, ratelimit, remoteAuth, validation)
cd desktop && npm test                 # Vitest, including live socket authentication tests
cd vscode-extension && npm run test:host  # Real VS Code extension host, isolated profile + workspace
cd desktop && npm run test:loopback    # Two-peer headless Edge WebRTC loopback
```
