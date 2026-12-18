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

**Doing things.** The base `/api/device/chat` toolset includes client-side
actions (`open_app`, `focus_window`, `close_app`, `close_current`, `show_desktop`,
`open_folder`, `open_file`, `reveal_in_explorer`, `clean_temp`, `empty_recycle_bin`, `screen_share`,
`take_screenshot`, `look_at_screen`, `lock_workstation`, `power`, `set_volume`,
`remember`, `set_reminder`, `recent_changes`, and `daily_briefing`) plus **1 server-answered tool** (`ask_web`). Every client action
maps through `actionPermissions.ts`, and `actionPermissions.test.ts` parses both
`actions.ts` and `dashboard/app/api/device/chat/route.ts` so no tool can ever
drift out of sync or bypass its permission switch. Unknown actions fail shut,
and there is no arbitrary shell-execution tool.

**First run.** `services/onboarding.ts` holds the walkthrough's pure logic — step
order, the persisted progress record (`senti:onboarding`), and `micProbeAllowed` —
while `state/onboardingStore.ts` records explicit per-step consent and persists
every move, so closing Sentinel mid-flow resumes on the same step.
`components/onboarding/SetupWizard.tsx` renders the steps (account, permissions,
optional features, voice and language, microphone, quiet hours and focus mode,
review) and reuses what already exists rather than adding flags: `PermissionList`
for permissions, `togglePermission` for screen awareness and clipboard sync,
`dailyBriefing` for the briefing, `setLang` for the reply language, `MicPicker`
for the mic probe, and `setQuietHours` for quiet hours. Skipping a step grants
nothing: skipping permissions never writes the `permissionsReviewed` marker, and
the microphone is only opened after an explicit consent inside its own step —
enforced by `micProbeAllowed` and again inside `MicPicker`, which stays closed
even if the Control Center is opened mid-flow. Finishing without that consent
leaves voice listening off. `restart()` (**Redo onboarding** in the Control
Center) clears the stored consent and resets `setupCompleted`, which suspends
listening, proactive assistance, clipboard sync and screen watching until each
step is consented to again.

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

**Editor-aware answers.** A question that points at the code in front of the user
(*"what does this do?"*, *"review this"*) is not a model tool: `wakeStore` asks
`services/editorContext.ts`, which reads `get_editor_context` over the same
paired bridge for that one request — the selection, or the whole open file when
nothing is selected. `shared/editorContextTypes.ts` holds the cap
(`EDITOR_CODE_MAX_CHARS = 6000`) and is applied on both sides: over-cap `code` is
**dropped, never sliced**, and replaced by the extension's declaration-only
`outline` (`vscode-extension/outline.cjs`), so a body is never cut mid-function.
A payload with neither usable code nor usable structure is refused, and each way
of having nothing to read (no bridge, not connected, extension too old, nothing
open, empty, too large, unreadable) gets its own plain sentence instead of a
generic answer. The read is authorized as the service-owned `use_editor_context`
action (`codeBridge` permission, remote-blocked, audit-logged without the path or
any code), an ambiguous *"this"* always confirms first, and the editor — not the
clipboard — owns a bare *"this"*, so one question never reads two private
surfaces. The code travels as a private `editor` field on `/api/device/chat`,
which re-validates it, adds it to the system prompt, and counts it as
`privateContext` so no cloud voice is generated for the reply.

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

### Desktop consent and audit

Delegated voice, model, offline, and remote requests use the action allowlist
and `desktop/src/services/actionConsent.ts`. A disabled permission blocks the
request. A `null` permission key means no separate switch; the **Ask before
running desktop actions** setting still applies. A prompt approves only its
own request ID. Revoking its permission invalidates that request even if the
switch is turned back on. Remote commands have a narrower allowlist, and
starting a manual share remotely requires approval on the target PC regardless
of the optional confirmation setting. Main drains Sentinel’s remote input
injector before enabling **Allow**. During remote control the Control Center
cannot grant a permission, switch confirmations off, or start a manual share.
A deliberate local **Stop** does not ask for another confirmation. The tray’s
**Stop screen capture and remote control** is available even when the HUD is
click-through.

`useActionLogStore` retains the latest 25 desktop attempts on the local app
origin. A voice-turn stop or a remote unlink invalidates pending dispatch;
receipts retry acknowledgements without rerunning a command in the same
renderer and pairing. Receipts do not survive a process restart. Entries carry
an ID, timestamp, action, source (`voice`, `remote`, `local`,
`macro`, or `quick`), status (`executed`, `rejected`, or `failed`), outcome, and a reason
where applicable. It is a recent activity view, not a complete native or
background event ledger. Clipboard previews share the ID, timestamp, and
status of the corresponding read audit but hold the request and short preview
only in memory. They indicate preparation, not delivery. Editor and document
previews follow the same rule, linked to their read's audit row. The durable
audit does not persist clipboard text, file contents, reminder text, memory
facts, or vision payloads. Proactive activity and screen summaries retain their separate
purposes and retention rules. The Control Center's **Privacy log** is a merged,
chronological view of those existing records and keeps nothing of its own;
there is no macro execution log.

**Remote files** have an independent, default-off `remoteFiles` permission.
Opening files locally (`files`) does not authorize sending a listing or file to
another device. The target honors per-action confirmation, discards in-flight
results after revocation, and resolves paths inside supported canonical roots
without following links to collect entry metadata. Work queued before the
current grant is ineligible. A request and its result expire after 45 seconds;
only the requester device can retrieve the result, once. An already dispatched
upload cannot be recalled. The Prisma migration drops legacy requests that
cannot be associated with a requester. Update the dashboard and desktop apps
together; legacy file hosts fail closed.

**Seeing.** One-shot and background screen access are separate from live sharing:
- `seeScreen` (**on by default**): powers one-shot `take_screenshot` and
  `look_at_screen` only on request. Screenshots are saved locally; vision
  sends one frame to the server for analysis. Revocation during a pending
  vision capture prevents upload.
- `watchScreen` (**off by default**): opt-in 3-second background screen context
  (`screenContext.ts`). When enabled alongside `seeScreen`, it samples downscaled
  stills only when the frame changes, backs off exponentially (`6s` up to `60s`)
  on errors without double-arming timers, pauses automatically while hidden or
  during remote control, and keeps a red **`Watching screen · stop`** pill on
  screen the entire time. **Screen context history** below this switch in the
  Control Center shows the last 40 summaries in memory. **Clear history** also
  forgets the current summary used for chat; watching can still add new ones.

**Explaining or reviewing the code in front of you** (`services/editorContext.ts`).
"Explain this", "review this function", "what does this code do" and the like,
asked while a **code editor is focused**, read that editor for the answer and
for nothing else:
- **Which editor** comes from the same foreground-window probe the rest of
  Sentinel uses (`window.senti.activeWindow` — title bar and process name
  only). `detectEditorWindow` in `shared/editorTypes.ts` is the one rule for
  what counts: browsers are never editors, however a tab is titled.
- **The text** comes from the paired VS Code extension when the `codeBridge`
  permission is on and it answers (`get_editor_context`): the exact selection
  if there is one, otherwise the whole file when it fits or the part from the
  first visible line. Otherwise — only with `seeScreen` — one on-demand frame
  is transcribed by the vision model, and that text is marked everywhere as a
  screenshot transcription that may contain errors.
- **Capped twice.** The extension bounds its reply, the desktop keeps at most
  6,000 characters (`EDITOR_MAX_CHARS`), and `toEditorContext` applies every
  cap again on the server before the prompt is built. A cut is announced in
  the prompt so the model cannot invent the rest of a file.
- **Two modes.** `editorIntent` decides `explain` or `review` from the request;
  `editorPromptBlock` gives each its own instructions (a review is scoped to
  the shown code and told it is not a repository audit) and the chat route
  gives the answer more room than a one-liner.
- **No guesswork.** A request that named code with no editor focused is
  answered "I don't see a code editor focused right now"; no permission, no
  file open, an empty file and an unreadable screen each get their own plain
  answer and send nothing. A bare "this" with no editor focused carries on to
  the rest of the turn (the clipboard route, then the model).
- **Same trail as clipboard reads.** Reading goes through the shared consent
  gate (`read_editor_context` → `codeBridge`, or `look_at_screen` for the
  screenshot), every attempt adds a durable audit entry naming the editor,
  file and line range with counts but never the code, and an in-memory
  preview appears under **Editor code used for answers** in the Control
  Center and in the **Privacy log**.

**Reading a document to answer a question** (`services/documentContext.ts`,
`electron/documentReader.ts`, `electron/documentText.ts`). "Summarize
report.pdf", "what does my lease say", or a file dropped onto / picked in the
Control Center's **Read a document** panel:
- **One gate, one read.** Every path — the voice matcher, the `read_document`
  model tool, the drop zone, the file picker — funnels into
  `readDocumentForTurn`, which calls the shared consent gate with
  `requireConfirmation: true`: each file is approved each time, regardless of
  `confirmActions`. The `readDocuments` permission (on by default) can disable
  the capability; remote dispatch is refused before any prompt. A refusal is
  audited once by the gate and the in-memory history entry links to that same
  log row.
- **Containment is reused, not reimplemented.** Main resolves the target with
  the same `resolveRevealTarget` / `verifyRealPathInside` rules as
  `reveal_in_explorer`, inside the six shared roots. A dropped absolute path is
  accepted only after proving it sits inside a shared root, then re-entering
  the relative check. The renderer never sees bytes or full paths.
- **Parsed on the PC, no new dependencies.** `documentText.ts` extracts PDF
  text with `node:zlib` (stream dictionaries, FlateDecode, show-text operators;
  `/Encrypt` → `encrypted`, no text layer → `no-text`, no OCR) and DOCX via a
  real ZIP central-directory read of WordprocessingML `w:t` runs. Text,
  Markdown and source files are read as text with a binary sniff.
- **Capped twice, chunked on lines.** Files over `DOCUMENT_MAX_BYTES` (20 MB)
  are refused as `too-large`. Extracted text is split by `chunkDocumentText`
  on line boundaries; one part of at most `DOCUMENT_MAX_CHARS` (8000) travels
  as a private `document` field on `/api/device/chat`, and `toDocumentContext`
  re-applies the cap server-side. `documentPromptBlock` states "part N of M"
  and tells the model never to assume the rest; "keep reading" / "next part"
  continues the last chunked file, with fresh approval.
- **Honest failures.** Thirteen stable error codes (`not-found`, `corrupt`,
  `encrypted`, `no-text`, `too-large`, …) each map to one plain sentence in
  `DOCUMENT_ERROR_REPLY`; nothing unreadable ever reaches the model.
- **Same trail as clipboard and editor reads.** The durable action log keeps
  the file name, counts and outcome — never contents; a capped single-line
  preview lives in memory under **Documents read for answers**, appears in the
  **Privacy log**, and answers that can quote the file are `localOnly` (no
  cloud TTS), on the chat route's `privateContext` path too.

**Knowing you.** Durable facts live in `userData/memories.json`. An aggregated
activity journal (`activity.json` — app, day, rough time-of-day, minutes) lets
Sentinel reflect every few hours without recording timestamped window titles.
`services/recentChanges.ts` answers *"what have you learned about me lately"*
and *"what did we set up this week"* (on the local fast path or through the
`recent_changes` tool) as a read-only query over `memoryList`, `macroList` and
`reminderList` scoped to `today`, `yesterday`, or a rolling 7-day `week`
(passing the `macroList` result for `macros`). Empty
categories are omitted without fabrication, replies stay short unless
`fullList` is requested, and results are treated as `localOnly` and redacted in
`useActionLogStore`.

**Daily briefing.** `services/dailyBriefing.ts` builds a bounded spoken and
text/toast summary on device for both the opt-in morning schedule in
`services/proactive.ts` and on-demand requests (*"give me my briefing"* via the
`wakeParse.ts` + `localCommands.ts` fast path or the `daily_briefing` action).
It pulls together pending reminders due today, a one-line recap of yesterday's
additions via `summarizeYesterdayRecentChanges` in `services/recentChanges.ts`
(reusing a single `reminderList` read via `readRecentChangesStores`),
quiet-hours and Focus Mode state for the day ahead, plus low disk space,
pending updates, and permitted screen context. Scheduled briefings skip
silently when nothing needs attention and respect proactive consent, quiet
hours, and Focus Mode; on-demand briefings answer explicitly even while
proactive assistance is paused or offline, and all briefing replies use
`localOnly` speech and redacted audit entries.

**Macros.** A macro is an ordered list of desktop steps — `open_app`,
`type_text`, `run_command` (any action on the shared `COMMAND_ACTIONS`
allowlist, re-validated with `validateCommand` before dispatch), `wait`,
`take_screenshot` — kept per Windows user in `userData/macros.json` by
`electron/macros.ts` (`MacroStore`: whole-macro validation on save, atomic
temp-file write, `approvedStepsHash`, `runCount`, `lastRun`). The file is
main-owned like memories and reminders because typed text may be a password;
it is never uploaded and never included in a backup. (Their definitions can
travel in a settings file — see *Settings export and import* — where the text
of a `type_text` step is a secret that is left out unless it is asked for.)
`shared/macroTypes.ts`
holds the shape, bounds (≤ 40 steps, ≤ 500 characters per `type_text`, waits
100 ms – 60 s) and `macroStepsHash`, a digest of the canonical step list that
approval is bound to.

Execution is renderer-side in `services/macros.ts` (`createMacroRunner`) and
mirrored by `state/macroStore.ts`, which owns the single in-flight run. The
runner has no way to act on the PC of its own: every step except `wait` is
dispatched through `runAction` under the `macro` action source, so each step
passes its own permission switch, its own `confirmActions` prompt and writes
its own action-log entry. `type_text` is a service-owned action
(`SERVICE_ACTION_PERMISSIONS`, permission `typeText`, off by default) that
calls `senti:type-text`; main refuses it while Sentinel's own window has the
focus (the renderer retries for ~5 s while the user clicks the target window),
while a confirmation holds the input lease, or while the injector is draining,
and otherwise writes one `'T'` line to the existing PowerShell injector — the
same path remote control uses. Cancellation is checked before that write, so a
stopped run never leaves half-typed text; nothing is ever backspaced. What was
typed never reaches the action log or a prompt (only its length).

The run as a whole is gated by `authorizeAction({ action: 'run_macro',
requireConfirmation })`: the prompt is required when `approvedStepsHash` does
not match the current steps (first run, or any later edit/reorder) or when a
step is in `SENSITIVE_ACTIONS` (`actionPermissions.ts`: closing apps, deleting,
power, screen sharing, typing — cross-checked in tests against the
off-by-default permissions). Approval is recorded through `senti:macro-approve`
immediately, and only for that exact hash. The trigger is the `run_macro`
local command (`"run my <name>"`, matched only against stored macro names) and
the **Run** button in `MacrosSection`; `wakeStore.onUtterance`, which otherwise
drops speech during a turn, transcribes an utterance during a running macro
only to hear a whole-utterance stop phrase and abort the macro's controller,
so the turn still ends by saying which step it stopped at. A step that is not
`executed` ends the run with a line naming the step number and description;
the result (`completed | cancelled | failed | denied`, step index) is written
back through `senti:macro-record-run`.

### Quick commands

The palette (`QuickCommandPalette.tsx`) offers a short list of things Sentinel
can do at once, with no model involved. It is opened by a global hotkey
(`Ctrl+Shift+.`, `QUICK_COMMAND_SHORTCUT` in `main.ts`), by **Quick commands**
in the tray menu, or by saying "quick command" — one of the anchored local
phrases in `localCommands.ts`. Opening it runs nothing.

`services/quickCommands.ts` holds the catalog and the rules. An entry is one of
two kinds:

| Kind | What it is | How it runs |
|---|---|---|
| `action` | A desktop action that already exists | `runActionWithStatus(…, 'quick')`, the same dispatch a voice request uses |
| `switch` | A Sentinel-side setting (microphone mute, focus mode, opening the Control Center) | Changes that setting and nothing else |

The catalog can only name actions the sandboxed layer already allows.
`isQuickCommandAction` is checked at run time, and a test cross-checks every
entry against it: the action must be in `ACTION_PERMISSIONS`, must not be
service-owned, and — if it is on the remote-command allowlist — its arguments
must pass `validateCommand`. There is deliberately no power action.

**The palette cannot loosen a gate.** An action meets the permission switch
first, exactly as by voice. `ActionHooks.requireConfirmation` lets a caller ask
for a prompt on top of the user's setting, never instead of it: the palette
passes it for every entry in `SENSITIVE_ACTIONS`, so *Close the active window*,
*Empty the Recycle Bin* and *Clean temporary files* always show the Allow /
Deny prompt. Those three are also left out of the default list. The palette
closes before the action starts, so the prompt is the only surface on screen.
Every attempt is logged with the source `quick`, and the log store maps an
unrecognised source to `voice`, so adding a source means adding it there too.

**While another device is driving this PC, a quick command may restrict but
not release.** Its injected keystrokes and clicks are the ones that reach the
palette, so the switches follow the rule the Control Center already lives by
(`remoteControlRefusal`): holding Sentinel and muting the microphone still
work, while letting Sentinel act on its own again or unmuting it is refused
until remote control ends. Actions need no extra rule — the Allow button
cannot be pressed by remote input.

**Open the last file.** Main remembers the last file it opened in
`last-file.json` as `{ root, path, label }`: an allowlisted folder and a path
relative to it, never a full path (`electron/lastFile.ts`). The command reads
it over `senti:last-opened-file` and hands it back to the ordinary `open_file`
action, where root, traversal, symlink and blocked-type checks all run again.
A stored record that is not a plain file inside an allowlisted root reads as
"none".

**The microphone mute** lives in the wake store (`setMicMuted`). Muting is the
ordinary stop; while muted, `start` returns at once, so no plug-in event or
microphone change reopens it. The flag is kept in `localStorage` because a
muted microphone should not come back on after a restart. Unmuting calls the
normal `start`, which still requires the listening permission — it never
switches one on.

**"Toggle focus mode"** flips the proactive switch. Focus mode itself is
detected, never configured (`shared/focusTypes.ts`); the switch is the one
existing way to hold everything Sentinel does on its own until further notice.

**The hotkey** is registered in main through `quickCommandHotkey.ts`, which
keeps the registered/unregistered state straight and reports failure rather
than throwing when another program owns the combination. The renderer asks for
it to be registered or released over `senti:quick-command-hotkey` (a trusted
caller only), on start-up and whenever the Settings switch changes; if the
combination is taken, the **Quick commands** card says so.

**The window.** In HUD mode the orb's window is a 132px click-through corner,
so opening the palette calls `setHudInteractive(true)` — the same call the
confirmation prompt relies on — and closing it calls `setHudInteractive(false)`,
unless a confirmation prompt is now using the window, and shrinks a dormant orb
back. The palette is ignored until first-run setup is complete.

The choice of commands is saved in the renderer (`senti:quickCommands`) and
normalised on read: unknown ids are dropped and the order is the catalog's.

`tests/quickCommands.test.tsx` covers the hotkey, each kind of command, the
permission refusal, the confirmation gate in both directions and the
remote-control rule;
`electron/__tests__` covers the last-file store, the hotkey registrar and the
IPC guard.

### Search, conversation history, and the privacy log

**Control Center → Search this PC** (`UnifiedSearch.tsx`) is one box over three
local sources, grouped by type: **Conversations**, **Memories**, and **Privacy
log** entries. Choosing a match publishes a jump (`searchNavStore`); the
section that owns the item scrolls it into view, highlights it, and gives it
focus. `Ctrl+K` (or `Ctrl+F`) focuses the box anywhere in the Control Center.

**Conversation history** (`conversations.json`, owned by main through
`electron/conversationLog.ts`) is the one new store. Before it, a conversation
existed only in memory for the model's 12-turn context and was lost when it
ended. It is on by default and holds at most 300 turns. It is a history, not
context: nothing in it is read back into a conversation, attached to a request,
or uploaded. Only turns that already qualify as chat context are logged — the
same `keep && !editorResult && !localOnly` line in `wakeStore.ts` — so
clipboard answers, screen and reminder replies, editor results, document
answers, failure notices, and anything over 4000 characters are never written. The switch and
**Clear history** are on the **Conversation history** card; turning it off
stops new entries and leaves earlier ones until they are cleared.

**Privacy log** (`services/privacyLog.ts`) merges records that already exist —
the desktop action audit, clipboard reads, editor reads, document reads, screen
summaries, and proactive entries — newest first, each keeping the retention it
already had. It adds no storage. Entries are removed in the section that owns
them.

**Search is local and indexed** (`services/unifiedSearch.ts`). It makes no
network or bridge call. Each source has a token → documents index that is
built once and then updated only when that source's array changes, and then
only for new or replaced items. A keystroke changes the query, never the data,
so it is a lookup: every word is resolved to its matching documents once per
index version and cached, the rarest word's documents are the only ones
scored, and the word being typed is matched as a prefix. Input is debounced
by 120 ms (clearing is immediate). On 1,721 synthetic documents the index
builds in about 35–75 ms and a query takes well under a millisecond at the
median. `tests/unifiedSearch.test.ts` covers matching across all three
sources, `tests/unifiedSearchScale.test.ts` the large-history behaviour
(including that typing re-tokenizes nothing and that a selective query
examines only the documents that can match), `tests/unifiedSearch.test.tsx`
the box and the jumps, and `electron/__tests__/conversationLogIpc.test.ts`
the file store.

**Searching past conversations by keyword or rough meaning**
(`shared/conversationSearchTypes.ts`, `desktop/src/services/conversationSearch.ts`,
and `dashboard/app/api/device/conversation-search/route.ts`) reuses the exact
same `conversations.json` log (`window.senti.conversationList()` /
`useConversationLogStore`) rather than creating a second store. Users can ask
by voice (anchored local parser in `localCommands.ts` or the model's
`search_conversations` tool, both dispatched through `actions.ts` as a private
result so search output is never re-logged or written to audit details) or click
**Search conversations by meaning** in `UnifiedSearch.tsx` (typing in the box
remains local-only). Consent comes from `useSettingsStore.conversationHistory`:
when logging is disabled, search says so explicitly and neither scans turns nor
calls the network. Scanning is capped to the newest 200 turns, results are
capped (default 5, hard max 8), and when local keyword/stem/concept matching
falls back to LLM-assisted ranking, both client and server enforce a hard cap of
at most 16 candidate excerpts (240 chars each, 3,600 chars total) and filter
returned IDs strictly to the sent shortlist. `tests/conversationSearch.test.ts`
and `tests/conversationSearchUi.test.tsx` cover keyword matching, rough-meaning
ranking, logging-disabled behaviour, and scan/LLM/result capping.

**Proactive controls.** The desktop persists the master switch, local-time quiet
hours, and the most recent 25 proactive actions in `userData/proactive.json`,
independent of the renderer port. The renderer invalidates pending automatic
work when permission is withdrawn; main rechecks consent before automatic
requests, HUD display, and journal or memory writes. A new learned fact gets a
durable history entry linked to its exact memory ID before it is saved. During
quiet hours the optional screen watcher pauses too; the status heartbeat only
reads RAM and disk space. User-requested actions keep their own permissions.

**Automatic focus mode.** The existing foreground-window poll checks the window
title, process name, class name and rectangle to detect fullscreen apps, calls
and presentations immediately. For sustained deep work, it requires two minutes
in the same IDE or terminal without 60 consecutive seconds idle.
Once active, deep work continues across any work apps and ends after 15
consecutive seconds outside work apps or 60 seconds idle. Idle time comes from
the local system idle counter; no input is recorded.

The proactive switch and quiet hours still apply independently. During quiet
hours, the detector takes no samples, holds any established focus state until
the next check and discards partial progress toward deep work. Quiet hours
reset the 15-second timer so unobserved time never counts as time away.
Opting out of proactive assistance or suspending the system resets deep work.
As a precaution, the detector retains any existing fullscreen, call or
presentation reason until the next sample. If the first check at startup or
when sampling resumes encounters transient failures, automatic activity stays
on hold for up to three attempts.

Focus mode pauses unsolicited speech, nudges, chat messages, toasts, the update banner,
daily briefings and background screen watching. Proactive assistance resumes
automatically when permitted, without replaying missed nudges. Safety prompts,
requested reminder, alarm and timer notifications, and direct replies remain
available.

**Unified Notification Center (`shared/notificationTypes.ts`,
`desktop/src/state/notificationStore.ts`,
`desktop/src/services/notificationCenter.ts`,
`desktop/src/components/assistant/NotificationCenter.tsx`,
`desktop/src/components/common/NotificationCenterPanel.tsx`).** Replaces
scattered HUD banners and live-window native toasts with a single notification
panel surfaced both on the HUD (compact pill expanding to a dialog) and inside
the Control Center. Rather than duplicating timers or polling,
`startNotificationCenter()` subscribes directly to the four existing event
sources: `onDueReminder` from `reminderAlerts.ts` (`senti:reminder-due` /
`reminderTakeDue` formatted via `reminderAlert`), `useUpdateStore` snapshots
(`available`, `downloading`, `ready`, upgrading versions in place and syncing
deferrals via `deferUpdate`), and `useProactiveLogStore` entries classified into
`daily-briefing` and `proactive-nudge` (excluding startup voice greetings and
memory-learning audit rows). `isNotificationSuppressed({ quietHours, focusMode })`
applies one consistent suppression gate across all four notification types —
holding items whenever local quiet hours are active, focus mode has an active
reason, or the initial foreground focus probe is still pending, and surfacing
them once both clear. Each item supports independent read/unread toggling,
individual snoozing with a single wakeup timer that resurfaces expired items as
unread (held if suppression is active at expiry), and individual dismissal.

### Backup and restore

`shared/backupTypes.ts` is the contract for the one file a user can save;
`desktop/electron/backup.ts` (`createBackupStore`) is the main process's
implementation of it, and `desktop/src/services/backupSettings.ts` is the
renderer's half — the preferences that live in this window's `localStorage`
rather than in a file main owns.

**The file.** `{ format: 'sentinel-backup', version: 1, exportedAt, data,
checksum }`, where `data` holds exactly `memories`, `reminders`,
`conversations`, `policy` and `settings`. `checksum` is `sha256:<hex>` over
`canonicalJson(data)` — JSON with every object's keys sorted — so the same data
always hashes the same regardless of formatting or key order. Anything larger
than 8 MB is refused as something Sentinel could not have written.

**Export** reads main's own files strictly. A local file that cannot be fully
understood stops the export instead of producing a backup that is quietly
missing rows, and no file is written in that case. Records are rebuilt from
their known fields only (`cleanBackupData`), so a field a store might one day
carry alongside them cannot travel into a backup.

**Validation is all-or-nothing, in this order:** size, JSON, `format`, `version`
(which refuses a different format version by name), an exact top-level key set,
`exportedAt`, the checksum, then every record — including unknown sections,
repeated ids, per-kind limits, an impossible permission combination (background
watching without on-demand looking), briefing times, language tags and the
policy. One bad record rejects the whole file; there is no partial import.

**Restore merges.** Memories are added unless the same id or the same
normalised words are already here; reminders unless the same id or the same
kind/text/due time is, and never when the time has already passed; conversation
turns unless the same id is. Preferences and the proactive policy are
overwritten only where they differ. Nothing is ever deleted or evicted: at
`BACKUP_LIMITS` (200 memories, 50 reminders, 300 turns) the plan reports what
could not be added.

**Only what was previewed can be applied.** `inspectFile` returns a plan, a
plain-language summary and a token; main keeps a single pending slot for ten
minutes holding the validated data and a fingerprint of exactly what the plan
said. `apply(token)` recomputes the plan against the PC as it is now and
refuses if the fingerprint differs — so a PC that changed after the preview is
never silently restored over. The token is single-use and is required; a
rejected or cancelled preview leaves nothing behind that a later confirm could
apply.

**Applying is all-or-nothing too.** The renderer writes its preferences first,
having snapshotted them in memory, and rolls them back if main refuses.
Main then writes memories, conversations, reminders (through
`ReminderScheduler.replaceAll`, so the clock follows) and finally the policy,
each file snapshotted as bytes first and put back byte-for-byte if any later
step fails. The user is told which of the two outcomes happened, including the
case where the previous state could not be fully put back.

**What is deliberately absent:** the device token, the VS Code pairing key, TURN
credentials, the server URL, the microphone choice, first-run setup flags, the
action log, proactive log entries and the activity journal. The server URL is
excluded on purpose: a plain file must not be able to repoint where the app
sends data.

**The checksum is an integrity check, not a signature.** It catches a damaged
download, a truncated copy and an edit made by hand or by a tool that did not
know about it. Someone who rewrites a file and recomputes the checksum gets
past it — which is why validation continues past the checksum into every
record, why every change is shown before it is applied, and why no credential
is carried at all.

The four IPC channels (`senti:backup-export`, `-inspect`, `-apply`, `-cancel`)
are guarded by `trustedBridgeCaller(e)`; export and inspect additionally
require a real window, because main owns the file dialogs.
`electron/__tests__/backup.test.ts` covers export contents and exclusions,
every way a file can be rejected with the PC's files left byte-identical,
merging without duplication, past reminders, limits, the stale-preview refusal,
rollback and the token rules; `electron/__tests__/backupIpc.test.ts` the
channel registration and guard; `tests/backupSettings.test.tsx` the preferences
apply/rollback and the preview → confirm, cancel and rejection flows in the
card.

### Settings export and import

A settings file moves *how Sentinel is set up* to another PC. It is a separate
feature from backup with a separate file format: a backup carries what Sentinel
remembers and no macros; a settings file carries configuration and macro
definitions and nothing Sentinel remembers. `shared/settingsBundleTypes.ts` is
the contract (shape, reader, versioning, diff, plan types),
`desktop/electron/settingsTransfer.ts` (`createSettingsTransfer`) is the main
process's implementation, `desktop/src/services/settingsTransfer.ts` is the
renderer's half, and `SettingsTransferSection` is the Control Center card.

**The file.** `{ format: 'sentinel-settings', version, minReaderVersion,
appVersion, exportedAt, includesSecrets, settings, secrets?, checksum }`.
`settings` has four sections:

| Section | Holds |
|---|---|
| `voice` | `language`, `alwaysListening` |
| `quiet` | `proactive`, `quietHours { enabled, start, end }`, `dailyBriefing { enabled, time }` |
| `features` | `permissions` (every other switch), `showWork`, `confirmActions`, `conversationHistory` |
| `macros` | `[{ name, steps }]` — no ids, approvals or run history |

Focus mode is detected, not configured; `quiet.proactive` is the switch that
governs it. `checksum` is `sha256:<hex>` over the canonical JSON of every other
top-level field, so it covers the version fields and `secrets` too. Files over
1 MB are refused.

**Secrets are structurally separate.** Sensitive values can only appear in
`secrets`, and `settings` has no field that could hold one: a `type_text` step
is written there as the bare placeholder `{ type: 'type_text' }` (not even its
length), and its text goes to `secrets.macroText` as `{ macro, step, text }`.
The other entries are `deviceLink { server, token }`, `turn` and
`microphone { deviceId, label }`. Without the opt-in `secrets` is not written,
`includesSecrets` is `false`, and the device token is not read from the vault.
Never in the file under any option: the VS Code pairing key, the server
address, first-run state, macro approvals and run history, logs, and anything a
backup holds.

**The opt-in is main's decision.** The renderer always hands main its whole
local state (`TransferLocalState`: preferences, TURN config, microphone) and a
flag; what reaches the file is decided in main. `includeSecrets` must be
strictly `true`. When something sensitive would be written,
`exportWithPrompts` shows a native warning listing it *before* a path is
chosen — a prompt the renderer cannot answer — and declining writes nothing.
The card shows its own `role="alert"` warning as soon as the box is ticked,
tied to the checkbox with `aria-describedby`, and unticks the box after every
export. Every bundle is read back with `readSettingsBundle` before it is
written, so this build never produces a file it would refuse.

**Versioning.** `version` is bumped by every change to the shape;
`minReaderVersion` is the oldest reader that can use the file safely (an
additive change leaves it, a change older readers would misread raises it).
`readSettingsBundle` therefore meets three cases:

| File is | Handling |
|---|---|
| older | converted one version at a time by `SETTINGS_BUNDLE_MIGRATIONS` (keyed by source version; each step works on a copy), then validated strictly. A missing or throwing step refuses the file. |
| same version | strict: an unknown key, an invalid value, or a cross-field violation rejects the whole file. |
| newer | refused if `minReaderVersion` is above this build's version, with a message to update. Otherwise lenient: each unknown or incompatible field is skipped and reported (`SkippedField`), a macro with a step this version does not know is skipped whole, and the rest is used. |

A field that is absent always means "keep this PC's value", which is what makes
skipping safe. The one cross-field rule — background watching requires
on-demand looking — is enforced both inside the file and against the merged
result (`resolvePortableState`). `currentVersion` and `migrations` are
injectable so the conversion path is tested before the first real migration
exists.

**Import is inspect → preview → apply,** as in backup. `inspectFile` checks
size, JSON, `format` (a backup file is recognised and redirected), the
checksum, then reads the bundle; it returns a token and *two* plans — `plan`
(the file's credentials left alone) and `planWithSecrets` (`null` when the file
has none). A plan lists setting changes (section, label, from → to, and whether
it grants access this PC lacks), macro changes and credential changes in
words, never values. Main keeps one pending slot for ten minutes with a
fingerprint of both plans; `apply` recomputes against the PC as it is now and
refuses on any difference, and the card refuses likewise if the renderer's own
state changed after the preview.

**Macros merge by name** (case-insensitive) and nothing is deleted: `add` (new
id, `approvedStepsHash: null`, no history), `replace` (steps replaced, approval
dropped), `unchanged`, `kept` (the file's copy is missing typed text, so the
local macro is not touched), `empty` (nothing left without its typed text) and
`no-room` (the 50-macro limit). An imported macro therefore always goes through
the first-run approval prompt on the new PC.

**A file's credentials are never applied by default.** `applySecrets` must be
strictly `true`, and the preview itself carries no credential: the two the
renderer stores (`turn`, `microphone`) are returned in
`SettingsImportResult.renderer` only by a successful import that asked for
them, and the device token and macro text never leave main. Storing a device
link needs a native confirmation (`confirmDeviceLink`; declining keeps the
preview so the import can proceed without credentials) and is only possible
when the link's `server` equals this PC's configured origin — otherwise it is
reported as `rejected`. Import never changes the server address.

**Applying is all-or-nothing.** The renderer applies preferences first through
the backup path's `applySettings` (snapshotted, restored if main refuses or the
prompt is declined); main then writes macros, the device token and finally the
policy, putting earlier steps back if a later one fails; the renderer stores
its credentials last, when nothing can fail after them.

**The checksum is an integrity check, not a signature,** exactly as for
backups — which is why every change is previewed, credentials need their own
opt-in on both sides, and a device link is bound to the server already in use.

The four IPC channels (`senti:settings-export`, `-import-inspect`,
`-import-apply`, `-import-cancel`) are guarded by `trustedBridgeCaller(e)` and
need a real window, because main owns every dialog.
`electron/__tests__/settingsTransfer.test.ts` covers what an export contains
and excludes, the opt-in and its prompt, schema validation, each version case,
preview/apply, the stale-preview refusal and rollback;
`electron/__tests__/settingsTransferIpc.test.ts` the channel registration and
guard; `tests/settingsTransfer.test.tsx` drives the card against the real
main-process logic with a real file in between.

### Accessibility

Both apps follow the same rules, and the rules are test-enforced rather than
aspirational:

- **Announcements need a region that already exists.** Status text goes in a
  `role="status"` / `aria-live="polite"` node that is mounted (usually empty)
  *before* the text changes — inserting the region together with its content
  is announced inconsistently. Desktop `StatusMessage`
  (`desktop/src/components/common/StatusMessage.tsx`) is that component;
  urgent failures stay on conditionally rendered `role="alert"` nodes
  (`RemindersSection`, `MemorySection`, `AuthCard`, `DevicesManager`,
  `AccountDangerZone`, `RemoteControlWindow`'s error pane). The microphone
  picker's live test, the update status pill, the screen-capture indicator and
  the document reader's working/answered states use the same persistent-region
  pattern. Decorative meters, pulsing dots and the orb's rings are
  `aria-hidden`.
- **Confirmations own focus.** `ActionConfirmationModal`, the Control Center
  panel, the Update-ready prompt, the backup-restore and settings-import
  previews, the quick-command palette, and the
  per-device remote-command confirmation trap/reach the safe control, close on
  Escape, and return focus to whatever opened them. `RemoteControlWindow` is a
  proper `role="dialog" aria-modal="true"` layer with its own Tab trap while it
  is on top of the Control Center. The dashboard's `DevicesManager` and
  `AccountDangerZone` expose `aria-expanded` / `aria-controls`, move focus into
  the panel on open, and restore it on cancel or Escape (listened for at the
  window, so it works wherever focus is); the delete confirmation is a named
  `<form>` rather than an invalid `role="group"` on a form element. Editing a
  memory moves focus into the textarea and returns it to the re-mounted Edit
  button afterwards.
- **Landmarks and bypass.** The root layout renders a skip link to
  `#main-content`; the landing, download, auth (both the fallback card and the
  Clerk page shell), and dashboard shells each provide that `<main>`. Header
  and footer navigation carry `aria-label="Primary"` / `"Footer"`, and the
  Setup Wizard step title is a real heading with `aria-current="step"` on the
  step list.
- **Contrast and motion are checked, not claimed.**
  `desktop/tests/designSystemContrast.test.ts` gates every token pair
  (muted text is AA, primary/secondary/accent are AAA) and bans
  low-contrast utilities; `dashboard/app/globals.css` documents the same
  numbers, uses a ≥3:1 scrollbar thumb, and honours
  `prefers-reduced-motion`.
- **Automated axe-core scans.** `desktop/tests/accessibilityAudit.test.tsx` and
  `desktop/tests/accessibilityControls.test.tsx` scan the main desktop screens
  and confirmation dialogs in jsdom; `dashboard/tests/a11y/axeAudit.test.mjs`
  scans the dashboard components, pages and destructive confirmations in
  happy-dom. Both disable only `color-contrast` (no layout engine in those DOMs
  — the token contrast suite above covers it) and `region` for isolated
  component renders.

Keyboard-only completion of a confirm-and-run action, the focus/live-region
behaviour above, and the axe-core audits are covered by
`desktop/tests/accessibility.test.tsx`,
`desktop/tests/accessibilityAudit.test.tsx`,
`desktop/tests/accessibilityControls.test.tsx`, and
`dashboard/tests/a11y/accessibility.test.mjs` +
`dashboard/tests/a11y/axeAudit.test.mjs` (`npm run test:a11y`).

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
- `shared/validation.ts` (re-exported by `dashboard/lib/validation.ts`) — pure
  validators and the remote-command contract (`COMMAND_ACTIONS`,
  `validateCommand`) shared by both queue endpoints and desktop dispatch.
  Validation examines the supplied arguments before normalization so an invalid
  value cannot silently become an omission. Remote sharing requires an
  explicit start or stop flag.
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
| `POST /api/commands` | Clerk session + same-origin | 10/min per user | 4 KiB | `deviceId` id-shaped; allowlisted action and validated args; device must belong to the user. Same-origin matters: a Clerk cookie alone must not let another site lock/power a PC. |
| `GET /api/commands` | Clerk session + same-origin | 120/min per user | — | `deviceId` id-shaped; ownership-scoped; returns last 8 only. |
| `GET /api/cron/cleanup` | `CRON_SECRET` bearer, constant-time compare; **fails closed in production** if unset | 5/min per IP | — | Removes ended/abandoned sessions, stale frames, and expired file requests/results. |
| `POST /api/device/chat` | Device token (`chat`) | 20/min per token hash | 256 KiB | Messages: role-checked, ≤12 turns, ≤4000 chars each; `language` must be BCP-47-shaped (a non-string used to throw); `system` ≤1500; memories ≤40×300; screen-context fields capped. |
| `GET /api/device/clipboard` | Device token (`stream`) | 300/min per token | — | Account-scoped single row. |
| `POST /api/device/clipboard` | Device token (`stream`) | 300/min per token | 200 KiB | `text` must be a non-empty string, ≤100k chars. |
| `GET /api/device/commands` | Device token (`policy`) | 60/min per token | — | Pending only, ≤5, own device. |
| `PATCH /api/device/commands` | Device token (`policy`) | 60/min per token | 8 KiB | `id` id-shaped; `result` ≤300; device-scoped update; malformed stored args are discarded (and arrays rejected). |
| `POST /api/device/files` | Device token (`policy`) | 60/min per token | 8 KiB | `deviceId` id-shaped and not self; `root` in a folder whitelist; `relPath` rejects absolute paths, drive letters and `..` traversal; target must be same account. |
| `GET /api/device/files` | Device token (`policy`) | 60/min per token | — | No query returns a server-time cutoff. `after` offers live jobs to the target only; `id` returns a live result once to its requester device only. |
| `PATCH /api/device/files` | Device token (`stream`) | 300/min per token | 20 MB + 64 KiB | Target can answer only a live pending request newer than the supplied cutoff; accepts either an error or a payload ≤20M chars. |
| `GET /api/device/greeting` | Device token (`greeting`) | 20/min per token | — | GET only (no body); `lang` must be BCP-47-shaped. Paid LLM + TTS. |
| `GET /api/device/link` | Clerk session + same-origin | 30/min per IP **and** per user | — | Lists own devices; never returns tokens. |
| `POST /api/device/link` | Clerk session + same-origin | 10/min per IP **and** per user | — | Issues a pairing token once; only its hash is stored. |
| `DELETE /api/device/link` | Clerk session + same-origin | 10/min per IP **and** per user | 2 KiB | `id` id-shaped; ownership-scoped delete. |
| `GET /api/device/peers` | Device token (`policy`) | 60/min per token | — | Same-account devices only; `self` marked. |
| `POST /api/device/peers` | Device token (`policy`) | 60/min per token | 4 KiB | `deviceId` id-shaped and not self; `action` in the shared set; same argument contract as `/api/commands`; target same account. |
| `GET /api/device/peers/screen` | Device token (`frameRead`) | 300/min per token | — | Same-account read of fresh, explicitly manual frames only. |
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
| `GET /api/device/remote/screen` | Device token (`remoteFrameRead`) | 300/min per token | — | Active verified session’s viewer only; JPEG expires from view after 3s. |
| `POST /api/device/remote/screen` | Device token (`remoteFrameWrite`) | 310/min per token | Same frame cap as manual | Active verified session’s target only. |
| `DELETE /api/device/remote/screen` | Device token (`frameStop`) | 60/min per token | — | Removes the session JPEG; target only. |
| `POST /api/device/screen` | Device token (`frameWrite`) | 300/min per token | ≈489 KiB (frame + 1 KiB envelope) | Requires `scope: "manual"` and a raster data URI ≤500k chars. Oversized frames return `413` / `frame_too_large` with the frame and body limits. |
| `DELETE /api/device/screen` | Device token (`frameStop`) | 60/min per token | — | Marks the feed cold and clears the pixels; own device only. |
| `POST /api/device/status` | Device token (`policy`) | 60/min per token | 4 KiB | `activity` ≤200, `vitals` ≤400, `status` ∈ `online|working|idle|offline`. |
| `POST /api/device/vision` | Device token (`vision`) | 15/min per token, 6/min interactive, 120/hour per device | 5 MB | `image` must be a raster data URI ≤4M chars; `question` ≤400; `language` ≤20; vision answers do not use external TTS. |
| `GET /api/devices/live` | Clerk session + same-origin | 60/min per user | — | Own devices only; polled every 4s (≈15/min). |
| `GET /api/screen` | Clerk session + same-origin | 600/min per user | — | `deviceId` id-shaped and owned; polled ≈50/min per device. |

#### Manual sharing and session fallback are separate

Browser and sibling-device viewers only receive fresh, explicitly manual
frames. The account feeds ignore legacy rows whose consent scope is unknown.
JPEG fallback uses a different, verified-session-only relay, invisible to the
browser and sibling watchers. Stop blocks further capture immediately, then
clears the feed after any in-flight upload settles. If cleanup cannot be
confirmed, frame freshness limits how long the last frame is viewable; stopping
cannot recall pixels already received.

#### Screen frame size: one limit, enforced on both ends

Both upload routes cap frame size. Manual sharing stores a base64 JPEG in the
single `ScreenFrame` row per device; the fallback stores only the latest frame
per verified session. The frame's data URI may be at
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
your `activity.json` habits journal, the `conversations.json` search history,
and the raw device token after pairing. Search over them is local and makes no
network call.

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
