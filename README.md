# Sentinel

A voice assistant that lives on your Windows PC and actually operates it. Not a browser chatbot — an OS-level co-pilot that hears your voice locally, acts within explicit permissions, remembers your habits on-device, and lets you reach your other PCs over peer-to-peer WebRTC.

---

## What it can do

**Talk, properly.** Say its name, say hello, give it an order, or press `Ctrl+Shift+Space`. Then keep talking — it's a multi-turn conversation with memory, not a one-shot command line. Say *"stop"* when you're done. Supports ten languages; speech recognition runs on-device via Whisper.

**First run, step by step.** The first time Sentinel opens, it walks you through short steps: link this device, the full permission list, optional features (screen awareness, the recent-changes recap, clipboard sync, the daily briefing), the reply language, the microphone, and quiet hours / focus mode. Every step can be skipped, nothing is switched on without you, and closing Sentinel part-way resumes on the same step next time. Nothing touches your PC before you agree to it in the step that explains it: the microphone is only opened after you consent in the microphone step (and stays off if you skip it), the screen is only looked at when you ask — or watched in the background if you switch that on — and the clipboard is never read or uploaded until clipboard sync is on. **Control Center → Redo onboarding** walks through it again later without losing the choices you already made.

**Run your machine.** Sentinel has 17 desktop actions and server-side live web search. Pairing VS Code adds eight editor tools:

| Category | Actions |
|---|---|
| Apps | `open_app` (installed apps, games, websites; focuses if already open), `close_app`, `close_current` (active foreground app) |
| Desktop & System | `show_desktop`, `set_volume` (up / down / mute), `lock_workstation`, `power` (sleep / restart / shutdown) |
| Files | `open_folder` (Downloads, Documents, Desktop, etc.), `open_file` (search user folders by name), `read_document` (read a PDF, Word, text, Markdown or source file and answer from it — see below) |
| Cleanup | `clean_temp` (visibly in Explorer or silently), `empty_recycle_bin` |
| Screen | `take_screenshot` (asked for in plain words — *"take a screenshot"*, *"grab my screen"* — and saved as `Pictures/Sentinel Screenshots/screenshot-<timestamp>.png`; needs *Look at my screen*, and Settings has an **Open screenshots folder** button), `look_at_screen` (one-shot vision Q&A), `screen_share` (stream to your devices) |
| Knowledge & Memory | `ask_web` (live web lookup on the server), `remember` (durable facts saved locally), `recent_changes` (read-only plain-language summary of recent memories and reminders for today, yesterday, or this week), `daily_briefing` (on-demand spoken/text daily briefing) |
| Reminders & timers | `set_reminder` (a one-off reminder, timer or alarm; most phrasings are handled on the PC without the model — see below) |
| Macros | Local routines recorded in **Control Center → Macros** (open app, type text, allowlisted command, wait, screenshot) and replayed by button or by name (*"run my morning setup"*). Each step is dispatched through the same gate as a voice request; see below |
| Paired VS Code workspace | `get_active_file`, `read_file`, `write_file`, `list_files`, `open_editor_file`, `get_diagnostics`, `get_git_status`, `run_tests` |

**Use VS Code by voice.** [Install and pair the extension](vscode-extension/README.md), then try *“Sentinel, read my active file”* or *“Sentinel, run my tests.”* The first reads the editor buffer, including unsaved edits. The second asks you to approve a workspace **Test** task in VS Code and reports how it exited; it cannot type arbitrary commands into a terminal. Writes also require approval. The editor connection stays on this PC and is separate from dashboard device pairing.

Delegated desktop actions use a shared permission and confirmation gate. If a permission is off, the action is blocked. If **Ask before running desktop actions** is on, each request needs its own approval, even for actions without a separate switch, such as listing or setting reminders. Approval on one request never carries over to the next. Direct controls in the app, such as a local **Stop** button, are deliberate user input and do not ask again. There is no arbitrary shell-command tool by design.

**See your screen — on request by default, or opt-in background context.**
- **By request (default):** A screen question that selects `look_at_screen` captures one frame and sends it to the server for analysis. This does not save a local screenshot.
- **Save a screenshot:** *"Take a screenshot"* or *"Grab my screen"* saves one frame locally to `Pictures/Sentinel Screenshots` as a timestamped PNG. Both actions use *Look at my screen* and honor **Ask before running desktop actions**.
- **Background context (opt-in, off by default):** Enable *"Watch my screen in the background"* in Settings to sample downscaled frames and send changed frames to the server for analysis. A red **`Watching screen · stop`** badge stays visible while capture is open; click it to stop.

**Use what you just copied.** Ask *"what did I just copy?"* or *"what's in my clipboard"* to use copied text in the current answer.
- **Read only for the request.** No timer or polling for answer context. Naming clipboard contents follows the normal action confirmation setting; an ambiguous *"explain this"* always asks before reading. Declining reads nothing. *"Summarise this document"* and *"close that window"* do not trigger a clipboard read. A bare *"this"* that is really about the code open in your editor is answered from the editor instead (see above).
- **Preview, not a delivery receipt.** **Control Center → Clipboard used for answers** shows the request, read outcome, character count and a short preview of prepared text, held only in memory with a **Forget it** button. The matching entry in **Recent desktop actions** records the read outcome, never the request or clipboard text.
- **Capped.** At most the first 4000 characters (~1000 tokens) reach the prompt, and a truncated one says so in the prompt itself, so a huge copy-paste cannot blow the budget and the model knows it is only seeing the head.
- **Text only, for now.** An image or a file gets *"I can't read that from the clipboard yet"* instead of something unusable; an empty clipboard says so. This is separate from **Sync clipboard between my devices**, which is a different, opt-in switch that uploads what you copy.

**Ask about the code in front of you.** With the paired extension running, *"what does this do?"*, *"review this"* or *"explain this function"* are answered from the code actually open in VS Code — your selection if you have one, the whole file if you don't. The answer is never guessed from the conversation.
- **Read once, for that question only.** Nothing is read in the background or on a timer. An ambiguous *"this"* always asks first, and the prompt names VS Code; declining reads nothing. A request that also names the clipboard or the screen belongs to that surface, and one question never quietly reads two private things.
- **Capped — and never cut mid-function.** At most 6000 characters of real code go into one request. A file bigger than that is replaced by its **structure** (declaration lines only, no bodies), and the prompt is told so, so the model says what it cannot see instead of inventing it. A payload with neither usable code nor usable structure is refused outright.
- **When there is nothing to look at, it says so.** Nothing open in VS Code, an extension that isn't connected or is out of date, an empty file, or code too large to summarise each get their own plain sentence — never a confident generic answer about code Sentinel never saw.
- **The code stays out of the logs.** **Recent desktop actions** records that the editor was read and how much, never the path or a single line of code, and an answer that can quote your code is spoken by an offline voice only.

**Have a document read for you.** Ask *"summarize report.pdf"*, *"what does my lease say about the deposit"* or *"read notes.md and tell me the action items"* — or drop a file onto **Control Center → Read a document** (or choose one with the file picker) and type your question. PDF, Word (`.docx`), plain text, Markdown and source files are read out of the box, parsed on your PC.
- **Your approval, every file, every time.** Each read asks first, naming the file — even with **Ask before running desktop actions** off. Declining reads nothing and sends nothing. A separate **Read & summarize my documents when I ask** switch can turn the capability off entirely. Remote commands can never read a file.
- **Only your folders.** Reads stay inside Desktop, Documents, Downloads, Pictures, Videos and Music — the same folders Sentinel already shares. A path outside them, or one trying to climb out with `..`, is refused.
- **Capped and chunked.** Files over 20 MB are refused as too big rather than opened. Long documents are split on line boundaries and at most 8000 characters (~2000 tokens) reach one prompt, re-capped on the server. The prompt says which part of how many it is, so the model says what it cannot see instead of inventing it; *"keep reading"* or *"next part"* fetches the next part, with fresh approval.
- **Honest failures.** A missing file, a folder, an unsupported type, a damaged or password-protected PDF, a scanned PDF with no text layer, an empty file — each gets its own plain sentence, never a crash or a confident summary of text Sentinel never saw. No OCR yet: scanned pages are reported as unreadable, not guessed at.
- **Same trail as clipboard and editor reads.** **Recent desktop actions** records the file name, counts and outcome — never the contents — and **Control Center → Documents read for answers** keeps a short in-memory preview with a **Forget it** button. Answers that can quote the file are spoken by an offline voice only.

**Reminders and timers.** *"Remind me to take a break in 20 minutes"*, *"set a timer for 10 minutes"*, *"remind me at 3pm to call Xavier"*, *"set an alarm for 7am"*. Timers and reminders with a time on them need no wake word.
- **When it's due** you get a Windows notification and, if Sentinel is allowed to talk to you first and it isn't quiet hours, one short spoken line. It waits for a gap rather than talking over a conversation. This works with the window closed to the tray or minimized, because the main process keeps the clock.
- **They survive a restart.** Pending ones are saved to `reminders.json` in the app's data folder the moment they're confirmed. One that came due while Sentinel was closed or the PC was asleep fires as soon as it's back, marked as missed with the time it was for. Sentinel has to be running (the tray icon) to notify you; it does not wake a PC that is off.
- **See and cancel them** in **Control Center → Reminders & timers** (live countdown, **Cancel** on each), from the tray icon's **Reminders & timers** menu, or by voice: *"what reminders do I have"*, *"cancel the timer"*, *"cancel the reminder to call Xavier"*, *"cancel all my reminders"*. If more than one could be meant, it asks which instead of guessing.
- **A time it can't pin down is never guessed.** No time, a vague one (*"later"*, *"tomorrow"* with no hour), an impossible one (*"at 25:00"*), two at once, or one that has already passed gets *"I didn't catch when…"* and nothing is scheduled. A bare hour (*"at 3"*) means the next time the clock shows it from 6 AM on, and the confirmation always says the time back; *"tomorrow at 8"* asks morning or evening.
- **Not yet:** repeating reminders (*"every day at 9"*) and calendar dates (*"on December 12th"*).

**Macros.** Record a routine once in **Control Center → Macros** — open an app, type some text, run one of the allowlisted commands (volume, lock, clean temp files, empty the Recycle Bin, open a folder…), wait, take a screenshot — then replay the whole list with **Run** or by saying *"run my morning setup"*. Each macro keeps its name, its ordered steps, and how its last run ended.
- **Every step is a normal action.** A macro has no powers of its own: each step goes through the same permission switch, the same *Ask before running desktop actions* prompt and the same action log as if you had asked for it by voice. There is no step that installs software, deletes arbitrary files or runs a shell command.
- **It asks before it runs.** The first time you run a new macro, again whenever you edit or reorder its steps, and every time a run contains a sensitive step (closing an app, deleting, a power action, screen sharing, or typing text) you get one prompt listing the steps. Typed text is shown only as a character count. With *Ask before running desktop actions* on, each step also asks individually, as usual.
- **You can stop it.** **Stop** in Control Center, or just say *"stop"* / *"cancel"* while it runs. The current step is cut short where that is safe (a wait ends immediately, text still waiting to be typed is dropped) and nothing after it runs.
- **A failed step stops the macro.** You are told exactly which step failed — *"Morning setup stopped at step 2 of 4 (Open Chrome)…"* — and the rest is not run.
- **Typing text** needs the *Type text into other windows* permission (off by default). It is only ever typed into the window in front, never into Sentinel's own window, and nothing is typed until you click the window you meant.
- **Kept on this PC.** Macros live in `macros.json` in the app's data folder, next to memories and reminders. Because typed text may be private they are not included in a backup file. To take them to another PC, use **Move settings to another PC** (below), which carries the steps and leaves the typed text behind unless you ask for it.

**Keeps working offline.** With no internet, or with the model backend down, Sentinel says so in one sentence — *"I'm offline right now, so I can't answer that. The time, reminders, timers and things on this PC still work."* — and carries on with everything that never needed the network.
- **What still works:** the time, date, battery and volume; setting, listing and cancelling reminders and timers (and they still fire); asking for your daily briefing (*"give me my briefing"*) or what changed recently (*"what have you learned about me lately"*, *"what changed yesterday"*, *"what did we set up this week"*); opening and closing apps; and plainly-worded desktop actions from the same allowlist — *"turn the volume up"*, *"mute"*, *"lock my PC"*, *"show the desktop"*, *"open my downloads folder"*, *"shut down my computer"*, *"remember that …"*. The permission switches, the confirmation prompt and the action log apply exactly as they do online. What doesn't: questions for the model, web lookups, looking at or sharing the screen, and VS Code requests.
- **You can see which state you're in.** A badge in the Control Center header and next to the orb's status line reads **Online**, **Limited · local only** (the server answers, the model behind it doesn't) or **Offline · local only**; the idle orb shows a small dot when online and spells out `OFFLINE` / `LIMITED` otherwise. The three differ by shape and word, not only colour. While not online, the Control Center also says what is unavailable and has a **Check again** button.
- **It comes back by itself.** While offline Sentinel asks the server "are you there?" (`GET /api/device/ping`, no token, no data) after 3 seconds, then less often, up to every 30 — and the first question you ask takes one quick look of its own, so nothing needs restarting or clicking.
- **It never just sits there.** Every backend call has a deadline (15 s; 25 s for a spoken question; 4 s for the ping). A question that has gone unanswered for 8 seconds triggers a reachability check, and if the server isn't there Sentinel says so about four seconds later instead of waiting the rest out.

**Remote control.** Drive another linked PC over WebRTC. After the email code or device PIN check, the session header reports the selected path (direct or TURN), negotiated codec, received resolution, decoded frame rate, and round-trip time. Hover over it for bitrate, drops, and freezes. `HTTP JPEG fallback` means low-rate stills, **not** TURN video. Try **720p60 — smoothest** for motion or **1080p30 — balanced** for text; presets are ceilings, not guaranteed frame rates.

Update the dashboard and **both** desktop apps together. Remote control JPEG fallback now uses the verified session, not the manual live feed. The file-request migration drops old requests that do not identify a requester device. For measurements and local test instructions, see [the two-peer loopback test](desktop/tests/loopback/README.md).

**Know you.** Facts you tell it live in a local JSON file (`memories.json`). It also keeps an aggregated local activity journal — app, day, time bucket, minutes — so it can reflect on durable habits without logging timestamped window titles. Ask *"what have you learned about me lately?"* or *"what did we set up this week?"* (or *"today"* / *"yesterday"*) for a short, conversational summary read directly from your existing `memories.json` and pending `reminders.json` stores — empty categories are omitted without padding, and the full list is only read out when you ask to see the full list.

**Find it again.** **Control Center → Search this PC** (`Ctrl+K`) searches three things at once and groups the results by type: past **conversations**, what Sentinel **remembers**, and the **privacy log**. Choosing a result takes you straight to it — the memory, the conversation turn, or the log entry is scrolled into view and highlighted. Typing in the box stays local and makes no network call.
- **Ask by voice, by keyword or rough meaning.** Say *"find when I asked about the auto-updater"* or *"when did we talk about backup settings"* (or click **Search conversations by meaning** in **Search this PC**) to search the same conversation history and get matching snippets with dates and reply context. At most the newest 200 turns are scanned, results are capped (default 5, max 8), and if an online ranking step is needed for rough meaning, at most 16 short excerpts (3,600 characters total) are sent.
- **Conversation history** keeps what you said to Sentinel and what it answered, on this PC only, so you can search it later. It is a history, not something later conversations read. It is on by default; turn it off or clear it on the **Conversation history** card — when it is off, searching past conversations says so instead of silently returning nothing, and nothing is scanned or sent. Private replies — things you copy, your screen, reminders and editor results — are never kept, and at most the last 300 turns are.
- **Privacy log** lists, in time order, what Sentinel ran or blocked, when it read the clipboard, a document or the screen, and what it did on its own. It is one view of records that already exist and adds none; each is removed in its own section (**Clipboard used for answers**, **Documents read for answers**, **Screen context history**, **Recent desktop actions**, **Recent proactive activity**).
- **Fast on a long history.** The search builds an index once per source and then only updates what changed, so typing is a lookup rather than a rescan of everything, and it waits for a pause in typing before searching.

**Quick commands, with no reply to wait for.** Press **Ctrl + Shift + .** anywhere, pick **Quick commands** from the tray menu, or say *"quick command"* for a small list of things Sentinel can do on the spot: take a screenshot, mute the microphone, open the file you opened last, toggle focus mode, lock the PC, show the desktop, mute the system volume, open Control Center. Nothing in it goes through the model, so it happens as fast as the PC can do it. Choose which commands appear — and whether the hotkey is on — on the **Quick commands** card in the Control Center.
- **It runs what a voice request would run.** Each command is an action Sentinel already has, sent through the same path: its permission switch applies, and with **Ask before running desktop actions** on, it asks.
- **Sensitive ones always ask.** *Close the active window*, *Empty the Recycle Bin* and *Clean temporary files* are off by default, and when you switch them on they still show the Allow / Deny prompt every time, even with **Ask before running desktop actions** off. **Deny** and `Esc` run nothing.
- **Focus mode** here means holding everything Sentinel does on its own — the same switch as *Let Sentinel talk to me first*. Sentinel still notices fullscreen apps and calls by itself; this adds a way to hold it on purpose.
- **A muted microphone stays muted** until you unmute it, including after a restart. Unmuting never switches a permission on.

**Back up and restore everything.** **Control Center → Backup & restore** saves what Sentinel keeps on this PC to one JSON file — memories, pending reminders, conversation history, the proactive settings and your preferences — and restores it here or on another PC. Macros are the one thing left out, because their typed text may be private; they stay in `macros.json` on this PC, and travel with a settings file instead (see **Move settings to another PC**).

- **You see exactly what would change before anything does.** Choosing a file validates it and shows a plan: what would be added, what is already here and would be left alone, which preferences would be overwritten (from → to), and anything that would turn on access this PC does not have right now. Nothing is applied until you confirm; **Cancel** and `Esc` back out.
- **It merges, and never deletes.** A restore adds what is missing and leaves everything already on this PC in place. A memory already known (same id, or the same words), a reminder already pending, and a conversation turn already logged are not added a second time. It never evicts anything to make room: if this PC is already at its limit, the preview says how many could not be added. Reminders whose time has already passed are not restored, so a restore never fires a burst of missed alerts.
- **A damaged or hand-edited file is refused whole.** Format, version, checksum and every record are checked before anything is touched; one unreadable record rejects the file, and nothing is partially applied. If this PC changes between the preview and the confirm, the restore is refused rather than applying something you were not shown.
- **Never in a backup:** the device token, the VS Code pairing key, TURN credentials, the server address, your microphone choice, first-run setup, and this PC's action and proactive history. A backup is a plain file you might email to yourself, so nothing that would let someone else act as this device — or silently repoint where it sends data — goes into one.
- **The checksum catches damage, not forgery.** It spots a truncated copy, a bad download and an edit made by hand. It is not a signature: someone who rewrites a file and recomputes the checksum gets past it. That is why every change is shown before it is applied, and why no credential is ever carried.

**Move settings to another PC.** **Control Center → Move settings to another PC** exports *how Sentinel is set up* to one JSON file and imports it on another PC — for a new machine, or to give two PCs the same configuration. It is not a backup: a backup carries what Sentinel remembers; this carries how it behaves, and nothing it remembers.

- **What is in the file:** voice (the reply language, and whether Sentinel listens for its name), quiet hours and the proactive schedule (*Let Sentinel talk to me first*, quiet hours, the daily briefing — focus mode is detected automatically and has no settings of its own), every feature switch, and your macros' names and steps.
- **Nothing sensitive, unless you ask.** By default the file holds no sign-in token, no TURN relay password, no device ID, and none of the text your macros type — a typing step travels as "types something here" and nothing more. After an export the card names what it left out.
- **Opting in is explicit, and warned twice.** Tick **Also include sign-in and credentials** and a warning appears at once, listing exactly what the file would then hold (the device link, the TURN relay username and password, your microphone's device ID, and the text typed by macros) and that it is not encrypted. Sentinel then asks once more, in a system prompt, before it writes anything; choosing **Leave them out** there writes no file. The box unticks itself after every export, and a file with credentials is named `…-with-credentials-…` so it is hard to mistake for the other kind.
- **You see what would change before anything does.** Importing checks the file, then shows each setting that would change (from → to) grouped by section, which macros would be added or have their steps replaced, anything that would turn on access this PC does not have now, and anything in the file that was left out and why. Nothing is applied until you confirm; **Cancel** and `Esc` back out. It never deletes a setting or a macro that is already here, and if anything changes on this PC between the preview and the confirm, the import is refused rather than applying something you were not shown.
- **A file's credentials are a second choice.** If a file contains credentials, they are left alone unless you tick **Also import the sign-in and credentials in this file**; the preview then lists what each one will do, and signing this PC in with the file's device link needs one more system prompt. A device link is only accepted for the server this PC already uses — importing never changes the server address.
- **Imported macros ask first.** A macro that arrives from a file is new on this PC: it carries no approval and no run history, so it shows its steps and asks before its first run. A macro whose typed text was left out of the file never replaces the copy you already have.
- **Files from other versions.** A file from an older Sentinel is converted to the current format and then checked like any other. A file from a newer Sentinel is used as far as this version understands it — anything it does not is skipped, listed in the preview, and leaves this PC's value alone — unless the file says it needs a newer reader, in which case it is refused with a message to update Sentinel first. A damaged or hand-edited file is refused whole. In every case nothing is half-applied.
- **Never in this file, even with the box ticked:** the VS Code pairing key (pair again on the new PC), the server address, first-run setup, macro approvals and run history, this PC's logs, and everything a backup holds — memories, reminders and conversations.

**Speak first.** When allowed, Sentinel uses the foreground window title to offer help if you seem stuck. In **Control Center → What Sentinel can do → Let Sentinel talk to me first**, turn this off immediately or set quiet hours in local time (initially off, with **22:00–07:00** prefilled). Both pause unsolicited greetings, suggestions, daily briefings, background observation, and automatic learning. Replies and learning you ask for still work.

**Daily briefing (opt-in morning schedule, or anytime via *"give me my briefing"*).** Under **Let Sentinel talk to me first**, turn on **Give me a daily briefing** and pick a local time (or click **Skip today’s briefing** whenever you want a day off), or ask *"give me my briefing"* on demand. Sentinel delivers a short spoken + text/toast summary pulling together pending reminders/timers due today, a one-line recap of yesterday's recent changes, quiet-hours and focus-mode state for the day ahead, plus low disk space, a pending update, and notable recent screen context (only when background screen watching is enabled). Scheduled runs stay completely silent when nothing needs reporting, or while proactive mode is off, quiet hours are active, or focus mode is active; on-demand requests work anytime, including offline.

**Recent proactive activity** in the same section shows what Sentinel did and why, up to 25 entries on this device. **Dismiss** removes a suggestion or greeting from history. **Undo** removes just the fact learned by that entry, not anything you told Sentinel to remember.

**Unified Notification Center.** Instead of scattered OS/HUD toasts, Sentinel aggregates reminders due, update-available / update-ready notices, daily-briefing summaries, and proactive nudges into one **Notification center** accessible from a compact bottom-right HUD pill and from the top of the **Control Center**. Every notification tracks read/unread state (**Mark read** / **Mark unread** / **Mark all read**), can be **snoozed** individually (resurfacing as unread when its snooze expires), or **dismissed** individually (syncing update deferrals with **Settings → Updates**). Quiet hours and focus mode (including pending startup focus checks) suppress surfacing consistently across all four notification types, holding incoming or newly woken items quietly until both quiet hours and focus mode end.

**Focus mode (automatic).** Sentinel enters focus mode immediately for a fullscreen app or video, a video call on Zoom, Teams, Webex, GoToMeeting or Skype (or a Google Meet / Zoom meeting tab in the browser), or a running PowerPoint slide show. For sustained deep work, it enters focus mode after two minutes in the same IDE or terminal without 60 consecutive seconds of inactivity. You can then switch between any work apps. Deep work ends after 15 consecutive seconds outside work apps or 60 seconds of inactivity.

When proactive assistance is switched on and quiet hours are inactive, Sentinel checks the foreground window's title, process name, class name and rectangle every few seconds, along with the local system idle counter. Focus detection captures no screen content and records no keyboard or mouse input. During quiet hours, Sentinel stops sampling these signals, keeps any active focus mode in place until it can recheck, and discards partial progress toward deep work.

Focus mode and quiet hours each pause proactive assistance. During focus mode, Sentinel pauses unsolicited speech, nudges, chat messages, toasts, the update banner, daily briefings and background screen watching. Proactive assistance resumes automatically when permitted, without replaying missed nudges. Safety prompts and notifications for reminders, alarms and timers you set still appear, and Sentinel still replies when you ask. The **Status** line under **Let Sentinel talk to me first** says exactly why proactive assistance is paused at any moment — *Switched off*, *Quiet hours* (with the time they end), or *Focus mode* (with what was detected) — listing every reason that applies, or *Active* when none does.

**Manage your devices & account.** Pair devices, watch live screens, queue whitelisted remote commands, opt in to clipboard sync, revoke all active web sessions + device tokens at once, or delete your account from the web dashboard. Starting a screen share remotely requires approval on the target PC even if action confirmations are off. Browsing or downloading files from another linked PC requires that PC to enable **Let my other devices browse and download files**, off by default and separate from locally opening files. Remote file requests also honor **Ask before running desktop actions**.

---

## Privacy & Security

- **On-device STT:** Microphone audio is processed locally by an adaptive voice-activity detector and Whisper. Raw audio is never uploaded.
- **Pinned credential boundary:** Pairing tokens are encrypted on disk via OS keystore (`safeStorage` / DPAPI) in the Electron main process, never exposed to renderer JS, and outbound `/api/device/*` requests are pinned to the configured server origin (`desktop/electron/apiGuard.ts`). Changing the server URL automatically unlinks any previous server's token.
- **Browser-proof device API:** `/api/device/*` rejects any request carrying an `Origin` header, hashes tokens with SHA-256 at rest, and rate-limits chat, vision, signaling, frames, and auth failures in separate buckets.
- **Visible capture & control:** Screen sharing, opt-in background watching, and remote mouse/keyboard control show a capture indicator or banner. Use **Stop screen capture and remote control** in the tray when the floating HUD is click-through.
- **Scoped chat context:** Routine voice chat does not attach PC vitals, foreground window titles, or the activity journal. Explicit supported diagnostics requests can attach a limited vitals snapshot after the action gate. The device status heartbeat does not include voice transcripts or private replies.
- **Local memory:** `memories.json` and the aggregated habits journal stay on your PC; only top relevant facts are attached as text context during chat.
- **Local conversation history:** The searchable history of your conversations (`conversations.json`) stays on your PC. It is never read back into a conversation or uploaded, private replies are never written to it, and it can be switched off or cleared in **Control Center → Conversation history**.
- **Search is local:** Searching from the Control Center covers conversations, memories and the privacy log using only data already on the device. It makes no network call.
- **Backups carry no credentials:** A backup file holds memories, pending reminders, conversation history, the proactive policy and preferences, and nothing else. The device token, VS Code pairing key, TURN credentials, server URL, microphone choice and first-run state are never written into one, so a restore cannot change where the app sends data or let a file act as this device.
- **Settings files carry no credentials unless you opt in:** An exported settings file holds voice, quiet-hours, feature-switch and macro-step settings only. The device token, TURN credentials, microphone device ID and the text macros type are written only after you tick the box, read the warning and confirm a system prompt that the page itself cannot answer; the device token is not even read from secure storage before that. On import, a file's credentials are ignored unless you opt in again, and never reach the app window while you are only previewing. The server address and VS Code pairing key are never in the file.
- **No camera access and no arbitrary shell execution.** The editor can run only a test task that you select and approve in VS Code, not a command supplied by the model. Sentinel uses the standard OS cursor and never hides it.

---

## Layout

See the [dashboard and desktop redesign comparison](docs/design-comparison.md) for changes in navigation, controls, and contrast.

```
desktop/    Electron 30 + React 18 — voice HUD, Control Center, OS actions, WebRTC remote control
dashboard/  Next.js 14 + Clerk + Prisma (Neon Postgres) — accounts, device API, web remote view
shared/     Cross-app design tokens, editor and remote command contracts, and shared data types
vscode-extension/  Optional VS Code extension — authenticated local workspace commands
```

Actions run on the target PC, either in the desktop app or its paired VS Code extension. The dashboard does not execute editor commands.

---

## Running it

```bash
cd dashboard && npm install && npm run dev   # Next.js backend & web dashboard
cd desktop   && npm install && npm run dev   # Electron desktop app
```

`dashboard/.env` needs `DATABASE_URL`, `DIRECT_URL`, Clerk keys (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`), and `GROQ_API_KEY`. Optional providers degrade gracefully:

| Key | Gives you | Without it |
|---|---|---|
| `ELEVENLABS_API_KEY` | natural neural TTS voice | falls back to the system/browser voice |
| `TAVILY_API_KEY` | live web search answers | tells you it can't reach the web rather than guessing |
| `RESEND_API_KEY` | emailed one-time codes for remote control | falls back to the target PC's static remote PIN |
| `GEMINI_API_KEY` | secondary web grounding & vision fallback | Groq handles chat and vision |

### Tests & Packaging

```bash
cd desktop && npm test                    # Vitest (permissions, bridge, voice, remote control)
cd desktop && npm test -- accessibility   # Keyboard-only flows, live regions, axe-core audit (jsdom)
cd desktop && npm test -- unifiedSearch  # Search across conversations, memories and the privacy log, incl. large-history speed
cd desktop && npm test -- conversationSearch  # Past-conversation search: keyword & rough-meaning matches, logging-disabled handling, scan/LLM/result caps
cd desktop && npm test -- settingsTransfer  # Settings export/import: secrets opt-in, schema validation, version handling, preview
cd desktop && npm test -- quickCommands  # Quick-command palette: hotkey, action execution, sensitive-action confirmation
cd desktop && npm test -- notificationCenter  # Unified Notification Center: event-source aggregation, quiet-hours/focus suppression, snooze & dismiss
cd vscode-extension && npm run test:host  # Installed VS Code, Node 24+, git; run npm ci in desktop and vscode-extension first
cd desktop && npm run test:loopback       # Headless Edge two-peer WebRTC + input loopback
cd desktop && npm run build               # Type-check & bundle renderer + Electron main/preload
cd desktop && npm run dist                # Build desktop/release/Sentinel-Setup.exe
cd dashboard && npm test                  # Unit tests (node:test)
cd dashboard && npm run test:security     # Route guards, rate limits, destructive confirmations
cd dashboard && npm run test:a11y         # Announced content, keyboard confirmations, axe-core audit
cd dashboard && npm run build             # Prisma generate + Next.js production build
```

#### Desktop releases

1. Commit the version bump in `desktop/package.json` and `desktop/package-lock.json`, then push a matching `vX.Y.Z` tag (stable) or `vX.Y.Z-rc.N` tag (prerelease) on that commit.
2. The Windows workflow builds `Sentinel-Setup.exe`, the electron-builder `latest.yml`, and `Sentinel-Setup.exe.blockmap`. It checks the version, installer name, size, and hash, uploads all three to a draft GitHub release, then publishes it. Rebuild and validate the artifacts together: don't attach freshly generated metadata to an old installer or sign the installer after generating the manifest.
3. The first stable desktop release activates the [stable update feed](https://github.com/AadiSharma49/Senti/releases/latest/download/latest.yml). Prereleases don't change that feed, and the legacy `Software` release is left untouched. After publishing a stable release, open `/releases/latest/download/latest.yml` and confirm it reports the tagged version and points to the published installer. If the app's update check fails, verify the feed and assets, then use **Settings → Updates → Retry check**.
4. **Restart & update** runs the verified installer unattended (`Sentinel-Setup.exe --updated /S --force-run`): no setup wizard, same install folder, and Sentinel reopens by itself. An install for all users still shows one Windows permission prompt. Before publishing, install the previous release, let it download the new one, and confirm that restart lands on the new version; if a silent install doesn't finish, Sentinel reports it under **Settings → Updates** the next time it starts.

To build and verify locally on Windows, start in `desktop/` and substitute the matching tag:

```bash
npm ci
npm run make:icon
npm run setup:voice
npm run dist
node scripts/verify-release.mjs vX.Y.Z
```

---

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — system boundaries, security model, and tested invariants
- [ROADMAP.md](ROADMAP.md) — what's built, current rough edges, what's next, and what won't be built
